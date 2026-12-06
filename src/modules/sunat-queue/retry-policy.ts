/**
 * Política de reintentos para los envíos a SUNAT.
 *
 * Clasifica cada respuesta en:
 * - TRANSIENT: SUNAT o la red no pudieron responder; se reintenta con espera creciente.
 * - REJECTED: SUNAT rechazó el comprobante (códigos 2000-3999); no se reintenta.
 * - NEEDS_ATTENTION: hay algo que corregir (credenciales, archivo, comprobante ya
 *   registrado...); no se reintenta solo, pero se puede reintentar a mano después.
 *
 * Los textos de los códigos vienen del catálogo de errores de SUNAT. Cuáles son
 * temporales es criterio nuestro: revísalo con la experiencia en homologación.
 */

export type FaultClass = 'TRANSIENT' | 'REJECTED' | 'NEEDS_ATTENTION';

/** "El sistema no puede responder su solicitud", "No se pudo procesar su solicitud", "No se pudo obtener/recuperar la constancia". */
const TRANSIENT_CODES = new Set([
  '0100', '0109', '0125',
  '0130', '0131', '0132', '0133', '0134', '0135', '0136', '0137', '0138',
  '0200', '0201', '0250', '0251', '0253', '0307',
]);

export function normalizeSunatCode(code: string | undefined | null): string | undefined {
  if (!code) return undefined;
  const digits = code.trim().match(/(\d{1,4})$/)?.[1];
  return digits ? digits.padStart(4, '0') : undefined;
}

export function classifySunatCode(code: string | undefined | null): FaultClass {
  const normalized = normalizeSunatCode(code);
  // Sin código (p. ej. "env:Server" o una página de error): falla del servicio.
  if (!normalized) return 'TRANSIENT';
  if (TRANSIENT_CODES.has(normalized)) return 'TRANSIENT';
  const numeric = Number(normalized);
  if (numeric >= 2000 && numeric <= 3999) return 'REJECTED';
  return 'NEEDS_ATTENTION';
}

/** HTTP 429 y 5xx (sin código SUNAT reconocible) también son temporales. */
export function isTransientHttp(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export interface RetryPolicy {
  /** Intentos de envío antes de dar el trabajo por fallido. */
  maxAttempts: number;
  /** Espera del primer reintento. Se duplica en cada intento hasta maxDelayMs. */
  baseDelayMs: number;
  maxDelayMs: number;
  /** Primera consulta del ticket tras enviar un lote. */
  pollInitialDelayMs: number;
  /** Las consultas siguientes crecen ×1,5 hasta este tope. */
  pollMaxDelayMs: number;
  /** Consultas de ticket antes de dar el lote por "sin respuesta". */
  maxPolls: number;
  /** Variación aleatoria (0-1) para no reintentar todos a la vez. */
  jitter: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 8,
  baseDelayMs: 30_000,
  maxDelayMs: 30 * 60_000,
  pollInitialDelayMs: 15_000,
  pollMaxDelayMs: 10 * 60_000,
  maxPolls: 40,
  jitter: 0.2,
};

function withJitter(ms: number, policy: RetryPolicy, random: () => number): number {
  const spread = ms * policy.jitter;
  return Math.max(0, Math.round(ms - spread + random() * spread * 2));
}

/** Espera antes del reintento número `attempt` (1 = el primero tras fallar). */
export function retryDelayMs(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return withJitter(raw, policy, random);
}

/** Espera antes de la consulta de ticket número `poll` (1 = la segunda consulta). */
export function pollDelayMs(poll: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const raw = Math.min(policy.pollMaxDelayMs, policy.pollInitialDelayMs * 1.5 ** Math.max(0, poll));
  return withJitter(raw, policy, random);
}
