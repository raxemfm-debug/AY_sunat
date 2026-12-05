/** Datos para hablar con SUNAT en nombre de una empresa (los mismos que usan los lotes). */
export interface SunatContext {
  environment: 'beta' | 'production';
  /** Usuario y clave SOL de la empresa; en beta, sin ellos se usa MODDATOS. */
  sol?: { usuarioSol: string; claveSol: string } | null;
  fetchFn?: typeof fetch;
  customUrl?: string;
}

export type SunatContextErrorCode = 'SUNAT_SEND_DISABLED' | 'SOL_CREDENTIALS_MISSING' | 'COMPANY_NOT_FOUND';

/** No se puede enviar por configuración: reintentar no sirve hasta corregirla. */
export class SunatContextError extends Error {
  constructor(public readonly code: SunatContextErrorCode, message: string) {
    super(message);
    this.name = 'SunatContextError';
  }
}

/** Resultado de un intento, tal como lo entiende la cola. */
export type AttemptOutcome =
  | { kind: 'DONE'; result: string }
  | { kind: 'RETRY'; code: string; message: string }
  | { kind: 'FAILED'; code: string; message: string; result?: string };
