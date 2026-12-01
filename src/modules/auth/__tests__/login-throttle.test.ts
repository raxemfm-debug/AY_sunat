import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { MemoryLoginAttemptRepository, type ILoginAttemptRepository } from "../../../database/repositories/login-attempt.repository.js";
import { PostgresLoginAttemptRepository } from "../../../database/postgres/postgres-login-attempt.repository.js";
import { createTestDatabase, type TestDatabase } from "../../../database/__tests__/helpers/pg-test-database.js";
import { LoginThrottle, throttleKey } from "../session.service.js";

const DB_URL = process.env.TEST_DATABASE_URL;

interface Backend {
  /** Almacén nuevo sobre los mismos datos: simula otra instancia de la API. */
  newStore(): ILoginAttemptRepository;
  reset(): Promise<void>;
}

function suite(name: string, getBackend: () => Backend) {
  describe(`Freno de inicio de sesión (${name})`, () => {
    let now = 1_800_000_000_000;
    const clock = () => now;
    const make = (store = getBackend().newStore()) =>
      new LoginThrottle(store, { maxFailuresPerEmail: 3, maxFailuresPerIp: 5, windowMs: 60_000, now: clock });

    beforeEach(async () => {
      now = 1_800_000_000_000;
      await getBackend().reset();
    });

    it("bloquea por correo y por IP y se libera al pasar la ventana", async () => {
      const throttle = make();
      for (let i = 0; i < 3; i++) await throttle.recordFailure("a@x.pe", "1.1.1.1");
      expect(await throttle.retryAfterSeconds("a@x.pe", "2.2.2.2")).toBe(60);
      expect(await throttle.retryAfterSeconds("b@x.pe", "1.1.1.1")).toBe(0);
      for (let i = 0; i < 2; i++) await throttle.recordFailure(`otro${i}@x.pe`, "1.1.1.1");
      expect(await throttle.retryAfterSeconds("c@x.pe", "1.1.1.1")).toBeGreaterThan(0);
      now += 60_000;
      expect(await throttle.retryAfterSeconds("a@x.pe", "1.1.1.1")).toBe(0);
      await throttle.recordFailure("a@x.pe", "1.1.1.1");
      expect(await throttle.retryAfterSeconds("a@x.pe", "9.9.9.9")).toBe(0);
    });

    it("un acceso correcto reinicia el conteo del correo", async () => {
      const throttle = make();
      await throttle.recordFailure("a@x.pe", "ip");
      await throttle.recordFailure("a@x.pe", "ip");
      await throttle.recordSuccess("a@x.pe");
      await throttle.recordFailure("a@x.pe", "ip");
      expect(await throttle.retryAfterSeconds("a@x.pe", "otra-ip")).toBe(0);
    });

    it("el correo se compara sin importar mayúsculas ni espacios", async () => {
      const throttle = make();
      for (const email of ["Ana@X.pe", " ana@x.pe", "ANA@x.PE "]) await throttle.recordFailure(email, "ip");
      expect(await throttle.retryAfterSeconds("ana@x.pe", "otra-ip")).toBeGreaterThan(0);
    });

    it("limpia las ventanas vencidas", async () => {
      const throttle = make();
      await throttle.recordFailure("a@x.pe", "1.1.1.1");
      now += 60_000;
      expect(await throttle.purgeExpired()).toBe(2);
    });
  });
}

suite("memoria", () => {
  const store = new MemoryLoginAttemptRepository();
  return { newStore: () => store, reset: () => store.clear() };
});

describe.skipIf(!DB_URL)("Freno de inicio de sesión compartido entre instancias (PostgreSQL)", () => {
  let db: TestDatabase;
  let otherPool: pg.Pool;
  let now = 1_800_000_000_000;
  const options = { maxFailuresPerEmail: 5, maxFailuresPerIp: 1000, windowMs: 60_000, now: () => now };

  beforeAll(async () => {
    db = await createTestDatabase(DB_URL!);
    // Segundo pool de conexiones: equivale a otra instancia de la API sobre la misma base.
    otherPool = new pg.Pool({ connectionString: db.url });
  });
  afterAll(async () => {
    await otherPool?.end();
    await db?.drop();
  });
  beforeEach(async () => {
    now = 1_800_000_000_000;
    await db.pool.query("DELETE FROM private.login_attempts");
  });

  it("los fallos repartidos entre dos instancias suman en el mismo conteo", async () => {
    const instanceA = new LoginThrottle(new PostgresLoginAttemptRepository(db.pool), options);
    const instanceB = new LoginThrottle(new PostgresLoginAttemptRepository(otherPool), options);
    for (let i = 0; i < 5; i++) {
      await (i % 2 === 0 ? instanceA : instanceB).recordFailure("ana@x.pe", `10.0.0.${i}`);
    }
    expect(await instanceA.retryAfterSeconds("ana@x.pe", "10.9.9.9")).toBe(60);
    expect(await instanceB.retryAfterSeconds("ana@x.pe", "10.9.9.9")).toBe(60);

    await instanceB.recordSuccess("ana@x.pe");
    expect(await instanceA.retryAfterSeconds("ana@x.pe", "10.9.9.9")).toBe(0);
  });

  it("no pierde intentos cuando varias instancias fallan al mismo tiempo", async () => {
    const instances = [db.pool, otherPool].map((pool) => new LoginThrottle(new PostgresLoginAttemptRepository(pool), options));
    await Promise.all(Array.from({ length: 40 }, (_, i) => instances[i % 2].recordFailure("ana@x.pe", "10.0.0.1")));
    const { rows } = await db.pool.query("SELECT failures FROM private.login_attempts WHERE key_hash = $1", [
      throttleKey("email", "ana@x.pe"),
    ]);
    expect(rows[0].failures).toBe(40);
  });

  it("reinicia la ventana vencida en la misma sentencia", async () => {
    const throttle = new LoginThrottle(new PostgresLoginAttemptRepository(db.pool), options);
    for (let i = 0; i < 5; i++) await throttle.recordFailure("ana@x.pe", "ip");
    now += 60_000;
    await throttle.recordFailure("ana@x.pe", "ip");
    expect(await throttle.retryAfterSeconds("ana@x.pe", "ip")).toBe(0);
    const { rows } = await db.pool.query("SELECT failures FROM private.login_attempts WHERE key_hash = $1", [
      throttleKey("email", "ana@x.pe"),
    ]);
    expect(rows[0].failures).toBe(1);
  });

  it("no guarda correos ni IP en claro", async () => {
    const throttle = new LoginThrottle(new PostgresLoginAttemptRepository(db.pool), options);
    await throttle.recordFailure("ana@x.pe", "203.0.113.7");
    const { rows } = await db.pool.query("SELECT key_hash FROM private.login_attempts");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.key_hash).not.toContain("ana");
    }
  });
});
