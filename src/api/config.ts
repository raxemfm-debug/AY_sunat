/**
 * Lectura de la configuración de la API desde variables de entorno.
 * La usan el servidor (main.ts) y el diagnóstico (npm run doctor), así ambos
 * aceptan y rechazan exactamente los mismos valores.
 */

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export const DEFAULT_SESSION_TTL_HOURS = 12;
export const MAX_SESSION_TTL_HOURS = 24 * 30;

export function parsePort(raw: string | undefined): Parsed<number> {
  const text = (raw ?? "3000").trim();
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: `API_PORT="${raw}" no es un puerto válido (1 a 65535).` };
  }
  return { ok: true, value: port };
}

export function parseSessionTtlHours(raw: string | undefined): Parsed<number> {
  if (raw === undefined || raw.trim() === "") return { ok: true, value: DEFAULT_SESSION_TTL_HOURS };
  const text = raw.trim();
  const hours = /^\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_SESSION_TTL_HOURS) {
    return {
      ok: false,
      message: `API_SESSION_TTL_HOURS="${raw}" no es válido: debe ser solo un número de horas, mayor que 0 y hasta ${MAX_SESSION_TTL_HOURS}.`,
    };
  }
  return { ok: true, value: hours };
}

/** Solo "true" activa una opción; vacío o "false" la deja apagada; cualquier otro valor es un error de escritura. */
export function parseFlag(name: string, raw: string | undefined): Parsed<boolean> {
  const text = raw?.trim() ?? "";
  if (text === "" || text === "false") return { ok: true, value: false };
  if (text === "true") return { ok: true, value: true };
  return { ok: false, message: `${name}="${raw}" no es válido: usa true o false (en minúsculas).` };
}

export const DEFAULT_QUEUE_INTERVAL_SECONDS = 5;
export const DEFAULT_QUEUE_MAX_ATTEMPTS = 8;

function parseIntegerInRange(name: string, raw: string | undefined, fallback: number, min: number, max: number): Parsed<number> {
  if (raw === undefined || raw.trim() === "") return { ok: true, value: fallback };
  const text = raw.trim();
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    return { ok: false, message: `${name}="${raw}" no es válido: debe ser un número entero entre ${min} y ${max}.` };
  }
  return { ok: true, value };
}

/** Segundos entre vueltas del trabajador de la cola SUNAT cuando no hay trabajo. */
export function parseQueueIntervalSeconds(raw: string | undefined): Parsed<number> {
  return parseIntegerInRange("SUNAT_QUEUE_INTERVAL_SECONDS", raw, DEFAULT_QUEUE_INTERVAL_SECONDS, 1, 3600);
}

/** Intentos de envío antes de dar un trabajo por fallido. */
export function parseQueueMaxAttempts(raw: string | undefined): Parsed<number> {
  return parseIntegerInRange("SUNAT_QUEUE_MAX_ATTEMPTS", raw, DEFAULT_QUEUE_MAX_ATTEMPTS, 1, 100);
}

/** Palote final en los TXT de SIRE (SIRE_TXT_TRAILING_SEPARATOR). Por defecto false. */
export function parseSireTrailingSeparator(raw: string | undefined): Parsed<boolean> {
  return parseFlag("SIRE_TXT_TRAILING_SEPARATOR", raw);
}

export const DEFAULT_SIRE_RCE_FIELD_COUNT = 41;

/** Campos del TXT del RCE (SIRE_RCE_FIELD_COUNT): 37, o 41 con los campos 38 a 41 vacíos. */
export function parseSireRceFieldCount(raw: string | undefined): Parsed<37 | 41> {
  const text = raw?.trim() ?? "";
  if (text === "") return { ok: true, value: DEFAULT_SIRE_RCE_FIELD_COUNT };
  if (text === "37" || text === "41") return { ok: true, value: Number(text) as 37 | 41 };
  return { ok: false, message: `SIRE_RCE_FIELD_COUNT="${raw}" no es válido: usa 37 o 41.` };
}
