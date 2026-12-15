/**
 * Datos comerciales de la representación impresa (PDF A4 y ticket) y su validación estricta.
 * La API rechaza lo inválido con un error por campo; el renderizador, además, sanea por su cuenta.
 */
import type { BankAccountInfo } from "../printing/types.js";
import { inspectLogoImage, type LogoMimeType } from "./logo-image.js";

export interface BrandingBankAccount {
  bank: string;
  currency: "PEN" | "USD";
  accountType?: "Corriente" | "Ahorros" | "Detracciones";
  accountNumber: string;
  cci?: string;
}

/** Lo que se guarda por empresa (sin el logo, que va aparte). Los textos vacíos no se guardan. */
export interface BrandingSettings {
  primaryColor?: string;
  accentColor?: string;
  slogan?: string;
  commercialAddress?: string;
  phone?: string;
  whatsapp?: string;
  email?: string;
  website?: string;
  socialMedia?: string;
  commercialFooter?: string;
  bankAccounts: BrandingBankAccount[];
}

export interface FieldError {
  field: string;
  message: string;
}

export class BrandingValidationError extends Error {
  constructor(public readonly errors: FieldError[]) {
    super(errors.length === 1 ? errors[0].message : `Revisa ${errors.length} datos: ${errors.map((e) => e.message).join(" ")}`);
    this.name = "BrandingValidationError";
  }
}

export const MAX_BANK_ACCOUNTS = 4;
export const TEXT_LIMITS = {
  slogan: 120,
  commercialAddress: 200,
  phone: 30,
  whatsapp: 30,
  email: 100,
  website: 120,
  socialMedia: 100,
  commercialFooter: 300,
} as const;

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const PHONE = /^\+?[0-9()][0-9\s().-]{5,29}$/;
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const WEBSITE = /^(https?:\/\/)?([A-Za-z0-9-]+\.)+[A-Za-z]{2,}(:\d{1,5})?(\/[^\s]*)?$/i;
const ACCOUNT_NUMBER = /^[0-9][0-9-]{4,29}$/;
const CCI = /^[0-9]{20}$/;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

const LABELS: Record<string, string> = {
  primaryColor: "Color principal",
  accentColor: "Color de acento",
  slogan: "Lema",
  commercialAddress: "Dirección comercial",
  phone: "Teléfono",
  whatsapp: "WhatsApp",
  email: "Correo",
  website: "Sitio web",
  socialMedia: "Redes sociales",
  commercialFooter: "Pie de página",
};

/** Valida y normaliza los datos comerciales. Lanza BrandingValidationError con todos los errores juntos. */
export function parseBrandingSettings(input: unknown): BrandingSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BrandingValidationError([{ field: "branding", message: "Envía los datos comerciales como un objeto." }]);
  }
  const raw = input as Record<string, unknown>;
  const errors: FieldError[] = [];
  const result: BrandingSettings = { bankAccounts: [] };

  const text = (field: keyof typeof TEXT_LIMITS, pattern?: RegExp, hint?: string): void => {
    const value = raw[field];
    if (value === undefined || value === null) return;
    if (typeof value !== "string") return void errors.push({ field, message: `${LABELS[field]}: debe ser texto.` });
    const trimmed = value.trim();
    if (!trimmed) return;
    if (trimmed.length > TEXT_LIMITS[field]) {
      return void errors.push({ field, message: `${LABELS[field]}: máximo ${TEXT_LIMITS[field]} caracteres.` });
    }
    const multiline = field === "commercialFooter";
    if (CONTROL_CHARS.test(trimmed) || (!multiline && /[\r\n]/.test(trimmed))) {
      return void errors.push({ field, message: `${LABELS[field]}: tiene caracteres no permitidos.` });
    }
    const tooFewDigits = pattern === PHONE && (trimmed.match(/\d/g)?.length ?? 0) < 6;
    if (pattern && (!pattern.test(trimmed) || tooFewDigits)) return void errors.push({ field, message: `${LABELS[field]}: ${hint}` });
    result[field] = multiline ? trimmed.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n") : trimmed;
  };

  for (const field of ["primaryColor", "accentColor"] as const) {
    const value = raw[field];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string" || !HEX_COLOR.test(value.trim())) {
      errors.push({ field, message: `${LABELS[field]}: usa un color hexadecimal de 6 dígitos, como #17365D.` });
    } else {
      result[field] = value.trim().toUpperCase();
    }
  }

  text("slogan");
  text("commercialAddress");
  text("phone", PHONE, "usa solo números, espacios, +, guiones o paréntesis (mínimo 6 dígitos).");
  text("whatsapp", PHONE, "usa solo números, espacios, +, guiones o paréntesis (mínimo 6 dígitos).");
  text("email", EMAIL, "no es un correo válido.");
  text("website", WEBSITE, "escribe un dominio como www.miempresa.pe.");
  text("socialMedia");
  text("commercialFooter");

  const accounts = raw.bankAccounts;
  if (accounts !== undefined && accounts !== null) {
    if (!Array.isArray(accounts)) {
      errors.push({ field: "bankAccounts", message: "Cuentas bancarias: envía una lista." });
    } else if (accounts.length > MAX_BANK_ACCOUNTS) {
      errors.push({ field: "bankAccounts", message: `Cuentas bancarias: máximo ${MAX_BANK_ACCOUNTS}.` });
    } else {
      accounts.forEach((account, index) => {
        const parsed = parseBankAccount(account, index, errors);
        if (parsed) result.bankAccounts.push(parsed);
      });
    }
  }

  if (errors.length) throw new BrandingValidationError(errors);
  return result;
}

function parseBankAccount(input: unknown, index: number, errors: FieldError[]): BrandingBankAccount | null {
  const prefix = `bankAccounts.${index}`;
  const label = `Cuenta ${index + 1}`;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    errors.push({ field: prefix, message: `${label}: datos no válidos.` });
    return null;
  }
  const raw = input as Record<string, unknown>;
  const before = errors.length;
  const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");

  const bank = str(raw.bank);
  if (!bank) errors.push({ field: `${prefix}.bank`, message: `${label}: indica el banco.` });
  else if (bank.length > 50 || CONTROL_CHARS.test(bank) || /[\r\n]/.test(bank)) errors.push({ field: `${prefix}.bank`, message: `${label}: el nombre del banco tiene más de 50 caracteres o caracteres no permitidos.` });

  const currency = raw.currency;
  if (currency !== "PEN" && currency !== "USD") errors.push({ field: `${prefix}.currency`, message: `${label}: la moneda debe ser PEN o USD.` });

  const accountType = raw.accountType === undefined || raw.accountType === null || raw.accountType === "" ? undefined : raw.accountType;
  if (accountType !== undefined && accountType !== "Corriente" && accountType !== "Ahorros" && accountType !== "Detracciones") {
    errors.push({ field: `${prefix}.accountType`, message: `${label}: el tipo debe ser Corriente, Ahorros o Detracciones.` });
  }

  const accountNumber = str(raw.accountNumber);
  if (!ACCOUNT_NUMBER.test(accountNumber)) {
    errors.push({ field: `${prefix}.accountNumber`, message: `${label}: el número de cuenta lleva solo dígitos y guiones (5 a 30).` });
  }

  const cci = str(raw.cci).replace(/[\s-]/g, "");
  if (cci && !CCI.test(cci)) errors.push({ field: `${prefix}.cci`, message: `${label}: el CCI tiene 20 dígitos.` });

  if (errors.length > before) return null;
  return {
    bank,
    currency: currency as "PEN" | "USD",
    ...(accountType ? { accountType: accountType as BrandingBankAccount["accountType"] } : {}),
    accountNumber,
    ...(cci ? { cci } : {}),
  };
}

export const MAX_LOGO_BYTES = 300 * 1024;
export const MIN_LOGO_SIDE = 32;
export const MAX_LOGO_SIDE = 2000;

export interface ParsedLogo {
  data: Buffer;
  mimeType: LogoMimeType;
  width: number;
  height: number;
}

/**
 * Logo enviado como data URI (`data:image/png;base64,...`). Se acepta solo PNG o JPEG reales
 * (se comprueban sus bytes), hasta 300 KB y entre 32 y 2000 píxeles por lado.
 */
export function parseLogoDataUri(value: unknown): ParsedLogo {
  const fail = (message: string) => new BrandingValidationError([{ field: "image", message }]);
  if (typeof value !== "string" || !value) throw fail("Elige una imagen PNG o JPG.");
  const match = /^data:(image\/[a-z.+-]+);base64,([A-Za-z0-9+/\s]*={0,2})$/i.exec(value.trim());
  if (!match) throw fail("La imagen debe llegar como data URI en base64.");
  const declared = match[1].toLowerCase();
  if (declared !== "image/png" && declared !== "image/jpeg" && declared !== "image/jpg") {
    throw fail("Formato no admitido: usa PNG o JPG (no SVG, WebP ni GIF).");
  }
  const data = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (data.length === 0) throw fail("La imagen está vacía.");
  if (data.length > MAX_LOGO_BYTES) throw fail(`La imagen pesa ${Math.ceil(data.length / 1024)} KB; el máximo es ${MAX_LOGO_BYTES / 1024} KB.`);
  const info = inspectLogoImage(data);
  if (!info) throw fail("El archivo no es un PNG o JPG válido.");
  if (info.width < MIN_LOGO_SIDE || info.height < MIN_LOGO_SIDE) {
    throw fail(`La imagen mide ${info.width}×${info.height} px; el mínimo es ${MIN_LOGO_SIDE} px por lado.`);
  }
  if (info.width > MAX_LOGO_SIDE || info.height > MAX_LOGO_SIDE) {
    throw fail(`La imagen mide ${info.width}×${info.height} px; el máximo es ${MAX_LOGO_SIDE} px por lado.`);
  }
  return { data, ...info };
}

/** Cuentas en el formato del renderizador. */
export function toPrintableAccounts(accounts: readonly BrandingBankAccount[]): BankAccountInfo[] {
  return accounts.map((account) => ({ ...account }));
}
