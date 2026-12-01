import type { Pool, QueryResultRow } from "pg";
import type { ILoginAttemptRepository, LoginAttemptWindow } from "../repositories/login-attempt.repository.js";

interface AttemptRow extends QueryResultRow {
  key_hash: string;
  failures: number;
  window_started_ms: string;
}

const KEY_HASH = /^[0-9a-f]{64}$/;

function toWindow(row: AttemptRow): LoginAttemptWindow {
  return { failures: Number(row.failures), windowStartedAt: Number(row.window_started_ms) };
}

/**
 * Conteo compartido entre instancias. El INSERT ... ON CONFLICT suma en una sola
 * sentencia, así dos instancias que fallan a la vez nunca pierden un intento.
 */
export class PostgresLoginAttemptRepository implements ILoginAttemptRepository {
  constructor(private readonly pool: Pool) {}

  async recordFailure(keyHash: string, now: number, windowMs: number): Promise<LoginAttemptWindow> {
    if (!KEY_HASH.test(keyHash)) throw new Error("Clave de intento inválida");
    const result = await this.pool.query<AttemptRow>(
      `INSERT INTO private.login_attempts AS a (key_hash, failures, window_started_at)
       VALUES ($1, 1, to_timestamp($2::double precision / 1000))
       ON CONFLICT (key_hash) DO UPDATE SET
         failures = CASE WHEN a.window_started_at <= to_timestamp($3::double precision / 1000)
                         THEN 1 ELSE a.failures + 1 END,
         window_started_at = CASE WHEN a.window_started_at <= to_timestamp($3::double precision / 1000)
                                  THEN EXCLUDED.window_started_at ELSE a.window_started_at END
       RETURNING a.key_hash, a.failures,
         (EXTRACT(EPOCH FROM a.window_started_at) * 1000)::bigint::text AS window_started_ms`,
      [keyHash, now, now - windowMs],
    );
    return toWindow(result.rows[0]);
  }

  async getActive(keyHashes: string[], now: number, windowMs: number): Promise<Map<string, LoginAttemptWindow>> {
    const keys = keyHashes.filter((key) => KEY_HASH.test(key));
    const result = new Map<string, LoginAttemptWindow>();
    if (keys.length === 0) return result;
    const rows = await this.pool.query<AttemptRow>(
      `SELECT key_hash, failures, (EXTRACT(EPOCH FROM window_started_at) * 1000)::bigint::text AS window_started_ms
       FROM private.login_attempts
       WHERE key_hash = ANY($1::text[]) AND window_started_at > to_timestamp($2::double precision / 1000)`,
      [keys, now - windowMs],
    );
    for (const row of rows.rows) result.set(row.key_hash, toWindow(row));
    return result;
  }

  async reset(keyHash: string): Promise<void> {
    if (!KEY_HASH.test(keyHash)) return;
    await this.pool.query(`DELETE FROM private.login_attempts WHERE key_hash = $1`, [keyHash]);
  }

  async purgeExpired(now: number, windowMs: number): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM private.login_attempts WHERE window_started_at <= to_timestamp($1::double precision / 1000)`,
      [now - windowMs],
    );
    return result.rowCount ?? 0;
  }

  async clear(): Promise<void> {
    await this.pool.query(`DELETE FROM private.login_attempts`);
  }
}
