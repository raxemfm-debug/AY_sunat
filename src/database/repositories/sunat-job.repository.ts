import { randomUUID } from 'node:crypto';

/**
 * Cola de trabajos hacia SUNAT.
 * - SEND_CPE: envía un comprobante firmado con sendBill.
 * - SEND_BATCH: envía un resumen diario o comunicación de baja con sendSummary.
 * - POLL_BATCH: consulta el ticket de un lote con getStatus hasta que SUNAT responda.
 */
export type SunatJobKind = 'SEND_CPE' | 'SEND_BATCH' | 'POLL_BATCH';
export type SunatJobStatus = 'PENDING' | 'RUNNING' | 'DONE' | 'FAILED';

export const SUNAT_JOB_KINDS: readonly SunatJobKind[] = ['SEND_CPE', 'SEND_BATCH', 'POLL_BATCH'];
export const SUNAT_JOB_STATUSES: readonly SunatJobStatus[] = ['PENDING', 'RUNNING', 'DONE', 'FAILED'];

export interface SunatJobEntity {
  id: string;
  companyId: string;
  kind: SunatJobKind;
  /** Comprobante (SEND_CPE) o lote (SEND_BATCH, POLL_BATCH). */
  targetId: string;
  status: SunatJobStatus;
  /** Veces que un trabajador lo tomó. */
  attempts: number;
  maxAttempts: number;
  /** No se ejecuta antes de esta fecha. */
  runAt: string;
  lockedBy?: string;
  lockedUntil?: string;
  lastErrorCode?: string;
  lastError?: string;
  /** Resultado legible del último intento (estado SUNAT, ticket...). */
  result?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface EnqueueSunatJobDto {
  companyId: string;
  kind: SunatJobKind;
  targetId: string;
  maxAttempts: number;
  runAt: string;
  createdBy?: string;
  /** Solo lo crea si nunca hubo un trabajo de este tipo para el mismo destino. */
  onlyIfNoHistory?: boolean;
}

export interface SunatJobFilter {
  kind?: SunatJobKind;
  status?: SunatJobStatus;
  targetId?: string;
  limit?: number;
  offset?: number;
}

/** Cuántos trabajos hay por estado y cuántos están atrasados. */
export interface SunatJobSummary {
  pending: number;
  running: number;
  failed: number;
  done: number;
  /**
   * Pendientes que debían correr antes de `overdueBefore`, o en curso con la reserva vencida:
   * señal de que ningún trabajador está tomando la cola.
   */
  overdue: number;
}

export interface FinishJobUpdate {
  status: 'DONE' | 'FAILED';
  result?: string;
  lastErrorCode?: string | null;
  lastError?: string | null;
}

export interface RescheduleJobUpdate {
  runAt: string;
  result?: string;
  lastErrorCode?: string | null;
  lastError?: string | null;
  /** Una consulta de ticket "en proceso" no gasta un intento. */
  refundAttempt?: boolean;
}

export interface ISunatJobRepository {
  /** Crea el trabajo o devuelve el que ya está pendiente/en curso para el mismo destino. null solo con onlyIfNoHistory. */
  enqueue(dto: EnqueueSunatJobDto): Promise<{ job: SunatJobEntity; created: boolean } | null>;
  /**
   * Toma hasta `limit` trabajos vencidos (pendientes o con la reserva caducada) y los marca RUNNING
   * para `workerId` hasta `lockedUntil`. Suma un intento a cada uno.
   */
  claimDue(now: string, limit: number, workerId: string, lockedUntil: string): Promise<SunatJobEntity[]>;
  /** Cierra un trabajo; no hace nada si otro trabajador ya lo retomó (devuelve null). */
  finish(id: string, workerId: string, update: FinishJobUpdate, now: string): Promise<SunatJobEntity | null>;
  /** Lo devuelve a PENDING para más tarde; null si otro trabajador ya lo retomó. */
  reschedule(id: string, workerId: string, update: RescheduleJobUpdate, now: string): Promise<SunatJobEntity | null>;
  /** Reactiva un trabajo FAILED con los intentos a cero. null si no está FAILED o ya hay otro activo. */
  requeue(id: string, runAt: string, maxAttempts: number): Promise<SunatJobEntity | null>;
  findById(id: string): Promise<SunatJobEntity | null>;
  list(companyId: string, filter?: SunatJobFilter): Promise<SunatJobEntity[]>;
  summary(companyId: string, overdueBefore: string, now: string): Promise<SunatJobSummary>;
  /** Borra trabajos DONE terminados antes de `before`. */
  purgeDone(before: string): Promise<number>;
}

export class SunatJobConflictError extends Error {
  constructor(message = 'Ya hay un trabajo activo para este destino.') {
    super(message);
    this.name = 'SunatJobConflictError';
  }
}

const ACTIVE: SunatJobStatus[] = ['PENDING', 'RUNNING'];

export class MemorySunatJobRepository implements ISunatJobRepository {
  private jobs = new Map<string, SunatJobEntity>();

  private active(kind: SunatJobKind, targetId: string): SunatJobEntity | undefined {
    return [...this.jobs.values()].find((j) => j.kind === kind && j.targetId === targetId && ACTIVE.includes(j.status));
  }

  async enqueue(dto: EnqueueSunatJobDto): Promise<{ job: SunatJobEntity; created: boolean } | null> {
    const existing = this.active(dto.kind, dto.targetId);
    if (existing) return dto.onlyIfNoHistory ? null : { job: { ...existing }, created: false };
    if (dto.onlyIfNoHistory && [...this.jobs.values()].some((j) => j.kind === dto.kind && j.targetId === dto.targetId)) {
      return null;
    }
    const now = new Date().toISOString();
    const job: SunatJobEntity = {
      id: randomUUID(),
      companyId: dto.companyId,
      kind: dto.kind,
      targetId: dto.targetId,
      status: 'PENDING',
      attempts: 0,
      maxAttempts: dto.maxAttempts,
      runAt: dto.runAt,
      createdBy: dto.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    return { job: { ...job }, created: true };
  }

  async claimDue(now: string, limit: number, workerId: string, lockedUntil: string): Promise<SunatJobEntity[]> {
    const due = [...this.jobs.values()]
      .filter((j) => (j.status === 'PENDING' && j.runAt <= now) || (j.status === 'RUNNING' && (j.lockedUntil ?? '') < now))
      .sort((a, b) => a.runAt.localeCompare(b.runAt) || a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
    return due.map((job) => {
      Object.assign(job, { status: 'RUNNING', lockedBy: workerId, lockedUntil, attempts: job.attempts + 1, updatedAt: now });
      return { ...job };
    });
  }

  private owned(id: string, workerId: string): SunatJobEntity | null {
    const job = this.jobs.get(id);
    return job && job.status === 'RUNNING' && job.lockedBy === workerId ? job : null;
  }

  async finish(id: string, workerId: string, update: FinishJobUpdate, now: string): Promise<SunatJobEntity | null> {
    const job = this.owned(id, workerId);
    if (!job) return null;
    Object.assign(job, {
      status: update.status,
      result: update.result ?? job.result,
      lastErrorCode: update.lastErrorCode === undefined ? job.lastErrorCode : update.lastErrorCode ?? undefined,
      lastError: update.lastError === undefined ? job.lastError : update.lastError ?? undefined,
      lockedBy: undefined,
      lockedUntil: undefined,
      finishedAt: now,
      updatedAt: now,
    });
    return { ...job };
  }

  async reschedule(id: string, workerId: string, update: RescheduleJobUpdate, now: string): Promise<SunatJobEntity | null> {
    const job = this.owned(id, workerId);
    if (!job) return null;
    Object.assign(job, {
      status: 'PENDING',
      runAt: update.runAt,
      attempts: update.refundAttempt ? Math.max(0, job.attempts - 1) : job.attempts,
      result: update.result ?? job.result,
      lastErrorCode: update.lastErrorCode === undefined ? job.lastErrorCode : update.lastErrorCode ?? undefined,
      lastError: update.lastError === undefined ? job.lastError : update.lastError ?? undefined,
      lockedBy: undefined,
      lockedUntil: undefined,
      updatedAt: now,
    });
    return { ...job };
  }

  async requeue(id: string, runAt: string, maxAttempts: number): Promise<SunatJobEntity | null> {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'FAILED') return null;
    if (this.active(job.kind, job.targetId)) throw new SunatJobConflictError();
    Object.assign(job, {
      status: 'PENDING', attempts: 0, maxAttempts, runAt, finishedAt: undefined, updatedAt: new Date().toISOString(),
    });
    return { ...job };
  }

  async findById(id: string): Promise<SunatJobEntity | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  async list(companyId: string, filter: SunatJobFilter = {}): Promise<SunatJobEntity[]> {
    const offset = filter.offset ?? 0;
    return [...this.jobs.values()]
      .filter((j) => j.companyId === companyId)
      .filter((j) => !filter.kind || j.kind === filter.kind)
      .filter((j) => !filter.status || j.status === filter.status)
      .filter((j) => !filter.targetId || j.targetId === filter.targetId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .slice(offset, offset + (filter.limit ?? 50))
      .map((j) => ({ ...j }));
  }

  async summary(companyId: string, overdueBefore: string, now: string): Promise<SunatJobSummary> {
    const out: SunatJobSummary = { pending: 0, running: 0, failed: 0, done: 0, overdue: 0 };
    for (const j of this.jobs.values()) {
      if (j.companyId !== companyId) continue;
      if (j.status === 'PENDING') { out.pending += 1; if (j.runAt < overdueBefore) out.overdue += 1; }
      if (j.status === 'RUNNING') { out.running += 1; if ((j.lockedUntil ?? '') < now) out.overdue += 1; }
      if (j.status === 'FAILED') out.failed += 1;
      if (j.status === 'DONE') out.done += 1;
    }
    return out;
  }

  async purgeDone(before: string): Promise<number> {
    let removed = 0;
    for (const [id, job] of this.jobs) {
      if (job.status === 'DONE' && (job.finishedAt ?? '') < before) {
        this.jobs.delete(id);
        removed++;
      }
    }
    return removed;
  }
}
