import { randomUUID } from 'node:crypto';
import type { SummaryConditionCode, SunatBatchKind, SunatBatchStatus } from '../../modules/sunat-batch/types.js';

export type BatchLineAction = 'INFORM' | 'VOID';

export interface SunatBatchEntity {
  id: string;
  companyId: string;
  kind: SunatBatchKind;
  /** RC-YYYYMMDD-N / RA-YYYYMMDD-N */
  identifier: string;
  correlative: number;
  referenceDate: string;
  issueDate: string;
  status: SunatBatchStatus;
  ticket?: string;
  xmlSigned: string;
  xmlHash: string;
  sunatResponseCode?: string;
  sunatDescription?: string;
  cdrXml?: string;
  lastError?: string;
  sendAttempts: number;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  sentAt?: string;
  resolvedAt?: string;
}

export interface SunatBatchLineEntity {
  lineNumber: number;
  cpeId: string;
  cpeType: '01' | '03' | '07';
  fullNumber: string;
  action: BatchLineAction;
  conditionCode?: SummaryConditionCode;
  voidReason?: string;
}

export interface CreateSunatBatchDto {
  companyId: string;
  kind: SunatBatchKind;
  referenceDate: string;
  issueDate: string;
  createdBy?: string;
  lines: SunatBatchLineEntity[];
}

/** Arma y firma el XML una vez reservado el correlativo (dentro de la misma transacción). */
export type RenderBatch = (identifier: string, correlative: number) => Promise<{ xmlSigned: string; xmlHash: string }>;

export interface SunatBatchUpdate {
  status: SunatBatchStatus;
  ticket?: string;
  sunatResponseCode?: string;
  sunatDescription?: string;
  cdrXml?: string;
  /** null borra el último error. */
  lastError?: string | null;
  incrementAttempts?: boolean;
  sentAt?: string;
  resolvedAt?: string;
}

export interface SunatBatchFilter {
  kind?: SunatBatchKind;
  status?: SunatBatchStatus;
  limit?: number;
  offset?: number;
}

/** Lotes que todavía cuentan: un comprobante no puede repetirse con la misma acción en ellos. */
export const ACTIVE_BATCH_STATUSES: readonly SunatBatchStatus[] = ['GENERADO', 'EN_PROCESO', 'ERROR_ENVIO', 'ACEPTADO'];

export class BatchLineConflictError extends Error {
  constructor(public readonly conflicts: Array<{ fullNumber: string; identifier: string }>) {
    super(`Comprobantes ya incluidos en otro lote vigente: ${conflicts.map((c) => `${c.fullNumber} (${c.identifier})`).join(', ')}.`);
    this.name = 'BatchLineConflictError';
  }
}

export interface ISunatBatchRepository {
  /** Reserva correlativo, comprueba que ningún comprobante esté en otro lote vigente con la misma acción y guarda. */
  create(dto: CreateSunatBatchDto, render: RenderBatch): Promise<SunatBatchEntity>;
  findById(id: string): Promise<SunatBatchEntity | null>;
  getLines(id: string): Promise<SunatBatchLineEntity[]>;
  list(companyId: string, filter?: SunatBatchFilter): Promise<SunatBatchEntity[]>;
  /** Lotes EN_PROCESO de todas las empresas (los más antiguos primero), para consultar su ticket. */
  listInProcess(limit: number): Promise<SunatBatchEntity[]>;
  /** Actualiza solo si el lote sigue en `expected` (evita dos envíos o consultas simultáneas). null si cambió. */
  update(id: string, expected: SunatBatchStatus[], patch: SunatBatchUpdate): Promise<SunatBatchEntity | null>;
}

export class MemorySunatBatchRepository implements ISunatBatchRepository {
  private batches = new Map<string, SunatBatchEntity>();
  private lines = new Map<string, SunatBatchLineEntity[]>();
  private queue: Promise<unknown> = Promise.resolve();

  /** Serializa las creaciones como lo hace el bloqueo de PostgreSQL. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  create(dto: CreateSunatBatchDto, render: RenderBatch): Promise<SunatBatchEntity> {
    return this.exclusive(async () => {
      const conflicts: Array<{ fullNumber: string; identifier: string }> = [];
      for (const line of dto.lines) {
        for (const batch of this.batches.values()) {
          if (batch.companyId !== dto.companyId || !ACTIVE_BATCH_STATUSES.includes(batch.status)) continue;
          if (this.lines.get(batch.id)!.some((l) => l.cpeId === line.cpeId && l.action === line.action)) {
            conflicts.push({ fullNumber: line.fullNumber, identifier: batch.identifier });
          }
        }
      }
      if (conflicts.length) throw new BatchLineConflictError(conflicts);
      const used = [...this.batches.values()]
        .filter((b) => b.companyId === dto.companyId && b.kind === dto.kind && b.issueDate === dto.issueDate)
        .map((b) => b.correlative);
      const correlative = (used.length ? Math.max(...used) : 0) + 1;
      const identifier = `${dto.kind}-${dto.issueDate.replace(/-/g, '')}-${correlative}`;
      const { xmlSigned, xmlHash } = await render(identifier, correlative);
      const now = new Date().toISOString();
      const entity: SunatBatchEntity = {
        id: randomUUID(),
        companyId: dto.companyId,
        kind: dto.kind,
        identifier,
        correlative,
        referenceDate: dto.referenceDate,
        issueDate: dto.issueDate,
        status: 'GENERADO',
        xmlSigned,
        xmlHash,
        sendAttempts: 0,
        createdBy: dto.createdBy,
        createdAt: now,
        updatedAt: now,
      };
      this.batches.set(entity.id, entity);
      this.lines.set(entity.id, dto.lines.map((line) => ({ ...line })));
      return { ...entity };
    });
  }

  async findById(id: string): Promise<SunatBatchEntity | null> {
    const batch = this.batches.get(id);
    return batch ? { ...batch } : null;
  }

  async getLines(id: string): Promise<SunatBatchLineEntity[]> {
    return (this.lines.get(id) ?? []).map((line) => ({ ...line }));
  }

  async listInProcess(limit: number): Promise<SunatBatchEntity[]> {
    return [...this.batches.values()]
      .filter((b) => b.status === 'EN_PROCESO')
      .sort((a, b) => (a.sentAt ?? a.createdAt).localeCompare(b.sentAt ?? b.createdAt))
      .slice(0, limit)
      .map((b) => ({ ...b }));
  }

  async list(companyId: string, filter: SunatBatchFilter = {}): Promise<SunatBatchEntity[]> {
    const all = [...this.batches.values()]
      .filter((b) => b.companyId === companyId && (!filter.kind || b.kind === filter.kind) && (!filter.status || b.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.identifier.localeCompare(a.identifier));
    const offset = filter.offset ?? 0;
    return all.slice(offset, filter.limit ? offset + filter.limit : undefined).map((b) => ({ ...b }));
  }

  async update(id: string, expected: SunatBatchStatus[], patch: SunatBatchUpdate): Promise<SunatBatchEntity | null> {
    const batch = this.batches.get(id);
    if (!batch || !expected.includes(batch.status)) return null;
    const updated: SunatBatchEntity = {
      ...batch,
      status: patch.status,
      ticket: patch.ticket ?? batch.ticket,
      sunatResponseCode: patch.sunatResponseCode ?? batch.sunatResponseCode,
      sunatDescription: patch.sunatDescription ?? batch.sunatDescription,
      cdrXml: patch.cdrXml ?? batch.cdrXml,
      lastError: patch.lastError === null ? undefined : patch.lastError ?? batch.lastError,
      sendAttempts: batch.sendAttempts + (patch.incrementAttempts ? 1 : 0),
      sentAt: patch.sentAt ?? batch.sentAt,
      resolvedAt: patch.resolvedAt ?? batch.resolvedAt,
      updatedAt: new Date().toISOString(),
    };
    this.batches.set(id, updated);
    return { ...updated };
  }
}
