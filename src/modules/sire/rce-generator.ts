import { Decimal } from "decimal.js";
import JSZip from "jszip";
import { SireRceLineData, SireExportResult } from "./types.js";
import { buildSireFileName, type SireExportOptions } from "./rvie-generator.js";
import { assertNoDuplicates } from "./duplicate-detector.js";
import {
  joinSireFields,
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

/** Campos que informa el contribuyente en el reemplazo de propuesta RCE (Anexo 11). */
export const RCE_DATA_FIELD_COUNT = 37;

export function rceLineWarnings(data: SireRceLineData): string[] {
  const ref = `${data.supplierDocNumber} ${data.cpeType}-${data.series}-${data.correlative}`;
  const warnings: string[] = [];
  if (data.cpeType === "07" || data.cpeType === "08") {
    if (!data.modifiedIssueDate || !data.modifiedCpeType || !data.modifiedSeries || !data.modifiedCorrelative) {
      warnings.push(`${ref}: nota sin datos completos del comprobante que modifica (campos 28 a 32).`);
    }
  }
  if (data.currency !== "PEN" && !data.exchangeRate) {
    warnings.push(`${ref}: comprobante en ${data.currency} sin tipo de cambio (campo 27).`);
  }
  return warnings;
}

/**
 * Línea del reemplazo de propuesta RCE: 37 campos de datos y, si rceFieldCount es 41,
 * los campos 38 a 41 vacíos (los completa SUNAT).
 * - CAR (campo 4) y CAR original (campo 37) van vacíos.
 * - Las notas de crédito van en negativo.
 * - Del campo 42 en adelante son de uso libre: no se escriben.
 */
export function serializeRceLine(data: SireRceLineData, options: Partial<SireTxtOptions> = {}): string {
  const opts = resolveSireTxtOptions(options);
  const isNote = data.cpeType === "07";
  const hasReference = data.cpeType === "07" || data.cpeType === "08";
  const amount = (value: string | undefined) => sireAmount(value, isNote);

  const fields = [
    data.companyRuc, // 1. RUC del adquirente
    sireText(data.companyName), // 2. Apellidos y nombres / razón social del adquirente
    sirePeriod(data.period), // 3. Período AAAAMM
    "", // 4. CAR SUNAT (vacío en el reemplazo)
    sireDate(data.issueDate), // 5. Fecha de emisión
    sireDate(data.dueDate), // 6. Fecha de vencimiento o pago
    data.cpeType, // 7. Tipo de comprobante
    sireText(data.series), // 8. Serie
    data.duaYear ?? "", // 9. Año de la DAM o DSI
    String(data.correlative).padStart(8, "0"), // 10. Número (o inicial del rango)
    data.correlativeEnd ?? "", // 11. Número final del rango
    data.supplierDocType, // 12. Tipo de documento del proveedor
    sireText(data.supplierDocNumber), // 13. Número de documento del proveedor
    sireText(data.supplierName), // 14. Apellidos y nombres / razón social del proveedor
    amount(data.baseGravadaExclusiva), // 15. BI destinada a operaciones gravadas (DG)
    amount(data.igvGravadoExclusivo), // 16. IGV / IPM DG
    amount(data.baseGravadaComun), // 17. BI destinada a gravadas y no gravadas (DGNG)
    amount(data.igvGravadoComun), // 18. IGV / IPM DGNG
    amount(data.baseGravadaSinCredito), // 19. BI destinada a no gravadas (DNG)
    amount(data.igvGravadoSinCredito), // 20. IGV / IPM DNG
    amount(data.adquisicionesNoGravadas), // 21. Valor de adquisiciones no gravadas
    amount(data.iscAmount), // 22. ISC
    amount(data.icbperAmount), // 23. ICBPER
    amount(data.otherTaxes), // 24. Otros tributos y cargos
    amount(data.totalAmount), // 25. Total
    data.currency, // 26. Moneda
    data.currency !== "PEN" ? sireExchangeRate(data.exchangeRate) : "", // 27. Tipo de cambio (3 decimales)
    hasReference ? sireDate(data.modifiedIssueDate) : "", // 28. Fecha del comprobante modificado
    hasReference ? data.modifiedCpeType ?? "" : "", // 29. Tipo del comprobante modificado
    hasReference ? sireText(data.modifiedSeries) : "", // 30. Serie del comprobante modificado
    hasReference ? data.modifiedDamCode ?? "" : "", // 31. Código de la DAM o DSI
    hasReference ? sireText(data.modifiedCorrelative) : "", // 32. Número del comprobante modificado
    data.classificationCode ?? "", // 33. Clasificación de bienes y servicios
    sireText(data.projectId), // 34. ID proyecto operadores / partícipes
    data.participationPercentage ?? "", // 35. Porcentaje de participación
    data.imbAmount ? sireAmount(data.imbAmount) : "", // 36. IMB (Ley 31053)
    "", // 37. CAR original (vacío en el reemplazo)
  ];
  if (opts.rceFieldCount === 41) fields.push("", "", "", ""); // 38-41: los completa SUNAT

  return joinSireFields(fields, opts);
}

export async function generateRceExport(
  companyRuc: string,
  period: string, // "YYYY-MM"
  lines: SireRceLineData[],
  options: SireExportOptions = {}
): Promise<SireExportResult> {
  const txtOptions = resolveSireTxtOptions(options);
  // Validación estricta de duplicados en RCE por proveedor, serie, número y período contable
  const rceCheckItems = lines.map((l) => ({
    entityDocNumber: l.supplierDocNumber,
    cpeType: l.cpeType,
    series: l.series,
    correlative: l.correlative,
    period: l.period,
  }));
  assertNoDuplicates(rceCheckItems, "RCE");

  const [year, month] = period.split("-");
  const hasInfo = lines.length > 0;

  const txtLines = lines.map((line) => serializeRceLine(line, txtOptions));
  const txtContent = txtLines.join("\r\n") + (txtLines.length > 0 ? "\r\n" : "");
  const warnings = lines.flatMap(rceLineWarnings);

  const fileName = buildSireFileName({ ruc: companyRuc, year, month, bookCode: "080400", hasInformation: hasInfo, extension: "txt" });

  let zipFileName: string | undefined;
  let zipBuffer: Uint8Array | undefined;

  if (options.zip !== false) {
    zipFileName = buildSireFileName({ ruc: companyRuc, year, month, bookCode: "080400", hasInformation: hasInfo, extension: "zip" });
    const zip = new JSZip();
    zip.file(fileName, txtContent);
    zipBuffer = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  }

  let totalBase = ZERO;
  let totalIgv = ZERO;
  let totalMonto = ZERO;

  for (const l of lines) {
    const sign = l.cpeType === "07" ? -1 : 1;
    const abs = (v: string | undefined) => new Decimal(v || 0).abs().mul(sign);
    totalBase = totalBase.plus(abs(l.baseGravadaExclusiva)).plus(abs(l.baseGravadaComun));
    totalIgv = totalIgv.plus(abs(l.igvGravadoExclusivo)).plus(abs(l.igvGravadoComun));
    totalMonto = totalMonto.plus(abs(l.totalAmount));
  }

  return {
    bookCode: "080400",
    bookName: "Registro de Compras Electrónico (RCE)",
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
