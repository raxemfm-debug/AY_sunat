/**
 * Resumen diario (RC) y comunicación de baja (RA) ante SUNAT.
 * Ambos se envían con sendSummary (respuesta: ticket) y se consultan con getStatus.
 */
export type SunatBatchKind = 'RC' | 'RA';

/** Estado del lote en el sistema. */
export type SunatBatchStatus =
  | 'GENERADO' // firmado y guardado, aún no enviado
  | 'EN_PROCESO' // SUNAT entregó ticket; falta consultar el resultado
  | 'ACEPTADO'
  | 'RECHAZADO'
  | 'ERROR_ENVIO'; // no llegó a SUNAT o SUNAT respondió con error: se puede reenviar

/** Catálogo 19: estado del ítem en el resumen diario. */
export type SummaryConditionCode = '1' | '2' | '3'; // 1 adicionar, 2 modificar, 3 anular

export interface BatchIssuer {
  ruc: string;
  legalName: string;
}

export interface SummaryLineInput {
  /** 03 boleta, 07 nota de crédito (de boleta) */
  documentType: '03' | '07';
  /** Serie-correlativo, ej. B001-00000001 */
  fullNumber: string;
  customerDocType: string;
  customerDocNumber: string;
  condition: SummaryConditionCode;
  currency: 'PEN' | 'USD';
  totalAmount: string;
  gravadas: string;
  exoneradas: string;
  inafectas: string;
  /** Valor referencial total de las transferencias gratuitas (formato anterior, código 05). */
  gratuitas: string;
  /**
   * Desglose de las gratuitas que exige SUNAT desde el 01/01/2027 (Catálogo 11: 06 gravadas,
   * 07 exoneradas, 08 inafectas). Si se omite, todo `gratuitas` se considera inafecto.
   */
  gratuitasGravadas?: string;
  gratuitasExoneradas?: string;
  gratuitasInafectas?: string;
  /** IGV referencial de las gratuitas gravadas (tributo 9996, desde 2027). Por defecto 0.00. */
  igvGratuitas?: string;
  /** Nombre del adquiriente (campo 10.3, desde 2027). Se omite si tiene menos de 3 caracteres. */
  customerName?: string;
  igv: string;
  /** Tasa del IGV en porcentaje (SUNAT la exige: error 2992 si falta). Por defecto "18.00". */
  igvPercent?: string;
  /** Solo notas de crédito: documento que modifica. */
  reference?: { documentType: '03'; fullNumber: string };
}

/**
 * Formato de las gratuitas en el resumen diario:
 * - LEGACY_05: un solo importe con el código 05 (vigente hasta el 31/12/2026).
 * - SPLIT_2027: códigos 06/07/08 + total de IGV gratuitas 9996 + nombre del adquiriente.
 */
export type SummaryFreeFormat = 'LEGACY_05' | 'SPLIT_2027';
/** Fecha desde la que SUNAT desactiva el código 05 (Control de Cambios del 24/04/2026, aplazado al 01/01/2027). */
export const SUMMARY_SPLIT_FREE_FROM = '2027-01-01';

export interface SummaryDocumentInput {
  /** Por defecto se elige según la fecha de generación del resumen (issueDate). */
  freeFormat?: SummaryFreeFormat;
  issuer: BatchIssuer;
  /** RC-YYYYMMDD-N */
  id: string;
  /** Fecha de emisión de los comprobantes informados. */
  referenceDate: string;
  /** Fecha de generación del resumen. */
  issueDate: string;
  lines: SummaryLineInput[];
}

export interface VoidedLineInput {
  documentType: '01' | '07';
  series: string;
  correlative: number;
  reason: string;
}

export interface VoidedDocumentInput {
  issuer: BatchIssuer;
  /** RA-YYYYMMDD-N */
  id: string;
  /** Fecha de emisión de los comprobantes dados de baja. */
  referenceDate: string;
  issueDate: string;
  lines: VoidedLineInput[];
}

export const MAX_BATCH_LINES = 500;
