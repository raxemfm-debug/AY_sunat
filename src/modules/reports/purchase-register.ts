import { Decimal } from "decimal.js";
import type { PurchaseDocumentRecord } from "../purchases/types.js";
import type { SireRceLineData } from "../sire/types.js";
import type { CsvColumn } from "./csv.js";

/** REGISTRO DE COMPRAS DEL PERÍODO (base del RCE). Uso interno y de revisión. */
export interface PurchaseRegisterRow {
  car: string;
  accountingPeriod: string;
  issueDate: string;
  dueDate?: string;
  docType: PurchaseDocumentRecord["docType"];
  series: string;
  correlative: string;
  supplierDocType: string;
  supplierDocNumber: string;
  supplierName: string;
  currency: "PEN" | "USD";
  exchangeRate?: string;
  /** En la moneda del comprobante; negativos en notas de crédito. */
  baseGravadaExclusiva: string;
  igvGravadoExclusivo: string;
  baseGravadaComun: string;
  igvGravadoComun: string;
  baseGravadaSinCredito: string;
  igvGravadoSinCredito: string;
  adquisicionesNoGravadas: string;
  total: string;
  creditoFiscal: string;
  totalPen: string;
  creditoFiscalPen: string;
  canUseFiscalCredit: boolean;
  fiscalCreditRestrictionReason?: string;
  isBancarizado: boolean;
  detractionProofNumber?: string;
  modifiedDocument?: PurchaseDocumentRecord["modifiedDocument"];
  sireStatus: PurchaseDocumentRecord["sireStatus"];
}

export interface PurchaseRegister {
  period: string;
  rows: PurchaseRegisterRow[];
  /** Totales en soles, sin los excluidos de SIRE; las notas de crédito restan. */
  totals: {
    documents: number;
    baseGravada: string;
    igv: string;
    adquisicionesNoGravadas: string;
    total: string;
    creditoFiscal: string;
  };
  excludedFromSire: number;
  withoutFiscalCredit: number;
  warnings: string[];
}

const ZERO = new Decimal(0);
const money = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

export function buildPurchaseRegister(period: string, records: readonly PurchaseDocumentRecord[]): PurchaseRegister {
  const warnings: string[] = [];
  const rows: PurchaseRegisterRow[] = [];
  let base = ZERO, igv = ZERO, noGrav = ZERO, total = ZERO, credit = ZERO, documents = 0, excluded = 0;

  for (const p of records) {
    if (p.accountingPeriod !== period) continue;
    const sign = p.docType === "07" ? new Decimal(-1) : new Decimal(1);
    let rate = new Decimal(1);
    if (p.currency === "USD") {
      if (p.exchangeRate && new Decimal(p.exchangeRate).gt(0)) rate = new Decimal(p.exchangeRate);
      else warnings.push(`${p.fullNumber} (${p.supplier.docNumber}): compra en dólares sin tipo de cambio; se sumó sin convertir.`);
    }
    const v = (value: string | undefined) => new Decimal(value || 0).mul(sign);
    const t = p.totals;
    const row: PurchaseRegisterRow = {
      car: p.car,
      accountingPeriod: p.accountingPeriod,
      issueDate: p.issueDate,
      dueDate: p.dueDate,
      docType: p.docType,
      series: p.series,
      correlative: p.correlative,
      supplierDocType: p.supplier.docType,
      supplierDocNumber: p.supplier.docNumber,
      supplierName: p.supplier.name,
      currency: p.currency,
      exchangeRate: p.currency === "USD" ? p.exchangeRate : undefined,
      baseGravadaExclusiva: money(v(t.baseGravadaExclusiva)),
      igvGravadoExclusivo: money(v(t.igvGravadoExclusivo)),
      baseGravadaComun: money(v(t.baseGravadaComun)),
      igvGravadoComun: money(v(t.igvGravadoComun)),
      baseGravadaSinCredito: money(v(t.baseGravadaSinCredito)),
      igvGravadoSinCredito: money(v(t.igvGravadoSinCredito)),
      adquisicionesNoGravadas: money(v(t.adquisicionesNoGravadas)),
      total: money(v(t.totalAdquisicion)),
      creditoFiscal: money(v(t.totalCreditoFiscal)),
      totalPen: money(v(t.totalAdquisicion).mul(rate)),
      creditoFiscalPen: money(v(t.totalCreditoFiscal).mul(rate)),
      canUseFiscalCredit: p.canUseFiscalCredit,
      fiscalCreditRestrictionReason: p.fiscalCreditRestrictionReason,
      isBancarizado: p.isBancarizado,
      detractionProofNumber: p.detraction?.depositProofNumber,
      modifiedDocument: p.modifiedDocument,
      sireStatus: p.sireStatus,
    };
    rows.push(row);
    if (p.sireStatus === "EXCLUIDO") {
      excluded++;
      continue;
    }
    documents++;
    base = base.plus(v(t.baseGravadaExclusiva).plus(v(t.baseGravadaComun)).plus(v(t.baseGravadaSinCredito)).mul(rate));
    igv = igv.plus(v(t.igvGravadoExclusivo).plus(v(t.igvGravadoComun)).plus(v(t.igvGravadoSinCredito)).mul(rate));
    noGrav = noGrav.plus(v(t.adquisicionesNoGravadas).mul(rate));
    total = total.plus(row.totalPen);
    credit = credit.plus(row.creditoFiscalPen);
  }

  rows.sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.supplierDocNumber.localeCompare(b.supplierDocNumber) || a.series.localeCompare(b.series) || a.correlative.localeCompare(b.correlative));
  const withoutFiscalCredit = rows.filter((r) => !r.canUseFiscalCredit && r.sireStatus !== "EXCLUIDO").length;
  if (withoutFiscalCredit > 0) warnings.push(`${withoutFiscalCredit} compra(s) sin derecho a crédito fiscal: revisa el motivo en cada una.`);

  return {
    period,
    rows,
    totals: { documents, baseGravada: money(base), igv: money(igv), adquisicionesNoGravadas: money(noGrav), total: money(total), creditoFiscal: money(credit) },
    excludedFromSire: excluded,
    withoutFiscalCredit,
    warnings,
  };
}

/** Líneas del RCE de reemplazo (Anexo 11), sin los excluidos. Las notas de crédito salen en negativo. */
export function purchasesToRceLines(register: PurchaseRegister, company: { ruc: string; legalName: string }): SireRceLineData[] {
  return register.rows
    .filter((r) => r.sireStatus !== "EXCLUIDO")
    .map((r) => {
      const sum = (...values: string[]) => money(values.reduce((acc, value) => acc.plus(value), ZERO));
      return {
        companyRuc: company.ruc,
        companyName: company.legalName,
        period: r.accountingPeriod,
        car: r.car,
        issueDate: r.issueDate,
        dueDate: r.dueDate,
        cpeType: r.docType,
        series: r.series,
        correlative: r.correlative,
        supplierDocType: r.supplierDocType,
        supplierDocNumber: r.supplierDocNumber,
        supplierName: r.supplierName,
        // Sin derecho a crédito: todo lo gravado va a la columna "sin crédito".
        baseGravadaExclusiva: r.canUseFiscalCredit ? r.baseGravadaExclusiva : "0.00",
        igvGravadoExclusivo: r.canUseFiscalCredit ? r.igvGravadoExclusivo : "0.00",
        baseGravadaComun: r.canUseFiscalCredit ? r.baseGravadaComun : "0.00",
        igvGravadoComun: r.canUseFiscalCredit ? r.igvGravadoComun : "0.00",
        baseGravadaSinCredito: r.canUseFiscalCredit ? r.baseGravadaSinCredito : sum(r.baseGravadaExclusiva, r.baseGravadaComun, r.baseGravadaSinCredito),
        igvGravadoSinCredito: r.canUseFiscalCredit ? r.igvGravadoSinCredito : sum(r.igvGravadoExclusivo, r.igvGravadoComun, r.igvGravadoSinCredito),
        adquisicionesNoGravadas: r.adquisicionesNoGravadas,
        totalAmount: r.total,
        currency: r.currency,
        exchangeRate: r.exchangeRate,
        modifiedIssueDate: r.modifiedDocument?.issueDate,
        modifiedCpeType: r.modifiedDocument?.docType,
        modifiedSeries: r.modifiedDocument?.series,
        modifiedCorrelative: r.modifiedDocument?.correlative,
        modifiedDamCode: r.modifiedDocument?.damCode,
      };
    });
}

export const PURCHASES_CSV_COLUMNS: CsvColumn<PurchaseRegisterRow>[] = [
  { header: "CAR", value: (r) => r.car },
  { header: "Fecha", value: (r) => r.issueDate },
  { header: "Vencimiento", value: (r) => r.dueDate },
  { header: "Tipo", value: (r) => r.docType },
  { header: "Serie", value: (r) => r.series },
  { header: "Número", value: (r) => r.correlative },
  { header: "Tipo doc. proveedor", value: (r) => r.supplierDocType },
  { header: "Nro. doc. proveedor", value: (r) => r.supplierDocNumber },
  { header: "Proveedor", value: (r) => r.supplierName },
  { header: "Moneda", value: (r) => r.currency },
  { header: "Tipo de cambio", value: (r) => r.exchangeRate, numeric: true },
  { header: "Base gravada exclusiva", value: (r) => r.baseGravadaExclusiva, numeric: true },
  { header: "IGV exclusiva", value: (r) => r.igvGravadoExclusivo, numeric: true },
  { header: "Base gravada común", value: (r) => r.baseGravadaComun, numeric: true },
  { header: "IGV común", value: (r) => r.igvGravadoComun, numeric: true },
  { header: "Base sin crédito", value: (r) => r.baseGravadaSinCredito, numeric: true },
  { header: "IGV sin crédito", value: (r) => r.igvGravadoSinCredito, numeric: true },
  { header: "No gravadas", value: (r) => r.adquisicionesNoGravadas, numeric: true },
  { header: "Total", value: (r) => r.total, numeric: true },
  { header: "Crédito fiscal", value: (r) => r.creditoFiscal, numeric: true },
  { header: "Total S/", value: (r) => r.totalPen, numeric: true },
  { header: "Crédito fiscal S/", value: (r) => r.creditoFiscalPen, numeric: true },
  { header: "Bancarizado", value: (r) => (r.isBancarizado ? "SI" : "NO") },
  { header: "Constancia detracción", value: (r) => r.detractionProofNumber },
  { header: "Estado SIRE", value: (r) => r.sireStatus },
];
