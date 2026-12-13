import { Decimal } from "decimal.js";
import type { CpeDocumentEntity } from "../../database/repositories/types.js";
import type { SireRvieLineData } from "../sire/types.js";
import { buildSireCar } from "../sire/car-generator.js";
import type { CsvColumn } from "./csv.js";

/**
 * REGISTRO DE VENTAS DEL PERÍODO (base del RVIE y de la preliquidación).
 * Uso interno y de revisión: no reemplaza la propuesta ni el registro de SIRE.
 */
export type SalesRowState = "VALIDO" | "PENDIENTE_SUNAT" | "ANULADO";

/** Estados que no forman parte del registro (no llegaron a emitirse o SUNAT los rechazó). */
export const SALES_EXCLUDED_STATUSES = ["BORRADOR", "CALCULADO", "RECHAZADO"] as const;
const PENDING_STATUSES = new Set(["FIRMADO_XML", "ENVIADO_SUNAT"]);

export interface ModifiedDocumentRef {
  cpeType: string;
  series: string;
  correlative: number;
  issueDate?: string;
}

export interface SalesRegisterRow {
  cpeId: string;
  issueDate: string;
  cpeType: "01" | "03" | "07";
  series: string;
  correlative: number;
  fullNumber: string;
  clientDocType: string;
  clientDocNumber: string;
  clientName: string;
  currency: "PEN" | "USD";
  exchangeRate?: string;
  /** Importes en la moneda del comprobante; negativos en notas de crédito, cero si está anulado. */
  taxableBase: string;
  exonerated: string;
  unaffected: string;
  /** Valor facturado de la exportación (afectación 40). */
  exported: string;
  igv: string;
  total: string;
  /** Los mismos importes en soles (con el tipo de cambio del comprobante). */
  taxableBasePen: string;
  exoneratedPen: string;
  unaffectedPen: string;
  exportedPen: string;
  igvPen: string;
  totalPen: string;
  status: CpeDocumentEntity["status"];
  state: SalesRowState;
  sunatResponseCode?: string;
  modified?: ModifiedDocumentRef;
}

export interface SalesTotals {
  documents: number;
  taxableBase: string;
  exonerated: string;
  unaffected: string;
  exported: string;
  igv: string;
  total: string;
}

export interface SalesRegister {
  period: string;
  rows: SalesRegisterRow[];
  /** Totales en soles por tipo de comprobante y del período (sin anulados; notas restan). */
  totalsByType: Record<"01" | "03" | "07", SalesTotals>;
  totals: SalesTotals;
  pendingSunat: number;
  voided: number;
  /** Comprobantes del período fuera del registro: borradores o rechazados por SUNAT. */
  excluded: number;
  warnings: string[];
}

const ZERO = new Decimal(0);
const money = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

export function periodRange(period: string): { startDate: string; endDate: string } {
  const [year, month] = period.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { startDate: `${period}-01`, endDate: `${period}-${String(last).padStart(2, "0")}` };
}

export function modifiedRefFromPayload(doc: CpeDocumentEntity): ModifiedDocumentRef | undefined {
  const info = (doc.rawPayload as { creditNoteInfo?: { modifiedDocType?: string; modifiedDocSeries?: string; modifiedDocCorrelative?: number | string } })
    .creditNoteInfo;
  if (!info?.modifiedDocType || !info.modifiedDocSeries || info.modifiedDocCorrelative === undefined) return undefined;
  return { cpeType: info.modifiedDocType, series: info.modifiedDocSeries, correlative: Number(info.modifiedDocCorrelative) };
}

function emptyTotals(): { documents: number; b: Decimal; e: Decimal; u: Decimal; x: Decimal; i: Decimal; t: Decimal } {
  return { documents: 0, b: ZERO, e: ZERO, u: ZERO, x: ZERO, i: ZERO, t: ZERO };
}
const presentTotals = (acc: ReturnType<typeof emptyTotals>): SalesTotals => ({
  documents: acc.documents,
  taxableBase: money(acc.b),
  exonerated: money(acc.e),
  unaffected: money(acc.u),
  exported: money(acc.x),
  igv: money(acc.i),
  total: money(acc.t),
});

/**
 * Arma el registro a partir de los comprobantes del período.
 * `modifiedIssueDates` trae la fecha de los comprobantes que modifican las notas (por número completo).
 */
export function buildSalesRegister(
  period: string,
  documents: readonly CpeDocumentEntity[],
  modifiedIssueDates: ReadonlyMap<string, string> = new Map(),
): SalesRegister {
  const warnings: string[] = [];
  const rows: SalesRegisterRow[] = [];
  let excluded = 0;

  for (const doc of documents) {
    if (!doc.issueDate.startsWith(period)) continue;
    if ((SALES_EXCLUDED_STATUSES as readonly string[]).includes(doc.status)) {
      excluded++;
      continue;
    }
    if (doc.cpeType !== "01" && doc.cpeType !== "03" && doc.cpeType !== "07") continue;
    const state: SalesRowState = doc.status === "DE_BAJA" ? "ANULADO" : PENDING_STATUSES.has(doc.status) ? "PENDIENTE_SUNAT" : "VALIDO";
    const sign = state === "ANULADO" ? ZERO : doc.cpeType === "07" ? new Decimal(-1) : new Decimal(1);
    let rate = new Decimal(1);
    if (doc.currency === "USD") {
      if (doc.exchangeRate && new Decimal(doc.exchangeRate).gt(0)) rate = new Decimal(doc.exchangeRate);
      else warnings.push(`${doc.fullNumber}: comprobante en dólares sin tipo de cambio; se sumó sin convertir.`);
    }
    const amount = (value: string) => new Decimal(value || 0).mul(sign);
    const b = amount(doc.operacionesGravadas);
    const e = amount(doc.operacionesExoneradas);
    const u = amount(doc.operacionesInafectas);
    const x = amount(doc.operacionesExportacion ?? "0.00");
    const i = amount(doc.montoIgv);
    const t = amount(doc.totalPagar);
    const modified = doc.cpeType === "07" ? modifiedRefFromPayload(doc) : undefined;
    if (modified) {
      const key = `${modified.series}-${String(modified.correlative).padStart(8, "0")}`;
      modified.issueDate = modifiedIssueDates.get(key);
    }
    rows.push({
      cpeId: doc.id,
      issueDate: doc.issueDate,
      cpeType: doc.cpeType,
      series: doc.series,
      correlative: doc.correlative,
      fullNumber: doc.fullNumber,
      clientDocType: doc.clientDocType,
      clientDocNumber: doc.clientDocNumber,
      clientName: doc.clientName,
      currency: doc.currency,
      exchangeRate: doc.currency === "USD" ? doc.exchangeRate : undefined,
      taxableBase: money(b),
      exonerated: money(e),
      unaffected: money(u),
      exported: money(x),
      igv: money(i),
      total: money(t),
      taxableBasePen: money(b.mul(rate)),
      exoneratedPen: money(e.mul(rate)),
      unaffectedPen: money(u.mul(rate)),
      exportedPen: money(x.mul(rate)),
      igvPen: money(i.mul(rate)),
      totalPen: money(t.mul(rate)),
      status: doc.status,
      state,
      sunatResponseCode: doc.sunatResponseCode,
      modified,
    });
  }

  rows.sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.cpeType.localeCompare(b.cpeType) || a.series.localeCompare(b.series) || a.correlative - b.correlative);

  const byType = { "01": emptyTotals(), "03": emptyTotals(), "07": emptyTotals() };
  const all = emptyTotals();
  for (const row of rows) {
    if (row.state === "ANULADO") continue;
    for (const acc of [byType[row.cpeType], all]) {
      acc.documents++;
      acc.b = acc.b.plus(row.taxableBasePen);
      acc.e = acc.e.plus(row.exoneratedPen);
      acc.u = acc.u.plus(row.unaffectedPen);
      acc.x = acc.x.plus(row.exportedPen);
      acc.i = acc.i.plus(row.igvPen);
      acc.t = acc.t.plus(row.totalPen);
    }
  }
  const pendingSunat = rows.filter((r) => r.state === "PENDIENTE_SUNAT").length;
  if (pendingSunat > 0) warnings.push(`${pendingSunat} comprobante(s) aún sin respuesta de SUNAT: se incluyeron, revísalos antes de declarar.`);

  return {
    period,
    rows,
    totalsByType: { "01": presentTotals(byType["01"]), "03": presentTotals(byType["03"]), "07": presentTotals(byType["07"]) },
    totals: presentTotals(all),
    pendingSunat,
    voided: rows.filter((r) => r.state === "ANULADO").length,
    excluded,
    warnings,
  };
}

/**
 * Líneas del RVIE de reemplazo (Anexo 3). El CAR no se escribe (va vacío); una NC sobre un
 * comprobante de un período anterior va a los campos 16 y 18.
 */
export function salesToRvieLines(register: SalesRegister, company: { ruc: string; legalName: string }): SireRvieLineData[] {
  return register.rows.map((row) => ({
    companyRuc: company.ruc,
    companyName: company.legalName,
    period: register.period,
    car: buildSireCar(company.ruc, row.cpeType, row.series, row.correlative),
    issueDate: row.issueDate,
    cpeType: row.cpeType,
    series: row.series,
    correlative: String(row.correlative),
    clientDocType: row.clientDocType,
    clientDocNumber: row.clientDocNumber,
    clientName: row.clientName,
    taxableBase: row.taxableBase,
    igvAmount: row.igv,
    exoneratedAmount: row.exonerated,
    inaffectedAmount: row.unaffected,
    exportBase: row.exported,
    totalAmount: row.total,
    currency: row.currency,
    exchangeRate: row.exchangeRate,
    modifiedIssueDate: row.modified?.issueDate,
    modifiedCpeType: row.modified?.cpeType,
    modifiedSeries: row.modified?.series,
    modifiedCorrelative: row.modified ? String(row.modified.correlative).padStart(8, "0") : undefined,
    statusCode: row.state === "ANULADO" ? "2" : "1",
  }));
}

export const SALES_CSV_COLUMNS: CsvColumn<SalesRegisterRow>[] = [
  { header: "Fecha", value: (r) => r.issueDate },
  { header: "Tipo", value: (r) => r.cpeType },
  { header: "Serie", value: (r) => r.series },
  { header: "Número", value: (r) => r.correlative, numeric: true },
  { header: "Tipo doc. cliente", value: (r) => r.clientDocType },
  { header: "Nro. doc. cliente", value: (r) => r.clientDocNumber },
  { header: "Cliente", value: (r) => r.clientName },
  { header: "Moneda", value: (r) => r.currency },
  { header: "Tipo de cambio", value: (r) => r.exchangeRate, numeric: true },
  { header: "Base gravada", value: (r) => r.taxableBase, numeric: true },
  { header: "Exonerado", value: (r) => r.exonerated, numeric: true },
  { header: "Inafecto", value: (r) => r.unaffected, numeric: true },
  { header: "Exportación", value: (r) => r.exported, numeric: true },
  { header: "IGV", value: (r) => r.igv, numeric: true },
  { header: "Total", value: (r) => r.total, numeric: true },
  { header: "Base gravada S/", value: (r) => r.taxableBasePen, numeric: true },
  { header: "IGV S/", value: (r) => r.igvPen, numeric: true },
  { header: "Total S/", value: (r) => r.totalPen, numeric: true },
  { header: "Doc. modificado", value: (r) => (r.modified ? `${r.modified.cpeType} ${r.modified.series}-${String(r.modified.correlative).padStart(8, "0")}` : "") },
  { header: "Fecha doc. modificado", value: (r) => r.modified?.issueDate },
  { header: "Estado", value: (r) => r.state },
  { header: "Estado SUNAT", value: (r) => r.status },
];
