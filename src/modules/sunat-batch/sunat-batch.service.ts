import JSZip from 'jszip';
import type { CompanyEntity, CpeDatabaseStatus, CpeDocumentEntity } from '../../database/repositories/types.js';
import type { ICpeRepository } from '../../database/repositories/cpe.repository.js';
import {
  BatchLineConflictError,
  type ISunatBatchRepository,
  type SunatBatchEntity,
  type SunatBatchFilter,
  type SunatBatchLineEntity,
} from '../../database/repositories/sunat-batch.repository.js';
import { signUblXml } from '../signing/xml-signer.js';
import type { CertificateData } from '../signing/types.js';
import { SunatSoapClient } from '../sunat-soap/sunat-soap-client.js';
import { limaDateTime } from '../cpe/cpe-orchestrator.js';
import { batchFileBaseName, buildSummaryDocumentsXml, buildVoidedDocumentsXml } from './batch-xml.js';
import { MAX_BATCH_LINES, type SummaryLineInput, type SunatBatchKind } from './types.js';

export type BatchErrorCode =
  | 'NOTHING_TO_SUMMARIZE'
  | 'CPE_NOT_ELIGIBLE'
  | 'CPE_NOT_FOUND'
  | 'BATCH_CONFLICT'
  | 'DEADLINE_EXCEEDED'
  | 'TOO_MANY_DOCUMENTS'
  | 'INVALID_STATE'
  | 'INVALID_INPUT';

export class SunatBatchError extends Error {
  constructor(
    public readonly code: BatchErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'SunatBatchError';
  }
}

export interface SunatSendContext {
  environment: 'beta' | 'production';
  /** Usuario y clave SOL de la empresa; en beta, sin ellos se usa MODDATOS. */
  sol?: { usuarioSol: string; claveSol: string } | null;
  fetchFn?: typeof fetch;
  customUrl?: string;
}

export interface SunatBatchServiceOptions {
  /**
   * Días calendario, contados desde la emisión, para informar/dar de baja (referencial: 7).
   * Confírmalo con la normativa vigente antes de producción.
   */
  maxDaysAfterIssue?: number;
  now?: () => Date;
}

export interface BatchWithLines {
  batch: SunatBatchEntity;
  lines: SunatBatchLineEntity[];
}

export interface VoidRequestItem {
  cpeId: string;
  reason: string;
}

export interface PendingSummaryDay {
  /** Fecha de emisión de los comprobantes (la del resumen). */
  referenceDate: string;
  count: number;
  receipts: number;
  creditNotes: number;
  /** Boletas menos notas, por moneda. */
  totals: Array<{ currency: string; total: string }>;
  daysElapsed: number;
  /** Días que quedan dentro del plazo configurado; negativo si ya venció. */
  daysLeft: number;
  expired: boolean;
  future: boolean;
  /** Notas de crédito sin la boleta que modifican: el resumen las rechazaría. */
  missingReference: string[];
  documents: Array<{ id: string; cpeType: string; fullNumber: string; clientName: string; clientDocNumber: string; currency: string; totalPagar: string }>;
}

export interface VoidableDocument {
  id: string;
  cpeType: string;
  fullNumber: string;
  issueDate: string;
  clientName: string;
  clientDocNumber: string;
  currency: string;
  totalPagar: string;
  /** RA: comunicación de baja (facturas y sus notas). RC: resumen diario con estado 3 (boletas y sus notas). */
  destination: SunatBatchKind;
  daysLeft: number;
  /** Notas de crédito vigentes que lo modifican: la pantalla avisa antes de darlo de baja. */
  creditNotes: string[];
  /** Si no se puede dar de baja, por qué. */
  blockedReason: string | null;
}

export interface VoidableDocuments {
  today: string;
  maxDaysAfterIssue: number;
  maxLinesPerBatch: number;
  truncated: boolean;
  documents: VoidableDocument[];
}

export interface PendingSummaries {
  today: string;
  maxDaysAfterIssue: number;
  maxLinesPerBatch: number;
  /** true si hay más pendientes de los que se revisaron (PENDING_SCAN_LIMIT por tipo). */
  truncated: boolean;
  days: PendingSummaryDay[];
}

/** Cuántos comprobantes por tipo se revisan para armar la lista de pendientes. */
export const PENDING_SCAN_LIMIT = 2000;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SIGNED_STATUSES = ['FIRMADO_XML'];
/** Comprobantes revisados por tipo para armar la lista de los que se pueden dar de baja. */
export const VOIDABLE_SCAN_LIMIT = 2000;
const ACCEPTED_STATUSES: CpeDatabaseStatus[] = ['ACEPTADO', 'ACEPTADO_CON_OBSERVACIONES'];

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Boletas y notas de crédito de boleta van en resumen diario; facturas y sus notas, en comunicación de baja. */
export function belongsToSummary(doc: Pick<CpeDocumentEntity, 'cpeType' | 'series'>): boolean {
  return doc.cpeType === '03' || (doc.cpeType === '07' && doc.series.startsWith('B'));
}

function creditNoteReference(doc: CpeDocumentEntity): SummaryLineInput['reference'] | null {
  const info = (doc.rawPayload as { creditNoteInfo?: { modifiedDocType?: string; modifiedDocSeries?: string; modifiedDocCorrelative?: number | string } }).creditNoteInfo;
  if (!info || info.modifiedDocType !== '03' || !info.modifiedDocSeries || info.modifiedDocCorrelative === undefined) return null;
  return { documentType: '03', fullNumber: `${info.modifiedDocSeries}-${String(info.modifiedDocCorrelative).padStart(8, '0')}` };
}

const RETIRO_GRAVADO = new Set(['11', '12', '13', '14', '15', '16']);

/**
 * Desglose de las gratuitas (gravadas 11-16, exoneradas 21, inafectas 31-36) a partir de las líneas
 * calculadas que se guardaron con el comprobante. Si el comprobante no las tiene, todo se trata como inafecto.
 */
export function freeBreakdown(doc: Pick<CpeDocumentEntity, 'operacionesGratuitas' | 'rawPayload'>): Pick<SummaryLineInput, 'gratuitasGravadas' | 'gratuitasExoneradas' | 'gratuitasInafectas' | 'igvGratuitas'> {
  const items = (doc.rawPayload as { items?: Array<{ baseAmount?: string; igvAffectationCode?: string; isGratuitous?: boolean }> } | null)?.items;
  if (doc.operacionesGratuitas === '0.00' || !Array.isArray(items)) {
    return { gratuitasInafectas: doc.operacionesGratuitas };
  }
  let gravadas = 0;
  let exoneradas = 0;
  let inafectas = 0;
  for (const item of items) {
    if (!item.isGratuitous) continue;
    const cents = Math.round(Number(item.baseAmount ?? 0) * 100);
    if (RETIRO_GRAVADO.has(item.igvAffectationCode ?? '')) gravadas += cents;
    else if (item.igvAffectationCode === '21') exoneradas += cents;
    else inafectas += cents;
  }
  const total = Math.round(Number(doc.operacionesGratuitas) * 100);
  // El total guardado manda: cualquier diferencia de redondeo se asigna al grupo inafecto.
  inafectas += total - (gravadas + exoneradas + inafectas);
  if (inafectas < 0) return { gratuitasInafectas: doc.operacionesGratuitas };
  const fmt = (c: number) => (c / 100).toFixed(2);
  return {
    gratuitasGravadas: fmt(gravadas),
    gratuitasExoneradas: fmt(exoneradas),
    gratuitasInafectas: fmt(inafectas),
    // IGV referencial a la tasa general; el resumen lo informa con la misma tasa que el gravado.
    igvGratuitas: fmt(Math.round(gravadas * 0.18)),
  };
}

function toSummaryLine(doc: CpeDocumentEntity, condition: SummaryLineInput['condition']): SummaryLineInput {
  const reference = doc.cpeType === '07' ? creditNoteReference(doc) : undefined;
  return {
    documentType: doc.cpeType as '03' | '07',
    fullNumber: doc.fullNumber,
    customerDocType: doc.clientDocType,
    customerDocNumber: doc.clientDocNumber,
    condition,
    currency: doc.currency,
    totalAmount: doc.totalPagar,
    gravadas: doc.operacionesGravadas,
    exoneradas: doc.operacionesExoneradas,
    inafectas: doc.operacionesInafectas,
    gratuitas: doc.operacionesGratuitas,
    ...freeBreakdown(doc),
    customerName: doc.clientName,
    igv: doc.montoIgv,
    reference: reference ?? undefined,
  };
}

export async function zipBatchXml(ruc: string, identifier: string, xmlSigned: string): Promise<{ fileName: string; zip: Buffer }> {
  const base = batchFileBaseName(ruc, identifier);
  const zip = new JSZip();
  zip.file(`${base}.xml`, xmlSigned);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { fileName: `${base}.zip`, zip: buffer };
}

export class SunatBatchService {
  private readonly maxDays: number;
  private readonly now: () => Date;

  constructor(
    private readonly cpeRepo: ICpeRepository,
    private readonly batchRepo: ISunatBatchRepository,
    options: SunatBatchServiceOptions = {},
  ) {
    this.maxDays = options.maxDaysAfterIssue ?? 7;
    this.now = options.now ?? (() => new Date());
  }

  private today(): string {
    return limaDateTime(this.now()).date;
  }

  private checkDeadline(issueDate: string, fullNumbers: string[]): void {
    const today = this.today();
    if (issueDate > today) throw new SunatBatchError('INVALID_INPUT', `La fecha ${issueDate} es posterior a hoy (${today}).`);
    const late = daysBetween(issueDate, today);
    if (late > this.maxDays) {
      throw new SunatBatchError(
        'DEADLINE_EXCEEDED',
        `Pasaron ${late} días desde la emisión (${issueDate}); el plazo configurado es de ${this.maxDays}.`,
        { issueDate, documents: fullNumbers },
      );
    }
  }

  private async loadCompanyDocs(company: CompanyEntity, ids: string[]): Promise<CpeDocumentEntity[]> {
    const docs: CpeDocumentEntity[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const aggregate = await this.cpeRepo.findById(id).catch(() => null);
      // Un comprobante de otra empresa se trata igual que uno inexistente.
      if (!aggregate || aggregate.document.companyId !== company.id) missing.push(id);
      else docs.push(aggregate.document);
    }
    if (missing.length) throw new SunatBatchError('CPE_NOT_FOUND', 'Comprobantes no encontrados.', { cpeIds: missing });
    return docs;
  }

  private async persist(
    company: CompanyEntity,
    kind: SunatBatchKind,
    referenceDate: string,
    lines: SunatBatchLineEntity[],
    certificate: CertificateData,
    actorUserId: string | undefined,
    buildXml: (identifier: string, issueDate: string) => string,
  ): Promise<BatchWithLines> {
    const issueDate = this.today();
    try {
      const batch = await this.batchRepo.create(
        { companyId: company.id, kind, referenceDate, issueDate, createdBy: actorUserId, lines },
        async (identifier) => {
          const signed = signUblXml(buildXml(identifier, issueDate), certificate);
          return { xmlSigned: signed.signedXml, xmlHash: signed.hashCpe };
        },
      );
      return { batch, lines };
    } catch (error) {
      if (error instanceof BatchLineConflictError) {
        throw new SunatBatchError('BATCH_CONFLICT', error.message, { conflicts: error.conflicts });
      }
      throw error;
    }
  }

  /**
   * Resumen diario: informa boletas y notas de crédito de boleta firmadas de una fecha.
   * Sin cpeIds toma todas las pendientes de esa fecha.
   */
  async createDailySummary(
    company: CompanyEntity,
    input: { referenceDate: string; cpeIds?: string[] },
    certificate: CertificateData,
    actorUserId?: string,
  ): Promise<BatchWithLines> {
    if (!DATE.test(input.referenceDate)) throw new SunatBatchError('INVALID_INPUT', 'referenceDate debe tener formato YYYY-MM-DD.');
    let docs: CpeDocumentEntity[];
    if (input.cpeIds?.length) {
      if (new Set(input.cpeIds).size !== input.cpeIds.length) throw new SunatBatchError('INVALID_INPUT', 'cpeIds tiene comprobantes repetidos.');
      docs = await this.loadCompanyDocs(company, input.cpeIds);
      const problems = docs.flatMap((doc) => {
        if (!belongsToSummary(doc)) return [{ fullNumber: doc.fullNumber, reason: 'Solo boletas y notas de crédito de boleta van en el resumen diario.' }];
        if (doc.issueDate !== input.referenceDate) return [{ fullNumber: doc.fullNumber, reason: `Fue emitido el ${doc.issueDate}, no el ${input.referenceDate}.` }];
        if (!SIGNED_STATUSES.includes(doc.status)) return [{ fullNumber: doc.fullNumber, reason: `Estado ${doc.status}: solo se informan comprobantes firmados y aún no informados.` }];
        return [];
      });
      if (problems.length) throw new SunatBatchError('CPE_NOT_ELIGIBLE', 'Hay comprobantes que no pueden ir en este resumen.', { problems });
    } else {
      const candidates = await Promise.all(
        ['03', '07'].map((cpeType) =>
          this.cpeRepo.listByCompany(company.id, { cpeType, startDate: input.referenceDate, endDate: input.referenceDate, status: 'FIRMADO_XML', limit: MAX_BATCH_LINES + 1 }),
        ),
      );
      const pending = await this.withoutActiveLines(candidates.flat().filter(belongsToSummary));
      docs = pending.sort((a, b) => a.fullNumber.localeCompare(b.fullNumber));
      if (!docs.length) throw new SunatBatchError('NOTHING_TO_SUMMARIZE', `No hay boletas ni notas pendientes de informar del ${input.referenceDate}.`);
    }
    if (docs.length > MAX_BATCH_LINES) {
      throw new SunatBatchError('TOO_MANY_DOCUMENTS', `Un resumen admite hasta ${MAX_BATCH_LINES} comprobantes; envía la lista en partes con cpeIds.`);
    }
    const missingRef = docs.filter((doc) => doc.cpeType === '07' && !creditNoteReference(doc));
    if (missingRef.length) {
      throw new SunatBatchError('CPE_NOT_ELIGIBLE', 'Notas de crédito sin la boleta que modifican.', {
        problems: missingRef.map((doc) => ({ fullNumber: doc.fullNumber, reason: 'No se guardó el comprobante que modifica; emítela de nuevo.' })),
      });
    }
    this.checkDeadline(input.referenceDate, docs.map((doc) => doc.fullNumber));
    const summaryLines = docs.map((doc) => toSummaryLine(doc, '1'));
    return this.persist(
      company,
      'RC',
      input.referenceDate,
      docs.map((doc, index) => ({
        lineNumber: index + 1,
        cpeId: doc.id,
        cpeType: doc.cpeType as '03' | '07',
        fullNumber: doc.fullNumber,
        action: 'INFORM',
        conditionCode: '1',
      })),
      certificate,
      actorUserId,
      (identifier, issueDate) =>
        buildSummaryDocumentsXml({ issuer: company, id: identifier, referenceDate: input.referenceDate, issueDate, lines: summaryLines }),
    );
  }

  /**
   * Boletas y notas de boleta firmadas que aún no están en ningún resumen vigente, agrupadas por
   * fecha de emisión, con el plazo que queda para informarlas. Es lo que la pantalla ofrece generar.
   */
  async pendingDailySummaries(company: CompanyEntity): Promise<PendingSummaries> {
    const limit = PENDING_SCAN_LIMIT;
    const candidates = await Promise.all(
      ['03', '07'].map((cpeType) => this.cpeRepo.listByCompany(company.id, { cpeType, status: 'FIRMADO_XML', limit: limit + 1 })),
    );
    const truncated = candidates.some((list) => list.length > limit);
    const docs = await this.withoutActiveLines(candidates.flatMap((list) => list.slice(0, limit)).filter(belongsToSummary));
    const today = this.today();
    const byDate = new Map<string, CpeDocumentEntity[]>();
    for (const doc of docs) byDate.set(doc.issueDate, [...(byDate.get(doc.issueDate) ?? []), doc]);
    const days: PendingSummaryDay[] = [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([referenceDate, list]) => {
        list.sort((a, b) => a.fullNumber.localeCompare(b.fullNumber));
        const totals = new Map<string, number>();
        for (const doc of list) {
          // Las notas de crédito restan del total que se informa ese día.
          const cents = Math.round(Number(doc.totalPagar) * 100) * (doc.cpeType === '07' ? -1 : 1);
          totals.set(doc.currency, (totals.get(doc.currency) ?? 0) + cents);
        }
        const elapsed = daysBetween(referenceDate, today);
        return {
          referenceDate,
          count: list.length,
          receipts: list.filter((doc) => doc.cpeType === '03').length,
          creditNotes: list.filter((doc) => doc.cpeType === '07').length,
          totals: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, cents]) => ({ currency, total: (cents / 100).toFixed(2) })),
          daysElapsed: elapsed,
          daysLeft: this.maxDays - elapsed,
          expired: elapsed > this.maxDays,
          future: referenceDate > today,
          missingReference: list.filter((doc) => doc.cpeType === '07' && !creditNoteReference(doc)).map((doc) => doc.fullNumber),
          documents: list.map((doc) => ({
            id: doc.id, cpeType: doc.cpeType, fullNumber: doc.fullNumber, clientName: doc.clientName,
            clientDocNumber: doc.clientDocNumber, currency: doc.currency, totalPagar: doc.totalPagar,
          })),
        };
      });
    return { today, maxDaysAfterIssue: this.maxDays, maxLinesPerBatch: MAX_BATCH_LINES, truncated, days };
  }

  /**
   * Comprobantes aceptados que todavía se pueden dar de baja: dentro del plazo y sin otra baja vigente.
   * Es la lista que ofrece la pantalla; createVoiding vuelve a validar todo al generar.
   */
  async voidableDocuments(company: CompanyEntity): Promise<VoidableDocuments> {
    const today = this.today();
    const startDate = new Date(Date.parse(`${today}T00:00:00Z`) - this.maxDays * 86_400_000).toISOString().slice(0, 10);
    const limit = VOIDABLE_SCAN_LIMIT;
    const lists = await Promise.all(
      ACCEPTED_STATUSES.flatMap((status) => ['01', '03', '07'].map((cpeType) =>
        this.cpeRepo.listByCompany(company.id, { cpeType, status, startDate, endDate: today, limit: limit + 1 }))),
    );
    const truncated = lists.some((list) => list.length > limit);
    const accepted = lists.flatMap((list) => list.slice(0, limit));
    const voiding = await this.activeLineIds(company.id, ['RC', 'RA'], 'VOID');
    // Notas vigentes que modifican cada comprobante (las dadas de baja o rechazadas no cuentan).
    const notes = (await this.cpeRepo.listByCompany(company.id, { cpeType: '07', startDate, limit: limit * 2 }))
      .filter((doc) => !['DE_BAJA', 'RECHAZADO'].includes(doc.status));
    const notesByTarget = new Map<string, string[]>();
    for (const note of notes) {
      const info = (note.rawPayload as { creditNoteInfo?: { modifiedDocType?: string; modifiedDocSeries?: string; modifiedDocCorrelative?: number | string } } | null)?.creditNoteInfo;
      if (!info?.modifiedDocSeries || info.modifiedDocCorrelative === undefined) continue;
      const target = `${info.modifiedDocType}|${info.modifiedDocSeries.toUpperCase()}-${String(info.modifiedDocCorrelative).padStart(8, '0')}`;
      notesByTarget.set(target, [...(notesByTarget.get(target) ?? []), note.fullNumber]);
    }
    const documents = accepted
      .filter((doc) => !voiding.has(doc.id))
      .sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.fullNumber.localeCompare(b.fullNumber))
      .map((doc): VoidableDocument => {
        const creditNotes = (notesByTarget.get(`${doc.cpeType}|${doc.fullNumber}`) ?? []).sort();
        let blockedReason: string | null = null;
        if (doc.cpeType === '07' && belongsToSummary(doc) && !creditNoteReference(doc)) blockedReason = 'No se guardó la boleta que modifica.';
        return {
          id: doc.id, cpeType: doc.cpeType, fullNumber: doc.fullNumber, issueDate: doc.issueDate,
          clientName: doc.clientName, clientDocNumber: doc.clientDocNumber, currency: doc.currency, totalPagar: doc.totalPagar,
          destination: belongsToSummary(doc) ? 'RC' : 'RA',
          daysLeft: this.maxDays - daysBetween(doc.issueDate, today),
          creditNotes,
          blockedReason,
        };
      });
    return { today, maxDaysAfterIssue: this.maxDays, maxLinesPerBatch: MAX_BATCH_LINES, truncated, documents };
  }

  /** Comprobantes que ya tienen una línea con esa acción en un lote vigente. */
  private async activeLineIds(companyId: string, kinds: SunatBatchKind[], action: 'INFORM' | 'VOID'): Promise<Set<string>> {
    const taken = new Set<string>();
    for (const kind of kinds) {
      for (const status of ['GENERADO', 'EN_PROCESO', 'ERROR_ENVIO', 'ACEPTADO'] as const) {
        for (let offset = 0; ; offset += 200) {
          const page = await this.batchRepo.list(companyId, { kind, status, limit: 200, offset });
          for (const batch of page) {
            for (const line of await this.batchRepo.getLines(batch.id)) if (line.action === action) taken.add(line.cpeId);
          }
          if (page.length < 200) break;
        }
      }
    }
    return taken;
  }

  /** Quita los que ya están en un lote vigente para informar (selección automática). */
  private async withoutActiveLines(docs: CpeDocumentEntity[]): Promise<CpeDocumentEntity[]> {
    if (!docs.length) return docs;
    const taken = await this.activeLineIds(docs[0].companyId, ['RC'], 'INFORM');
    return docs.filter((doc) => !taken.has(doc.id));
  }


  /**
   * Baja de comprobantes aceptados. Facturas y sus notas: comunicación de baja (RA).
   * Boletas y sus notas: resumen diario con estado 3 (anular). Un lote por tipo y fecha de emisión.
   */
  async createVoiding(
    company: CompanyEntity,
    items: VoidRequestItem[],
    certificate: CertificateData,
    actorUserId?: string,
  ): Promise<BatchWithLines[]> {
    if (!items.length) throw new SunatBatchError('INVALID_INPUT', 'Indica al menos un comprobante para dar de baja.');
    if (items.length > MAX_BATCH_LINES) throw new SunatBatchError('TOO_MANY_DOCUMENTS', `Máximo ${MAX_BATCH_LINES} comprobantes por solicitud.`);
    if (new Set(items.map((item) => item.cpeId)).size !== items.length) throw new SunatBatchError('INVALID_INPUT', 'Hay comprobantes repetidos.');
    for (const item of items) {
      const reason = item.reason?.trim() ?? '';
      if (!reason || reason.length > 100) throw new SunatBatchError('INVALID_INPUT', 'Cada baja necesita un motivo (máximo 100 caracteres).');
    }
    const docs = await this.loadCompanyDocs(company, items.map((item) => item.cpeId));
    const reasons = new Map(items.map((item) => [item.cpeId, item.reason.trim()]));
    const problems = docs
      .filter((doc) => !ACCEPTED_STATUSES.includes(doc.status))
      .map((doc) => ({ fullNumber: doc.fullNumber, reason: `Estado ${doc.status}: solo se da de baja un comprobante aceptado por SUNAT.` }));
    const unsupported = docs.filter((doc) => !['01', '03', '07'].includes(doc.cpeType));
    problems.push(...unsupported.map((doc) => ({ fullNumber: doc.fullNumber, reason: `Tipo ${doc.cpeType} no admite baja aquí.` })));
    const ncWithoutRef = docs.filter((doc) => doc.cpeType === '07' && belongsToSummary(doc) && !creditNoteReference(doc));
    problems.push(...ncWithoutRef.map((doc) => ({ fullNumber: doc.fullNumber, reason: 'No se guardó la boleta que modifica.' })));
    if (problems.length) throw new SunatBatchError('CPE_NOT_ELIGIBLE', 'Hay comprobantes que no se pueden dar de baja.', { problems });

    // Agrupar por destino (RC/RA) y fecha de emisión.
    const groups = new Map<string, { kind: SunatBatchKind; date: string; docs: CpeDocumentEntity[] }>();
    for (const doc of docs) {
      const kind: SunatBatchKind = belongsToSummary(doc) ? 'RC' : 'RA';
      const key = `${kind}|${doc.issueDate}`;
      if (!groups.has(key)) groups.set(key, { kind, date: doc.issueDate, docs: [] });
      groups.get(key)!.docs.push(doc);
    }
    for (const group of groups.values()) this.checkDeadline(group.date, group.docs.map((doc) => doc.fullNumber));

    const created: BatchWithLines[] = [];
    for (const group of [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind))) {
      const sorted = group.docs.sort((a, b) => a.fullNumber.localeCompare(b.fullNumber));
      const lines: SunatBatchLineEntity[] = sorted.map((doc, index) => ({
        lineNumber: index + 1,
        cpeId: doc.id,
        cpeType: doc.cpeType as '01' | '03' | '07',
        fullNumber: doc.fullNumber,
        action: 'VOID',
        conditionCode: group.kind === 'RC' ? '3' : undefined,
        voidReason: reasons.get(doc.id),
      }));
      created.push(
        await this.persist(company, group.kind, group.date, lines, certificate, actorUserId, (identifier, issueDate) =>
          group.kind === 'RC'
            ? buildSummaryDocumentsXml({ issuer: company, id: identifier, referenceDate: group.date, issueDate, lines: sorted.map((doc) => toSummaryLine(doc, '3')) })
            : buildVoidedDocumentsXml({
                issuer: company,
                id: identifier,
                referenceDate: group.date,
                issueDate,
                lines: sorted.map((doc) => ({ documentType: doc.cpeType as '01' | '07', series: doc.series, correlative: doc.correlative, reason: reasons.get(doc.id)! })),
              }),
        ),
      );
    }
    return created;
  }

  async get(company: CompanyEntity, batchId: string): Promise<BatchWithLines | null> {
    const batch = await this.batchRepo.findById(batchId);
    if (!batch || batch.companyId !== company.id) return null;
    return { batch, lines: await this.batchRepo.getLines(batch.id) };
  }

  list(company: CompanyEntity, filter: SunatBatchFilter): Promise<SunatBatchEntity[]> {
    return this.batchRepo.list(company.id, filter);
  }

  private client(company: CompanyEntity, ctx: SunatSendContext): SunatSoapClient {
    if (ctx.environment === 'production' && !ctx.sol) {
      throw new SunatBatchError('INVALID_STATE', 'Producción requiere el usuario y la clave SOL de la empresa.');
    }
    return new SunatSoapClient({
      credentials: {
        ruc: company.ruc,
        // MODDATOS/moddatos es el usuario genérico de homologación: solo en beta.
        username: ctx.sol?.usuarioSol ?? 'MODDATOS',
        password: ctx.sol?.claveSol ?? 'moddatos',
      },
      environment: ctx.environment,
      fetchFn: ctx.fetchFn,
      customUrl: ctx.customUrl,
    });
  }

  /** Envía el lote (sendSummary). Si SUNAT entrega ticket queda EN_PROCESO; si no, ERROR_ENVIO y se puede reintentar. */
  async send(company: CompanyEntity, batchId: string, ctx: SunatSendContext): Promise<BatchWithLines> {
    const current = await this.get(company, batchId);
    if (!current) throw new SunatBatchError('CPE_NOT_FOUND', 'Lote no encontrado.');
    const { batch } = current;
    if (batch.status !== 'GENERADO' && batch.status !== 'ERROR_ENVIO') {
      throw new SunatBatchError('INVALID_STATE', `El lote ${batch.identifier} está ${batch.status}; solo se envía uno GENERADO o con ERROR_ENVIO.`);
    }
    const client = this.client(company, ctx);
    const { fileName, zip } = await zipBatchXml(company.ruc, batch.identifier, batch.xmlSigned);
    const result = await client.sendSummaryZip(fileName, zip);
    const now = this.now().toISOString();
    const updated = result.status === 'TICKET'
      ? await this.batchRepo.update(batch.id, [batch.status], {
          status: 'EN_PROCESO', ticket: result.ticket, lastError: null, incrementAttempts: true, sentAt: now,
        })
      : await this.batchRepo.update(batch.id, [batch.status], {
          status: 'ERROR_ENVIO',
          lastError: result.fault?.sunatErrorCode ? `${result.fault.sunatErrorCode}: ${result.message}` : result.message,
          incrementAttempts: true,
        });
    if (!updated) throw new SunatBatchError('INVALID_STATE', `El lote ${batch.identifier} cambió mientras se enviaba; vuelve a consultarlo.`);
    return { batch: updated, lines: current.lines };
  }

  /**
   * Consulta el ticket (getStatus). Aceptado: los comprobantes quedan ACEPTADO (informados) o DE_BAJA.
   * Rechazado: los comprobantes quedan libres para un nuevo lote.
   */
  async checkStatus(company: CompanyEntity, batchId: string, ctx: SunatSendContext): Promise<BatchWithLines> {
    const current = await this.get(company, batchId);
    if (!current) throw new SunatBatchError('CPE_NOT_FOUND', 'Lote no encontrado.');
    const { batch, lines } = current;
    if (batch.status !== 'EN_PROCESO' || !batch.ticket) {
      throw new SunatBatchError('INVALID_STATE', `El lote ${batch.identifier} está ${batch.status}; solo se consulta uno EN_PROCESO.`);
    }
    const result = await this.client(company, ctx).getStatus(batch.ticket);
    const now = this.now().toISOString();

    if (result.status === 'IN_PROCESS' || result.status === 'NETWORK_ERROR' || result.status === 'SOAP_FAULT') {
      // El ticket sigue vigente: se vuelve a consultar más tarde.
      const updated = await this.batchRepo.update(batch.id, ['EN_PROCESO'], {
        status: 'EN_PROCESO',
        lastError: result.status === 'IN_PROCESS' ? null : result.message,
      });
      return { batch: updated ?? batch, lines };
    }

    const cdr = result.cdr;
    if (result.status === 'REJECTED') {
      const updated = await this.batchRepo.update(batch.id, ['EN_PROCESO'], {
        status: 'RECHAZADO',
        sunatResponseCode: cdr?.responseCode ?? result.statusCode,
        sunatDescription: result.message,
        cdrXml: cdr?.xmlContent,
        resolvedAt: now,
      });
      if (!updated) throw new SunatBatchError('INVALID_STATE', 'El lote cambió durante la consulta; vuelve a consultarlo.');
      return { batch: updated, lines };
    }

    // Aceptado: primero los comprobantes (idempotente) y luego el lote, para que un corte no deje el lote aceptado a medias.
    for (const line of lines) {
      await this.cpeRepo.updateStatus(line.cpeId, {
        status: line.action === 'VOID' ? 'DE_BAJA' : 'ACEPTADO',
        sunatResponseCode: cdr?.responseCode ?? '0',
        sunatDescription: line.action === 'VOID'
          ? `Baja aceptada en ${batch.identifier}`
          : `Informado en ${batch.identifier}`,
        cdrReceivedAt: now,
      });
    }
    const updated = await this.batchRepo.update(batch.id, ['EN_PROCESO'], {
      status: 'ACEPTADO',
      sunatResponseCode: cdr?.responseCode ?? '0',
      sunatDescription: result.message,
      cdrXml: cdr?.xmlContent,
      lastError: null,
      resolvedAt: now,
    });
    if (!updated) throw new SunatBatchError('INVALID_STATE', 'El lote cambió durante la consulta; vuelve a consultarlo.');
    return { batch: updated, lines };
  }
}
