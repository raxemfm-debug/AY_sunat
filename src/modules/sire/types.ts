/**
 * SISTEMA INTEGRADO DE REGISTROS ELECTRÓNICOS (SIRE - SUNAT)
 * Normativa: R.S. N° 112-2021/SUNAT, R.S. N° 040-2022/SUNAT y modificatorias
 */

import type { SireTxtOptions } from "./txt-format.js";

export type SireBookCode = "140400" | "080400"; // 140400: RVIE, 080400: RCE

export interface SireFileNameParams {
  ruc: string; // 11 dígitos
  year: number | string; // 4 dígitos
  month: number | string; // 2 dígitos (01 - 12)
  bookCode: SireBookCode;
  opportunityCode?: string; // "02" para reemplazo/propuesta SIRE (default)
  hasInformation?: boolean; // true: "1" (con datos), false: "0" (sin operaciones)
  currencyIndicator?: "1" | "2"; // 1: PEN (default), 2: USD
  generatorIndicator?: "1" | "2"; // 2: SIRE Web / Cliente (default)
  extension?: "txt" | "zip";
}

export type SireProposalAction = "ACEPTAR" | "COMPLEMENTAR" | "REEMPLAZAR" | "EXCLUIR";

export interface SireCarParsed {
  issuerRuc: string;
  cpeType: string;
  series: string;
  correlative: string;
  rawCar: string;
}

export interface SireRvieLineData {
  companyRuc: string;
  companyName: string;
  period: string; // "YYYYMM"
  car?: string;
  issueDate: string; // "DD/MM/YYYY"
  dueDate?: string;
  cpeType: string; // "01", "03", "07"
  series: string;
  correlative: string;
  correlativeEnd?: string;
  clientDocType: string; // "6", "1", "0", etc.
  clientDocNumber: string;
  clientName: string;
  exportBase?: string;
  taxableBase: string;
  baseDiscount?: string;
  igvAmount: string;
  igvDiscount?: string;
  exoneratedAmount?: string;
  inaffectedAmount?: string;
  iscAmount?: string;
  ivapBase?: string;
  ivapAmount?: string;
  icbperAmount?: string;
  otherTaxes?: string;
  totalAmount: string;
  currency: string;
  exchangeRate?: string;
  modifiedIssueDate?: string;
  modifiedCpeType?: string;
  modifiedSeries?: string;
  modifiedCorrelative?: string;
  /** Campo 33: ID del proyecto de operadores de atribución (sociedades irregulares, consorcios, etc.). */
  projectId?: string;
  /** @deprecated No forma parte del reemplazo de propuesta (Anexo 3). Se ignora. */
  cancellationIndicator?: string;
  /** "2": anulado o de baja → se anota con importes en 0.00. No se escribe como columna. */
  statusCode?: string;
}

export interface SireRceLineData {
  companyRuc: string;
  companyName: string;
  period: string; // "YYYYMM"
  car: string; // 27 caracteres del emisor/proveedor
  issueDate: string; // "DD/MM/YYYY"
  dueDate?: string;
  cpeType: string; // "01", "03", "07", etc.
  series: string;
  duaYear?: string;
  correlative: string;
  correlativeEnd?: string;
  supplierDocType: string; // "6"
  supplierDocNumber: string;
  supplierName: string;
  baseGravadaExclusiva: string; // Adquisiciones gravadas exclusivamente a ventas gravadas
  igvGravadoExclusivo: string;
  baseGravadaComun?: string; // Adquisiciones gravadas a ventas comunes
  igvGravadoComun?: string;
  baseGravadaSinCredito?: string; // Adquisiciones gravadas sin derecho a crédito fiscal
  igvGravadoSinCredito?: string;
  adquisicionesNoGravadas?: string; // Exoneradas o inafectas
  iscAmount?: string;
  icbperAmount?: string;
  otherTaxes?: string;
  totalAmount: string;
  currency: string;
  exchangeRate?: string;
  modifiedIssueDate?: string;
  modifiedCpeType?: string;
  modifiedSeries?: string;
  modifiedCorrelative?: string;
  /** Campo 31: código de la DAM o DSI del comprobante modificado. */
  modifiedDamCode?: string;
  /** Campo 34: ID del proyecto de operadores o partícipes. */
  projectId?: string;
  /** Campo 35: porcentaje de participación (hasta 2 enteros y 2 decimales). */
  participationPercentage?: string;
  /** Campo 36: impuesto a la venta del arroz pilado / IMB (Ley 31053). */
  imbAmount?: string;
  /** @deprecated No forma parte del Anexo 11. Se ignora en el TXT. */
  detractionDepositDate?: string;
  /** @deprecated No forma parte del Anexo 11. Se ignora en el TXT. */
  detractionProofNumber?: string;
  /** @deprecated No forma parte del Anexo 11. Se ignora en el TXT. */
  retentionIndicator?: string;
  /** Campo 33: clasificación de bienes y servicios ("1" a "5"); vacío si no aplica. */
  classificationCode?: string;
  /** @deprecated No forma parte del Anexo 11. Se ignora en el TXT. */
  bancarizadoIndicator?: string;
  /** @deprecated No forma parte del Anexo 11. Se ignora en el TXT. */
  statusCode?: string;
}

export interface SireExportResult {
  bookCode: SireBookCode;
  bookName: string;
  period: string;
  fileName: string;
  txtContent: string;
  zipFileName?: string;
  zipBuffer?: Uint8Array;
  lineCount: number;
  totalTaxableBase: string;
  totalIgv: string;
  totalAmount: string;
  /** Opciones de escritura con que se generó el TXT. */
  txtOptions?: SireTxtOptions;
  /** Datos faltantes que SIRE podría observar (tipo de cambio, comprobante modificado, etc.). */
  warnings?: string[];
}

export interface SireSettlementIntegrationPayload {
  period: string; // "YYYY-MM"
  salesTaxableBase: string;
  salesIgv: string;
  purchasesTaxableBase: string;
  purchasesIgv: string;
  purchasesCount: number;
  salesCount: number;
}

export interface SireCpeInput {
  id?: string;
  companyId?: string;
  companyRuc: string;
  cpeType: string;
  series: string;
  correlative: number | string;
  fullNumber?: string;
  issueDate: string;
  dueDate?: string;
  currency: string;
  exchangeRate?: string;
  clientDocType: string;
  clientDocNumber: string;
  clientName: string;
  taxableBase: string;
  igvAmount: string;
  totalAmount: string;
  status: string;
  createdAt?: string;
  updatedAt?: string;
}
