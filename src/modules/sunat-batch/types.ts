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
  gratuitas: string;
  igv: string;
  /** Tasa del IGV en porcentaje (SUNAT la exige: error 2992 si falta). Por defecto "18.00". */
  igvPercent?: string;
  /** Solo notas de crédito: documento que modifica. */
  reference?: { documentType: '03'; fullNumber: string };
}

export interface SummaryDocumentInput {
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
