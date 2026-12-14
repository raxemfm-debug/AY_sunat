import type { CertificateData } from '../signing/types.js';
import type { TaxRegimeCode } from '../../core/tax-engine/types.js';

/** Resultado de un caso tal como lo informa SUNAT beta. */
export type HomologationOutcome = 'ACEPTADO' | 'OBSERVADO' | 'RECHAZADO' | 'ERROR';

export type HomologationCaseId =
  | 'FACTURA_CONTADO'
  | 'FACTURA_CREDITO'
  | 'FACTURA_USD'
  | 'FACTURA_EXONERADA_INAFECTA'
  | 'FACTURA_GRATUITA'
  | 'FACTURA_EXPORTACION'
  | 'FACTURA_EXPORTACION_SERVICIO'
  | 'BOLETA_DNI'
  | 'BOLETA_CLIENTES_VARIOS'
  | 'BOLETA_GRATUITA'
  | 'NC_FACTURA'
  | 'NC_BOLETA'
  | 'NC_FACTURA_GRATUITA'
  | 'NC_GRATUITA_PARCIAL'
  | 'NC_BOLETA_GRATUITA'
  | 'NC_EXPORTACION'
  | 'RESUMEN_DIARIO'
  | 'RESUMEN_EXONERADA_VARIOS'
  | 'RESUMEN_GRATUITA'
  | 'BAJA_FACTURA';

export interface HomologationFile {
  name: string;
  content: Buffer;
}

export interface HomologationCaseResult {
  caseId: HomologationCaseId;
  title: string;
  /** Serie-correlativo o identificador del lote (RC-/RA-). */
  document?: string;
  outcome: HomologationOutcome;
  /** Código SUNAT: 0 aceptado, 2000-3999 rechazo, 4000+ observación, u otro de error. */
  code?: string;
  message: string;
  notes: string[];
  ticket?: string;
  durationMs: number;
  /** XML firmado, ZIP enviado y CDR, para revisarlos o adjuntarlos a una consulta a SUNAT. */
  files: HomologationFile[];
}

export interface HomologationReport {
  environment: 'beta';
  endpoint: string;
  ruc: string;
  startedAt: string;
  finishedAt: string;
  results: HomologationCaseResult[];
  summary: Record<HomologationOutcome, number> & { total: number };
  /** true solo si ningún caso quedó rechazado o con error. */
  passed: boolean;
}

export interface HomologationOptions {
  /** RUC del emisor: SUNAT beta autentica con [RUC]MODDATOS. */
  ruc: string;
  legalName?: string;
  taxRegime?: TaxRegimeCode;
  /** Certificado para firmar. Beta no exige uno registrado: sin él se genera uno autofirmado. */
  certificate?: CertificateData;
  /** Casos a ejecutar (por defecto, todos en orden). */
  cases?: HomologationCaseId[];
  /** Para pruebas: SUNAT simulada. */
  fetchFn?: typeof fetch;
  /** Espera entre consultas de ticket (RC/RA). */
  pollIntervalMs?: number;
  /** Consultas máximas por ticket antes de dejarlo como error. */
  maxPolls?: number;
  onProgress?: (result: HomologationCaseResult) => void;
  now?: () => Date;
}
