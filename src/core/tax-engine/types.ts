/**
 * TIPOS Y DEFINICIONES NORMATIVAS - SUNAT PERÚ
 * Sistema de Emisión Electrónica (SEE) UBL 2.1 y Regímenes Tributarios
 */

// Catálogo 01: Tipo de Documento CPE
export type CpeTypeCode = '01' | '03' | '07'; // 01: Factura, 03: Boleta de Venta, 07: Nota de Crédito

// Catálogo 06: Tipo de Documento de Identidad
export type IdentityDocTypeCode = 
  | '1' // DNI (8 dígitos)
  | '4' // Carnet de Extranjería (hasta 12 dígitos)
  | '6' // RUC (11 dígitos)
  | '7' // Pasaporte (hasta 12 dígitos)
  | '0'; // Documento no domiciliado / Sin documento

// Catálogo 07: Tipo de Afectación al IGV
export type IgvAffectationCode =
  | '10' // Gravado - Operación Onerosa
  | '11' | '12' | '13' | '14' | '15' | '16' | '17'
  | '20' | '21'
  | '30' | '31' | '32' | '33' | '34' | '35' | '36'
  | '40'; // Exportación

/**
 * Catálogo 51: tipos de operación de exportación.
 * 0200 bienes; 0201-0208 servicios (0201 en el país, 0202 hospedaje a no domiciliados, 0203 transporte de navieras,
 * 0204 naves y aeronaves de bandera extranjera, 0205 paquete turístico, 0206 complementarios al transporte de carga,
 * 0207 energía eléctrica a la ZED, 0208 parcialmente en el extranjero).
 */
export type ExportOperationType = '0200' | '0201' | '0202' | '0203' | '0204' | '0205' | '0206' | '0207' | '0208';
export const EXPORT_OPERATION_TYPES: readonly ExportOperationType[] = ['0200', '0201', '0202', '0203', '0204', '0205', '0206', '0207', '0208'];

// Catálogo 09: Tipos de Nota de Crédito Electrónica
export type CreditNoteTypeCode =
  | '01' | '02' | '03' | '04' | '05' | '06' | '07'
  | '08' | '09' | '10' | '11' | '12' | '13';

// Regímenes tributarios SUNAT para personas y empresas
export type TaxRegimeCode =
  | 'RMT'  // Régimen MYPE Tributario (D.L. 1269)
  | 'RER'  // Régimen Especial de Renta (TUO LIR arts. 117-124)
  | 'RG'   // Régimen General (TUO LIR)
  | 'NRUS'; // Nuevo Régimen Único Simplificado (D.L. 937)

export interface TaxRegimeMetadata {
  code: TaxRegimeCode;
  name: string;
  description: string;
  legalBase: string;
  allowedCpeTypes: CpeTypeCode[];
  requiresAnnualDeclaration: boolean;
  incomeTaxType:
    | 'PAGO_A_CUENTA_ESCALONADO'
    | 'CUOTA_CANCELATORIA_FIJA'
    | 'PAGO_A_CUENTA_COEFICIENTE'
    | 'CUOTA_FIJA_MENSUAL';
  maxAnnualRevenueUit?: number;
  maxAnnualRevenuePen?: number;
}

export type CurrencyCode = 'PEN' | 'USD';

export interface CompanyProfile {
  ruc: string;
  legalName: string;
  tradeName?: string;
  taxRegime: TaxRegimeCode;
  address: {
    ubigeo: string;
    department: string;
    province: string;
    district: string;
    urbanization?: string;
    addressLine: string;
    /**
     * Código del establecimiento anexo registrado en SUNAT (4 dígitos).
     * "0000" es el domicilio fiscal; si no se indica, se usa "0000".
     */
    establishmentCode?: string;
  };
  solCredentials?: {
    usuarioSol: string;
    claveSol: string;
  };
}

export interface ClientProfile {
  docType: IdentityDocTypeCode;
  docNumber: string;
  name: string;
  address?: string;
  email?: string;
  /** País del adquirente (ISO 3166-1 alfa-2), p. ej. en una exportación a un no domiciliado. */
  countryCode?: string;
}

export interface ItemCalculationInput {
  id?: string;
  code?: string;
  description: string;
  quantity: number | string;
  unitCode?: string;
  unitPrice: number | string;
  priceIncludesIgv: boolean;
  affectationType: IgvAffectationCode;
  discountPercentage?: number | string;
  discountAmount?: number | string;
}

export interface CalculatedItem {
  id?: string;
  code?: string;
  description: string;
  quantity: string;
  unitCode: string;
  unitValue: string;
  unitPrice: string;
  baseAmount: string;
  discountAmount: string;
  igvAmount: string;
  totalAmount: string;
  affectationType: IgvAffectationCode;
  isGratuitous: boolean;
  /** Solo en operaciones gratuitas: valor referencial de la línea, sin IGV. */
  valueReferenceGratuitous?: string;
  /** Solo en operaciones gratuitas: IGV del valor referencial (retiros gravados 11-16; 0.00 en 21 y 31-36). No se cobra. */
  referentialIgvAmount?: string;
}

export interface CpeTotals {
  operacionesGravadas: string;
  operacionesExoneradas: string;
  operacionesInafectas: string;
  /** Valor referencial (sin IGV) de las transferencias gratuitas. No suma al total. */
  operacionesGratuitas: string;
  /** IGV de los retiros gravados gratuitos (11-16); no se cobra al cliente. */
  igvGratuitas?: string;
  /** Valor de venta de las exportaciones (afectación 40, tributo 9995 EXP). Sin IGV. */
  operacionesExportacion?: string;
  totalDescuentos: string;
  descuentoGlobal: string;
  montoIgv: string;
  subTotal: string;
  totalPagar: string;
  totalEnLetras: string;
}

export interface CreditNoteSpecificData {
  discrepancyCode: CreditNoteTypeCode;
  discrepancyReason: string;
  modifiedDocType: '01' | '03';
  modifiedDocSeries: string;
  modifiedDocCorrelative: number;
}

/** Cuota de una venta al crédito (obligatoria en facturas al crédito, error SUNAT 3249). */
export interface CreditInstallment {
  /** Importe de la cuota, en la moneda del comprobante. */
  amount: number | string;
  /** Fecha de vencimiento YYYY-MM-DD, posterior a la emisión. */
  dueDate: string;
}

export interface CpeDocumentInput {
  company: CompanyProfile;
  client: ClientProfile;
  cpeType: CpeTypeCode;
  series: string;
  correlative: number;
  issueDate: string;
  issueTime?: string;
  currency: CurrencyCode;
  exchangeRate?: number | string;
  paymentMethod: 'CONTADO' | 'CREDITO';
  /** Cuotas de la venta al crédito. Solo facturas (01) con paymentMethod CREDITO. */
  installments?: CreditInstallment[];
  globalDiscountAmount?: number | string;
  items: ItemCalculationInput[];
  creditNoteInfo?: CreditNoteSpecificData;
  /**
   * Tipo de operación de una factura de exportación (todas sus líneas con afectación 40).
   * Si se omite y las líneas son 40, se usa 0200 (exportación de bienes). No aplica a notas de crédito.
   */
  operationType?: ExportOperationType;
  /**
   * País (ISO 3166-1 alfa-2, distinto de PE) donde se usa o aprovecha el servicio exportado.
   * Obligatorio en 0201 y 0208 (SUNAT 3098/3099).
   */
  serviceUseCountry?: string;
}

export interface CpeDocumentCalculationResult {
  header: {
    cpeType: CpeTypeCode;
    series: string;
    correlative: number;
    fullNumber: string;
    issueDate: string;
    currency: CurrencyCode;
    exchangeRate?: string;
  };
  client: ClientProfile;
  items: CalculatedItem[];
  totals: CpeTotals;
  sunatXmlReadyPayload: Record<string, unknown>;
}

export interface TaxYearConfig {
  year: number;
  uitValue: number | string;
  igvRate: number | string;
  rmtMonthlyRateLow: number | string;
  rmtMonthlyRateHigh: number | string;
  rmtThresholdUit: number;
  rmtMaxRevenueUit: number;
  rerMonthlyRate: number | string;
  rerMaxRevenuePen: number;
}

export interface MonthlyTaxSettlementInput {
  period: string;
  regime: TaxRegimeCode;
  accumulatedNetRevenueBeforePeriod: number | string;
  salesTaxableBase: number | string;
  salesIgv: number | string;
  purchasesTaxableBase: number | string;
  purchasesIgv: number | string;
  previousFiscalCreditBalance?: number | string;
  previousIncomeTaxCreditBalance?: number | string;
  coefficientRg?: number | string;
}

export interface MonthlyTaxSettlementResult {
  period: string;
  regime: TaxRegimeCode;
  regimeName: string;
  regimenName: string;
  uitApplicable: string;
  ventasGravadas: string;
  debitoFiscalIgv: string;
  comprasGravadas: string;
  creditoFiscalIgv: string;
  subtotalIgvPeriodo: string;
  saldoFavorIgvAnterior: string;
  igvDeterminado: string;
  igvPagar: string;
  nuevoSaldoFavorIgvMesSiguiente: string;
  ingresosNetosMes: string;
  ingresosNetosAcumulados: string;
  tasaRentaAplicada: string;
  cuotaRentaCalculada: string;
  saldoFavorRentaAnterior: string;
  rentaPagar: string;
  nuevoSaldoFavorRentaMesSiguiente: string;
  totalTributosAPagar: string;
  limite300UitMonto?: string;
  supero300Uit?: boolean;
  warnings?: string[];
}
