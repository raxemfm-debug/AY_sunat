export type PrintableCpeType = '01' | '03' | '07';
export type CurrencyCode = 'PEN' | 'USD';

export interface PrintableIssuer {
  ruc: string;
  legalName: string;
  tradeName?: string;
  address?: string;
  phone?: string;
  email?: string;
}

export interface PrintableCustomer {
  documentType: string;
  documentNumber: string;
  name: string;
  address?: string;
  /** País del adquirente (ISO 3166-1 alfa-2), en exportaciones. */
  countryCode?: string;
}

/** Amounts come from the tax/CPE engine. This module never recalculates tax. */
export interface PrintableLine {
  quantity: number;
  unitCode: string;
  description: string;
  unitValue: number;
  unitPrice: number;
  lineExtensionAmount: number;
  igvAmount: number;
  totalAmount: number;
  /** Transferencia gratuita: unitPrice/lineExtensionAmount son referenciales y totalAmount es 0. */
  free?: boolean;
}

export interface PrintableTotals {
  taxable: number;
  exempt: number;
  unaffected: number;
  free: number;
  /** Valor de venta de la exportación (afectación 40). */
  export?: number;
  igv: number;
  total: number;
  currency: CurrencyCode;
  amountInWords?: string;
}

export interface ModifiedDocumentReference {
  documentType: string;
  series: string;
  number: string;
  reasonCode: string;
  reasonDescription: string;
}

export interface BankAccountInfo {
  bank: string;
  currency: CurrencyCode;
  accountType?: 'Corriente' | 'Ahorros' | 'Detracciones';
  accountNumber: string;
  cci?: string;
}

export interface LogoConfig {
  /** File path, Base64 data URI / raw base64 string, or binary Buffer */
  source: Buffer | string;
  /** Max width and height for proportional fitting [maxWidth, maxHeight] */
  fit?: [number, number];
  width?: number;
  height?: number;
}

export interface CompanyBranding {
  logo?: LogoConfig | string | Buffer;
  /** Primary corporate color in hex, e.g. '#17365D' */
  primaryColor?: string;
  /** Accent or secondary color in hex, e.g. '#2563EB' */
  accentColor?: string;
  tradeName?: string;
  slogan?: string;
  commercialAddress?: string;
  phone?: string;
  whatsapp?: string;
  email?: string;
  website?: string;
  socialMedia?: string;
  bankAccounts?: BankAccountInfo[];
  commercialFooter?: string;
}

export type SupportedLogoFormat = 'png' | 'jpeg';

export interface SanitizedBranding {
  logo: Buffer | null;
  logoFit: [number, number];
  primaryColor: string;
  accentColor: string;
  tradeName?: string;
  legalName: string;
  slogan?: string;
  commercialAddress?: string;
  phone?: string;
  whatsapp?: string;
  email?: string;
  website?: string;
  socialMedia?: string;
  bankAccounts: BankAccountInfo[];
  commercialFooter?: string;
}

export interface BrandingValidationResult {
  isValid: boolean;
  warnings: string[];
  sanitized: SanitizedBranding;
}

/** Cuota de una factura al crédito en la representación impresa. */
export interface PrintableInstallment {
  /** 1 → Cuota 001 */
  number: number;
  amount: number;
  dueDate: string; // YYYY-MM-DD
}

/** Factura al crédito (RS 193-2020/SUNAT): monto neto pendiente de pago y cuotas. */
export interface PrintableCreditTerms {
  pendingAmount: number;
  installments: PrintableInstallment[];
}

export interface PrintableCpe {
  type: PrintableCpeType;
  series: string;
  number: string;
  issueDate: string; // YYYY-MM-DD
  issueTime?: string;
  dueDate?: string;
  paymentMethod?: string;
  /** Obligatorio para facturas al crédito: se imprime el monto pendiente y cada cuota. */
  credit?: PrintableCreditTerms;
  issuer: PrintableIssuer;
  customer: PrintableCustomer;
  lines: PrintableLine[];
  totals: PrintableTotals;
  /** DigestValue/hash from the signed XML. Do not generate a placeholder. */
  hashCpe: string;
  /** Optional exact QR string from the verified CPE/signing flow. */
  qrPayload?: string;
  /** Required for a credit note (type 07). */
  modifiedDocument?: ModifiedDocumentReference;
  /** Optional company branding and commercial data */
  branding?: CompanyBranding;
}

export type PrintFormat = 'a4' | 'ticket-80mm';

export interface PrintOptions {
  /** Optional branding override at print time */
  branding?: CompanyBranding;
  /** Marca de agua diagonal en cada página (vista previa: "MUESTRA SIN VALOR TRIBUTARIO"). */
  watermark?: string;
}
