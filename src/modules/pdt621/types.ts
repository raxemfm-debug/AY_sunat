/**
 * PRELIQUIDACIÓN DEL FORMULARIO VIRTUAL 621 (IGV - RENTA MENSUAL)
 *
 * Uso interno y de revisión. No presenta declaraciones ante SUNAT.
 * Casillas cotejadas con la "Ayuda para el registro del Formulario Virtual N° 621"
 * de SUNAT. Es una preliquidación: SUNAT propone los importes desde el RVIE/RCE
 * presentados, y esos son los que valen al declarar.
 */
import { CurrencyCode, TaxRegimeCode } from '../../core/tax-engine/types.js';
import { PurchaseDocumentRecord } from '../purchases/types.js';

/** Estados de un CPE emitido que NO deben computarse en el período. */
export const PDT621_EXCLUDED_SALE_STATUSES = [
  'BORRADOR',
  'CALCULADO',
  'RECHAZADO',
  'DE_BAJA',
  'ANULADO',
] as const;

export interface Pdt621SaleDocument {
  cpeType: '01' | '03' | '07';
  series: string;
  correlative: number | string;
  issueDate: string; // YYYY-MM-DD
  status: string;
  currency: CurrencyCode;
  exchangeRate?: number | string; // Obligatorio si currency === 'USD'
  taxableBase: number | string; // Valor de venta gravado (sin IGV)
  igvAmount: number | string;
  exoneratedAmount?: number | string;
  inaffectedAmount?: number | string;
  exportAmount?: number | string;
  /**
   * Fecha (YYYY-MM-DD) del comprobante que modifica una nota de crédito.
   * Del mismo mes → resta en la casilla 100; de un mes anterior → casilla 102.
   */
  modifiedIssueDate?: string;
}

export interface Pdt621Input {
  companyRuc: string;
  regime: TaxRegimeCode;
  period: string; // YYYY-MM
  sales: Pdt621SaleDocument[];
  purchases: PurchaseDocumentRecord[];
  /** Ingresos netos acumulados del ejercicio ANTES de este período (para el umbral de 300 UIT). */
  accumulatedNetRevenueBeforePeriod: number | string;
  previousIgvCreditBalance?: number | string;
  previousIncomeTaxCreditBalance?: number | string;
  igvPerceptions?: number | string;
  igvRetentions?: number | string;
  /** Coeficiente de pagos a cuenta (casilla 380; RG, o RMT tras superar 300 UIT). */
  incomeTaxCoefficient?: number | string;
  /**
   * true si el coeficiente sale de un PDT 625 (estado financiero al 30/04 para mayo-julio
   * o al 31/07 para agosto-diciembre): se aplica aunque sea menor a 1.5%.
   * Sin PDT 625 (y siempre de enero a abril) se aplica el mayor entre coeficiente y 1.5%.
   */
  coefficientFromPdt625?: boolean;
  /** Proporción de crédito fiscal (prorrata) de los últimos 12 meses, entre 0 y 1. */
  prorrataCoefficient?: number | string;
  customUit?: number | string;
}

export interface Pdt621SalesSection {
  documentsCounted: number;
  documentsExcluded: number;
  /** Casilla 100: ventas gravadas netas de las notas de crédito del mismo mes. */
  ventasGravadas: string;
  igvVentasGravadas: string; // 101
  /** Notas de crédito sobre ventas del mismo mes (ya restadas en 100/101). */
  notasCreditoMismoPeriodo: string;
  igvNotasCreditoMismoPeriodo: string;
  /** Casilla 102: descuentos y devoluciones sobre ventas de meses anteriores. */
  descuentosNotasCredito: string;
  igvDescuentosNotasCredito: string; // 103
  /** 100 − 102 (base de la prorrata y de los ingresos netos). */
  ventasNetasGravadas: string;
  /** 101 − 103. */
  debitoFiscal: string;
  ventasNoGravadas: string; // 105: exoneradas + inafectas, netas
  exportaciones: string; // 106
}

export interface Pdt621PurchasesSection {
  documentsCounted: number;
  documentsExcluded: number;
  baseGravadaExclusiva: string; // 107
  igvGravadaExclusiva: string; // 108
  baseGravadaComun: string; // 110
  igvGravadaComun: string; // 111
  prorrataAplicada: string;
  igvComunConCredito: string;
  baseSinCredito: string;
  igvSinCredito: string;
  adquisicionesNoGravadas: string; // 120
  creditoFiscal: string;
}

export interface Pdt621IgvSection {
  debitoFiscal: string;
  creditoFiscal: string;
  impuestoResultante: string; // 140
  saldoFavorAnterior: string; // 145
  tributoTrasSaldo: string; // 184
  percepcionesAplicadas: string;
  retencionesAplicadas: string;
  igvAPagar: string; // 189
  nuevoSaldoFavorIgv: string;
  percepcionesPorArrastrar: string;
  retencionesPorArrastrar: string;
}

export interface Pdt621IncomeTaxSection {
  method: 'RMT_TASA' | 'RMT_COEFICIENTE' | 'RER_CUOTA' | 'RG_COEFICIENTE' | 'RG_TASA';
  ingresosNetosMes: string; // 301
  ingresosNetosAcumulados: string;
  limite300Uit: string;
  supero300Uit: boolean;
  tasaAplicada: string; // decimal, ej. "0.0100"
  tasaAplicadaLabel: string;
  /** Coeficiente informado (casilla 380), si aplica. */
  coeficiente?: string;
  /** Cómo se eligió la tasa (art. 85 LIR: mayor entre coeficiente y 1.5%, o coeficiente del PDT 625). */
  criterio: string;
  cuotaCalculada: string; // 312 (= 302)
  saldoFavorAnterior: string; // 303
  rentaAPagar: string; // 307
  nuevoSaldoFavorRenta: string;
}

export interface Pdt621Result {
  isPreliminary: true;
  companyRuc: string;
  period: string;
  regime: TaxRegimeCode;
  regimeName: string;
  uit: string;
  ventas: Pdt621SalesSection;
  compras: Pdt621PurchasesSection;
  igv: Pdt621IgvSection;
  renta: Pdt621IncomeTaxSection;
  totalAPagar: string;
  /** Casilla del FV 621 → importe. Los saldos a favor (140, 184, 304) salen en negativo. */
  casillas: Record<string, string>;
  warnings: string[];
}
