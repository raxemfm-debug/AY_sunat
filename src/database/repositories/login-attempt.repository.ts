/** Conteo de intentos fallidos dentro de una ventana de tiempo. */
export interface LoginAttemptWindow {
  failures: number;
  /** Inicio de la ventana en milisegundos (epoch). */
  windowStartedAt: number;
}

/**
 * Almacén del freno de inicio de sesión. Las claves llegan ya convertidas en hash.
 * La implementación PostgreSQL lo comparte entre todas las instancias de la API.
 */
export interface ILoginAttemptRepository {
  /** Suma un fallo de forma atómica; si la ventana venció, empieza una nueva. */
  recordFailure(keyHash: string, now: number, windowMs: number): Promise<LoginAttemptWindow>;
  /** Conteo vigente de varias claves (las vencidas no aparecen). */
  getActive(keyHashes: string[], now: number, windowMs: number): Promise<Map<string, LoginAttemptWindow>>;
  reset(keyHash: string): Promise<void>;
  /** Borra ventanas vencidas; devuelve cuántas. */
  purgeExpired(now: number, windowMs: number): Promise<number>;
  clear(): Promise<void>;
}

/** Solo para desarrollo y pruebas: el conteo vive en un proceso. */
export class MemoryLoginAttemptRepository implements ILoginAttemptRepository {
  private readonly entries = new Map<string, LoginAttemptWindow>();

  async recordFailure(keyHash: string, now: number, windowMs: number): Promise<LoginAttemptWindow> {
    const current = this.active(keyHash, now, windowMs);
    const next = current
      ? { failures: current.failures + 1, windowStartedAt: current.windowStartedAt }
      : { failures: 1, windowStartedAt: now };
    this.entries.set(keyHash, next);
    if (this.entries.size > 10_000) await this.purgeExpired(now, windowMs);
    return { ...next };
  }

  async getActive(keyHashes: string[], now: number, windowMs: number): Promise<Map<string, LoginAttemptWindow>> {
    const result = new Map<string, LoginAttemptWindow>();
    for (const key of keyHashes) {
      const entry = this.active(key, now, windowMs);
      if (entry) result.set(key, { ...entry });
    }
    return result;
  }

  async reset(keyHash: string): Promise<void> {
    this.entries.delete(keyHash);
  }

  async purgeExpired(now: number, windowMs: number): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (now - entry.windowStartedAt >= windowMs) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  async clear(): Promise<void> {
    this.entries.clear();
  }

  private active(keyHash: string, now: number, windowMs: number): LoginAttemptWindow | undefined {
    const entry = this.entries.get(keyHash);
    return entry && now - entry.windowStartedAt < windowMs ? entry : undefined;
  }
}
