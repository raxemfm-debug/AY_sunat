/**
 * Notas de crédito desde un comprobante emitido: qué se puede acreditar todavía y qué
 * líneas reproduce la nota. La API exige que el comprobante modificado exista en la
 * empresa, que coincidan cliente y moneda y que la suma de notas no supere su total.
 */
import { Decimal } from "decimal.js";
import type { CreditNoteSpecificData, IgvAffectationCode, ItemCalculationInput } from "../../core/tax-engine/types.js";
import type { CpeAggregate, ICpeRepository } from "../../database/repositories/cpe.repository.js";
import type { CpeDatabaseStatus, CpeDocumentEntity } from "../../database/repositories/types.js";
import type { EmitCpeRequest } from "./types.js";

/** Estados del comprobante original que no admiten nota de crédito. */
const BLOCKED_ORIGIN_STATUSES: readonly CpeDatabaseStatus[] = ["BORRADOR", "CALCULADO", "RECHAZADO", "DE_BAJA"];
/** Notas que ya no cuentan para el saldo: SUNAT las rechazó o se dieron de baja. */
const VOID_NOTE_STATUSES: readonly CpeDatabaseStatus[] = ["BORRADOR", "CALCULADO", "RECHAZADO", "DE_BAJA"];

export type CreditNoteErrorCode =
  | "CREDIT_NOTE_ORIGIN_NOT_FOUND"
  | "CREDIT_NOTE_ORIGIN_NOT_ELIGIBLE"
  | "CREDIT_NOTE_MISMATCH"
  | "CREDIT_NOTE_EXCEEDS_BALANCE";

export class CreditNoteRuleError extends Error {
  constructor(public readonly code: CreditNoteErrorCode, message: string) {
    super(message);
    this.name = "CreditNoteRuleError";
  }
}

export interface CreditNoteSummary {
  id: string;
  fullNumber: string;
  issueDate: string;
  status: CpeDatabaseStatus;
  discrepancyCode?: string;
  discrepancyReason?: string;
  totalPagar: string;
  /** false si SUNAT la rechazó o se dio de baja: no descuenta del saldo. */
  counts: boolean;
}

export interface CreditNoteSourceLine extends ItemCalculationInput {
  lineNumber: number;
  /** Importes del comprobante original, para mostrar y para limitar la devolución. */
  original: { quantity: string; unitValue: string; unitPrice: string; igvAmount: string; totalAmount: string; baseAmount: string; isGratuitous: boolean };
}

export interface CreditNoteSource {
  document: Pick<CpeDocumentEntity, "id" | "cpeType" | "series" | "correlative" | "fullNumber" | "issueDate" | "currency" | "exchangeRate" | "status" | "totalPagar" | "operacionesGratuitas" | "paymentMethod">;
  client: EmitCpeRequest["client"];
  /** Letra con la que debe empezar la serie de la nota: F (factura) o B (boleta). */
  seriesPrefix: "F" | "B";
  isExport: boolean;
  lines: CreditNoteSourceLine[];
  globalDiscountAmount?: string;
  creditNotes: CreditNoteSummary[];
  creditedTotal: string;
  remainingTotal: string;
  /** Motivos por los que no se puede emitir una nota de este comprobante (vacío = se puede). */
  blockers: string[];
}

const money = (value: Decimal.Value) => new Decimal(value).toFixed(2);

function creditNoteInfoOf(doc: CpeDocumentEntity): Partial<CreditNoteSpecificData> | undefined {
  const info = (doc.rawPayload as { creditNoteInfo?: Partial<CreditNoteSpecificData> } | undefined)?.creditNoteInfo;
  return info && typeof info === "object" ? info : undefined;
}

function referencesDocument(note: CpeDocumentEntity, original: CpeDocumentEntity): boolean {
  const info = creditNoteInfoOf(note);
  return Boolean(info)
    && info!.modifiedDocType === original.cpeType
    && String(info!.modifiedDocSeries ?? "").toUpperCase() === original.series
    && Number(info!.modifiedDocCorrelative) === original.correlative;
}

/** Notas de crédito de la empresa que modifican este comprobante, la más reciente primero. */
export async function findCreditNotesFor(repo: ICpeRepository, original: CpeDocumentEntity): Promise<CreditNoteSummary[]> {
  const candidates = await repo.listByCompany(original.companyId, { cpeType: "07", clientDocNumber: original.clientDocNumber });
  return candidates.filter((note) => referencesDocument(note, original)).map((note) => {
    const info = creditNoteInfoOf(note);
    return {
      id: note.id,
      fullNumber: note.fullNumber,
      issueDate: note.issueDate,
      status: note.status,
      discrepancyCode: info?.discrepancyCode,
      discrepancyReason: info?.discrepancyReason,
      totalPagar: note.totalPagar,
      counts: !VOID_NOTE_STATUSES.includes(note.status),
    };
  });
}

function creditedTotal(notes: CreditNoteSummary[]): Decimal {
  return notes.filter((note) => note.counts).reduce((sum, note) => sum.plus(note.totalPagar), new Decimal(0));
}

function originBlockers(doc: CpeDocumentEntity): string[] {
  if (doc.cpeType !== "01" && doc.cpeType !== "03") return ["Solo se emiten notas de crédito de facturas y boletas."];
  if (doc.status === "RECHAZADO") return [`${doc.fullNumber} fue rechazado por SUNAT: no existe para SUNAT y no se corrige con nota de crédito. Emite un comprobante nuevo.`];
  if (doc.status === "DE_BAJA") return [`${doc.fullNumber} está dado de baja: ya no admite notas de crédito.`];
  if (BLOCKED_ORIGIN_STATUSES.includes(doc.status)) return [`${doc.fullNumber} no llegó a firmarse: no admite notas de crédito.`];
  return [];
}

/**
 * Líneas del original listas para la nota. Se reconstruye el valor unitario a partir de la base
 * de la línea para que una anulación total reproduzca exactamente los mismos importes.
 */
function sourceLines({ document: doc, items }: CpeAggregate): CreditNoteSourceLine[] {
  const payloadItems = ((doc.rawPayload as { items?: Array<{ baseAmount?: string; isGratuitous?: boolean }> } | undefined)?.items) ?? [];
  return [...items].sort((a, b) => a.lineNumber - b.lineNumber).map((item, index) => {
    const quantity = new Decimal(item.quantity);
    const payload = payloadItems[index];
    const isGratuitous = Boolean(payload?.isGratuitous) || (Number(item.totalAmount) === 0 && Number(item.unitValue) > 0 && Number(item.igvAmount) === 0 && !["10", "20", "30", "40", "17"].includes(item.affectationType));
    const discount = new Decimal(item.discountAmount || 0);
    const base = payload?.baseAmount !== undefined
      ? new Decimal(payload.baseAmount)
      : isGratuitous
        ? new Decimal(item.unitValue).mul(quantity).minus(discount)
        : new Decimal(item.totalAmount).minus(item.igvAmount);
    const unitPrice = quantity.isZero() ? new Decimal(item.unitValue) : base.plus(discount).div(quantity);
    const line: CreditNoteSourceLine = {
      lineNumber: item.lineNumber,
      code: item.itemCode,
      description: item.description,
      quantity: quantity.toFixed(),
      unitCode: item.unitCode,
      unitPrice: unitPrice.toDecimalPlaces(10).toFixed(),
      priceIncludesIgv: false,
      affectationType: item.affectationType as IgvAffectationCode,
      original: {
        quantity: quantity.toFixed(),
        unitValue: item.unitValue,
        unitPrice: item.unitPrice,
        igvAmount: item.igvAmount,
        totalAmount: item.totalAmount,
        baseAmount: money(base),
        isGratuitous,
      },
    };
    if (!discount.isZero()) line.discountAmount = money(discount);
    return line;
  });
}

export async function buildCreditNoteSource(repo: ICpeRepository, aggregate: CpeAggregate): Promise<CreditNoteSource> {
  const doc = aggregate.document;
  const notes = await findCreditNotesFor(repo, doc);
  const credited = creditedTotal(notes);
  const remaining = Decimal.max(0, new Decimal(doc.totalPagar).minus(credited));
  const lines = sourceLines(aggregate);
  const linesTotal = lines.filter((line) => !line.original.isGratuitous).reduce((sum, line) => sum.plus(line.original.totalAmount), new Decimal(0));
  const globalDiscount = linesTotal.minus(doc.totalPagar);
  const payload = doc.rawPayload as { clientCountryCode?: string } | undefined;
  const blockers = originBlockers(doc);
  const hasOnerous = lines.some((line) => !line.original.isGratuitous);
  if (blockers.length === 0 && hasOnerous && remaining.isZero()) {
    blockers.push(`Las notas de crédito emitidas ya cubren el total de ${doc.fullNumber}.`);
  }
  return {
    document: {
      id: doc.id, cpeType: doc.cpeType, series: doc.series, correlative: doc.correlative, fullNumber: doc.fullNumber,
      issueDate: doc.issueDate, currency: doc.currency, exchangeRate: doc.exchangeRate, status: doc.status,
      totalPagar: doc.totalPagar, operacionesGratuitas: doc.operacionesGratuitas, paymentMethod: doc.paymentMethod,
    },
    client: {
      docType: doc.clientDocType as EmitCpeRequest["client"]["docType"],
      docNumber: doc.clientDocNumber,
      name: doc.clientName,
      address: doc.clientAddress,
      email: doc.clientEmail,
      countryCode: payload?.clientCountryCode,
    },
    seriesPrefix: doc.cpeType === "01" ? "F" : "B",
    isExport: Number(doc.operacionesExportacion ?? 0) > 0 || lines.some((line) => line.affectationType === "40"),
    lines,
    globalDiscountAmount: globalDiscount.greaterThan(0) ? money(globalDiscount) : undefined,
    creditNotes: notes,
    creditedTotal: money(credited),
    remainingTotal: money(remaining),
    blockers,
  };
}

/**
 * Reglas de la nota contra el comprobante que modifica. `noteTotal` es el total calculado de la nota
 * (vista previa). Se aplica igual en la vista previa y en la emisión.
 */
export async function assertCreditNoteAllowed(repo: ICpeRepository, request: EmitCpeRequest, noteTotal: string): Promise<void> {
  const info = request.creditNoteInfo;
  if (request.cpeType !== "07" || !info) return;
  const fullNumber = `${info.modifiedDocSeries.toUpperCase()}-${String(info.modifiedDocCorrelative).padStart(8, "0")}`;
  const aggregate = await repo.findByFullNumber(request.companyId, fullNumber);
  if (!aggregate || aggregate.document.companyId !== request.companyId || aggregate.document.cpeType !== info.modifiedDocType) {
    throw new CreditNoteRuleError(
      "CREDIT_NOTE_ORIGIN_NOT_FOUND",
      `No hay ${info.modifiedDocType === "01" ? "factura" : "boleta"} ${fullNumber} emitida por esta empresa: la nota de crédito debe modificar un comprobante registrado.`,
    );
  }
  const original = aggregate.document;
  const blockers = originBlockers(original);
  if (blockers.length) throw new CreditNoteRuleError("CREDIT_NOTE_ORIGIN_NOT_ELIGIBLE", blockers[0]);

  const mismatches: string[] = [];
  const expectedPrefix = original.cpeType === "01" ? "F" : "B";
  if (!request.series.toUpperCase().startsWith(expectedPrefix)) {
    mismatches.push(`La nota de crédito de ${original.cpeType === "01" ? "una factura" : "una boleta"} usa una serie que empieza con ${expectedPrefix}.`);
  }
  if (request.client.docType !== original.clientDocType || request.client.docNumber !== original.clientDocNumber) {
    mismatches.push(`El cliente debe ser el mismo de ${original.fullNumber} (${original.clientDocNumber}).`);
  }
  if ((request.currency ?? "PEN") !== original.currency) {
    mismatches.push(`La moneda debe ser la de ${original.fullNumber} (${original.currency}).`);
  }
  if (request.issueDate && request.issueDate < original.issueDate) {
    mismatches.push(`La fecha de la nota no puede ser anterior a la de ${original.fullNumber} (${original.issueDate}).`);
  }
  if (mismatches.length) {
    throw new CreditNoteRuleError("CREDIT_NOTE_MISMATCH", `Errores de validación de la nota de crédito:\n- ${mismatches.join("\n- ")}`);
  }

  const notes = await findCreditNotesFor(repo, original);
  const remaining = new Decimal(original.totalPagar).minus(creditedTotal(notes));
  if (new Decimal(noteTotal).greaterThan(remaining)) {
    throw new CreditNoteRuleError(
      "CREDIT_NOTE_EXCEEDS_BALANCE",
      `La nota suma ${money(noteTotal)} y a ${original.fullNumber} le quedan ${money(Decimal.max(0, remaining))} por acreditar (total ${original.totalPagar}${notes.some((n) => n.counts) ? `, ya acreditado ${money(creditedTotal(notes))}` : ""}).`,
    );
  }
}
