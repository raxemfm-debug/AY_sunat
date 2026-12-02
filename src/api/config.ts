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
