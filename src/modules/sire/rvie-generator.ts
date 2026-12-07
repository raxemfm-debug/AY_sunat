import { Decimal } from "decimal.js";
import JSZip from "jszip";
import { SireFileNameParams, SireRvieLineData, SireExportResult } from "./types.js";
import { assertNoDuplicates } from "./duplicate-detector.js";
import {
  joinSireFields,
  periodOfDate,
  resolveSireTxtOptions,
  sireAmount,
  sireDate,
  sireExchangeRate,
  sirePeriod,
  sireText,
  type SireTxtOptions,
} from "./txt-format.js";

Decimal.set({ precision: 24, rounding: Decimal.ROUND_HALF_UP });
const ZERO = new Decimal(0);

/** Cantidad de campos del reemplazo de propuesta RVIE (Anexo 3). Del 34 al 40 los completa SUNAT. */
export const RVIE_FIELD_COUNT = 33;

/**
 * Nombre del archivo (Tablas del Anexo 1):
 * LE + RUC + AAAA + MM + 00 + libro (140400/080400) + oportunidad (02) + indicador de operaciones
 * + indicador de contenido + moneda + generador.
 * Sin comprobantes, los indicadores de operaciones y de contenido van en 0.
 */
export function buildSireFileName(params: SireFileNameParams): string {
  const cleanRuc = params.ruc.padStart(11, "0").slice(-11);
  const cleanYear = String(params.year).padStart(4, "0").slice(-4);
  const cleanMonth = String(params.month).padStart(2, "0").slice(-2);
  const opportunity = params.opportunityCode ?? "02";
  const hasInfo = params.hasInformation !== false ? "1" : "0";
  const hasContent = hasInfo;
  const currency = params.currencyIndicator ?? "1";
  const generator = params.generatorIndicator ?? "2";
  const ext = params.extension ?? "txt";

  return `LE${cleanRuc}${cleanYear}${cleanMonth}00${params.bookCode}${opportunity}${hasInfo}${hasContent}${currency}${generator}.${ext}`;
}

/** @deprecated usar sireDate de txt-format. */
export function formatDateForSire(isoDate: string): string {
  return sireDate(isoDate);
}

/**
 * Dónde van los importes de una nota de crédito:
 * - comprobante modificado del mismo período → en negativo en los campos 15 y 17;
 * - de un período anterior → en negativo en los campos 16 y 18 (descuentos).
 * Devuelve undefined si no se conoce la fecha del comprobante modificado.
 */
export function rvieCreditNoteTargetsPriorPeriod(data: SireRvieLineData): boolean | undefined {
  if (data.cpeType !== "07") return false;
  const modifiedPeriod = periodOfDate(data.modifiedIssueDate);
  if (!modifiedPeriod) return undefined;
  return modifiedPeriod < sirePeriod(data.period);
}

export function rvieLineWarnings(data: SireRvieLineData): string[] {
  const ref = `${data.cpeType}-${data.series}-${data.correlative}`;
  const warnings: string[] = [];
  if (data.cpeType === "07") {
    if (!data.modifiedCpeType || !data.modifiedSeries || !data.modifiedCorrelative) {
      warnings.push(`${ref}: nota de crédito sin datos del comprobante que modifica (campos 29 a 32).`);
    }
    if (data.statusCode !== "2" && rvieCreditNoteTargetsPriorPeriod(data) === undefined) {
      warnings.push(`${ref}: no se conoce la fecha del comprobante modificado; se anotó como del mismo período (campos 15 y 17).`);
    }
  }
  if (data.currency !== "PEN" && !data.exchangeRate) {
    warnings.push(`${ref}: comprobante en ${data.currency} sin tipo de cambio (campo 28).`);
  }
  return warnings;
}

/**
 * Línea del reemplazo de propuesta RVIE: 33 campos.
 * - El CAR (campo 4) va vacío: lo asigna SUNAT.
 * - Notas de crédito en negativo; anulados con importes en 0.00 (no hay columna de estado).
 */
export function serializeRvieLine(data: SireRvieLineData, options: Partial<SireTxtOptions> = {}): string {
  const opts = resolveSireTxtOptions(options);
  const isNote = data.cpeType === "07";
  const voided = data.statusCode === "2";
  const amount = (value: string | undefined) => (voided ? "0.00" : sireAmount(value, isNote));
  const prior = rvieCreditNoteTargetsPriorPeriod(data) === true;

  // Base e IGV de una NC de un período anterior van a "descuento" (16 y 18).
  const base = prior ? "0.00" : amount(data.taxableBase);
  const igv = prior ? "0.00" : amount(data.igvAmount);
  const baseDiscount = prior ? amount(data.taxableBase) : amount(data.baseDiscount);
  const igvDiscount = prior ? amount(data.igvAmount) : amount(data.igvDiscount);

  const fields = [
    data.companyRuc, // 1. RUC
    sireText(data.companyName), // 2. Apellidos y nombres / razón social
    sirePeriod(data.period), // 3. Período AAAAMM
    "", // 4. CAR SUNAT (vacío en el reemplazo)
    sireDate(data.issueDate), // 5. Fecha de emisión
    sireDate(data.dueDate), // 6. Fecha de vencimiento o pago
    data.cpeType, // 7. Tipo de comprobante
    sireText(data.series), // 8. Serie
    String(data.correlative).padStart(8, "0"), // 9. Número (o inicial del rango)
    data.correlativeEnd ?? "", // 10. Número final del rango
    data.clientDocType, // 11. Tipo de documento de identidad
    sireText(data.clientDocNumber), // 12. Número de documento
    sireText(data.clientName), // 13. Apellidos y nombres / razón social del cliente
    amount(data.exportBase), // 14. Valor facturado de exportación
    base, // 15. Base imponible gravada
    baseDiscount, // 16. Descuento de la base imponible
    igv, // 17. IGV / IPM
    igvDiscount, // 18. Descuento del IGV / IPM
    amount(data.exoneratedAmount), // 19. Exonerado
    amount(data.inaffectedAmount), // 20. Inafecto
    amount(data.iscAmount), // 21. ISC
    amount(data.ivapBase), // 22. Base IVAP
    amount(data.ivapAmount), // 23. IVAP
    amount(data.icbperAmount), // 24. ICBPER
    amount(data.otherTaxes), // 25. Otros tributos
    amount(data.totalAmount), // 26. Total
    data.currency, // 27. Moneda
    data.currency !== "PEN" ? sireExchangeRate(data.exchangeRate) : "", // 28. Tipo de cambio (3 decimales)
    isNote ? sireDate(data.modifiedIssueDate) : "", // 29. Fecha del comprobante modificado
    isNote ? data.modifiedCpeType ?? "" : "", // 30. Tipo del comprobante modificado
    isNote ? sireText(data.modifiedSeries) : "", // 31. Serie del comprobante modificado
    isNote ? sireText(data.modifiedCorrelative) : "", // 32. Número del comprobante modificado
    sireText(data.projectId), // 33. ID proyecto operadores de atribución
  ];

  return joinSireFields(fields, opts);
}

export interface SireExportOptions extends Partial<SireTxtOptions> {
  zip?: boolean;
}

export async function generateRvieExport(
  companyRuc: string,
  period: string, // "YYYY-MM"
  lines: SireRvieLineData[],
  options: SireExportOptions = {}
): Promise<SireExportResult> {
  const txtOptions = resolveSireTxtOptions(options);
  // Validación estricta de duplicados en RVIE por emisor, serie, número y período
  const rvieCheckItems = lines.map((l) => ({
    entityDocNumber: l.companyRuc,
    cpeType: l.cpeType,
    series: l.series,
    correlative: l.correlative,
    period: l.period,
  }));
  assertNoDuplicates(rvieCheckItems, "RVIE");

  const [year, month] = period.split("-");
  const hasInfo = lines.length > 0;

  const txtLines = lines.map((line) => serializeRvieLine(line, txtOptions));
  const txtContent = txtLines.join("\r\n") + (txtLines.length > 0 ? "\r\n" : "");
  const warnings = lines.flatMap(rvieLineWarnings);

  const fileName = buildSireFileName({ ruc: companyRuc, year, month, bookCode: "140400", hasInformation: hasInfo, extension: "txt" });

  let zipFileName: string | undefined;
  let zipBuffer: Uint8Array | undefined;

  if (options.zip !== false) {
    zipFileName = buildSireFileName({ ruc: companyRuc, year, month, bookCode: "140400", hasInformation: hasInfo, extension: "zip" });
    const zip = new JSZip();
    zip.file(fileName, txtContent);
    zipBuffer = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  }

  let totalBase = ZERO;
  let totalIgv = ZERO;
  let totalMonto = ZERO;

  for (const l of lines) {
    if (l.statusCode === "2") continue;
    const sign = l.cpeType === "07" ? -1 : 1;
    totalBase = totalBase.plus(new Decimal(l.taxableBase || 0).abs().mul(sign));
    totalIgv = totalIgv.plus(new Decimal(l.igvAmount || 0).abs().mul(sign));
    totalMonto = totalMonto.plus(new Decimal(l.totalAmount || 0).abs().mul(sign));
  }

  return {
    bookCode: "140400",
    bookName: "Registro de Ventas e Ingresos Electrónico (RVIE)",
    period,
    fileName,
    txtContent,
    zipFileName,
    zipBuffer,
    lineCount: lines.length,
    totalTaxableBase: totalBase.toFixed(2),
    totalIgv: totalIgv.toFixed(2),
    totalAmount: totalMonto.toFixed(2),
    txtOptions,
    warnings,
  };
}
