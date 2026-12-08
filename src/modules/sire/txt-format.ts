/**
 * Reglas de escritura de los TXT de reemplazo de propuesta SIRE (RVIE / RCE).
 *
 * Estructuras: Anexo 3 de la R.S. N° 112-2021/SUNAT (RVIE, modificado por la R.S. N° 138-2023/SUNAT)
 * y Anexo 11 de la R.S. N° 040-2022/SUNAT (RCE), cotejadas con las plantillas "Estructura del
 * Reemplazo" que publica SUNAT en el portal SIRE.
 *
 * Dos puntos no los fija la plantilla y quedan configurables hasta probarlos en SIRE:
 * - trailingSeparator: si cada línea termina con un "|" después del último campo.
 * - rceFieldCount: si el RCE termina en el campo 37 o incluye vacíos los campos 38 a 41
 *   (los completa SUNAT; la plantilla los muestra vacíos).
 */
import { Decimal } from "decimal.js";

export type SireRceFieldCount = 37 | 41;
export const SIRE_RCE_FIELD_COUNTS: readonly SireRceFieldCount[] = [37, 41];

export interface SireTxtOptions {
  /** true: cada línea termina en "|" después del último campo. */
  trailingSeparator: boolean;
  /** 37: el RCE termina en el campo 37. 41: agrega vacíos los campos 38 a 41. */
  rceFieldCount: SireRceFieldCount;
}

export const DEFAULT_SIRE_TXT_OPTIONS: Readonly<SireTxtOptions> = Object.freeze({
  trailingSeparator: false,
  rceFieldCount: 41,
});

export function resolveSireTxtOptions(options: Partial<SireTxtOptions> = {}): SireTxtOptions {
  const trailingSeparator = options.trailingSeparator ?? DEFAULT_SIRE_TXT_OPTIONS.trailingSeparator;
  const rceFieldCount = options.rceFieldCount ?? DEFAULT_SIRE_TXT_OPTIONS.rceFieldCount;
  if (!SIRE_RCE_FIELD_COUNTS.includes(rceFieldCount)) {
    throw new Error(`rceFieldCount debe ser 37 o 41 (recibido: ${String(rceFieldCount)}).`);
  }
  return { trailingSeparator: Boolean(trailingSeparator), rceFieldCount };
}

/** Une los campos con "|". El palote final solo si la opción lo pide. */
export function joinSireFields(fields: readonly string[], options: SireTxtOptions): string {
  return fields.join("|") + (options.trailingSeparator ? "|" : "");
}

/** Texto libre: sin palotes ni saltos de línea (romperían la trama) y sin espacios sobrantes. */
export function sireText(value: string | undefined | null): string {
  return (value ?? "").replace(/[|\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** Importe: hasta 12 enteros y 2 decimales, punto decimal, sin separador de miles. */
export function sireAmount(value: string | number | undefined | null, negative = false): string {
  if (value === undefined || value === null || value === "") return "0.00";
  let d = new Decimal(value);
  if (negative) d = d.abs().negated();
  d = d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  if (d.isZero()) return "0.00";
  return d.toFixed(2);
}

/** Tipo de cambio: 1 entero y 3 decimales. */
export function sireExchangeRate(value: string | number | undefined | null): string {
  if (value === undefined || value === null || value === "") return "";
  return new Decimal(value).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toFixed(3);
}

/** YYYY-MM-DD → DD/MM/YYYY (si ya viene DD/MM/YYYY lo deja igual). */
export function sireDate(value: string | undefined | null): string {
  if (!value) return "";
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
  return value;
}

/** Período AAAAMM de una fecha ISO o DD/MM/YYYY; undefined si no se reconoce. */
export function periodOfDate(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const iso = /^(\d{4})-(\d{2})-\d{2}/.exec(value);
  if (iso) return `${iso[1]}${iso[2]}`;
  const pe = /^\d{2}\/(\d{2})\/(\d{4})$/.exec(value);
  if (pe) return `${pe[2]}${pe[1]}`;
  return undefined;
}

/** "2026-03" o "202603" → "202603". */
export function sirePeriod(value: string): string {
  return value.replace(/\D/g, "").slice(0, 6);
}
