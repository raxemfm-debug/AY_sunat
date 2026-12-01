import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence } from "../../../database/persistence.js";
import { companyDto } from "../../../database/__tests__/fixtures.js";
import { createTestDatabase, type TestDatabase, truncateAll } from "../../../database/__tests__/helpers/pg-test-database.js";
import { parseFlag, parsePort, parseSessionTtlHours } from "../../config.js";
import { type CheckResult, formatReport, loadEnvFile, maskDatabaseUrl, runDoctor } from "../doctor.js";

const MIGRATIONS = path.resolve(process.cwd(), "supabase/migrations");
const adminUrl = process.env.TEST_DATABASE_URL;

const find = (results: CheckResult[], text: RegExp) => results.find((result) => text.test(result.title));
const errors = (results: CheckResult[]) => results.filter((result) => result.status === "error");

function envFile(content: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "doctor-"));
  const file = path.join(dir, ".env");
  writeFileSync(file, content);
  return file;
}

describe("Lectura de configuración compartida con la API", () => {
  it("acepta solo números de horas para la sesión", () => {
    expect(parseSessionTtlHours(undefined)).toEqual({ ok: true, value: 12 });
    expect(parseSessionTtlHours("24")).toEqual({ ok: true, value: 24 });
    expect(parseSessionTtlHours("1.5")).toEqual({ ok: true, value: 1.5 });
    for (const bad of ["12g", "0", "-1", "721", "doce", "12 h", "1e3"]) expect(parseSessionTtlHours(bad).ok).toBe(false);
  });

  it("solo true/false en minúsculas para las opciones", () => {
    expect(parseFlag("X", undefined)).toEqual({ ok: true, value: false });
    expect(parseFlag("X", "true")).toEqual({ ok: true, value: true });
    expect(parseFlag("X", "false")).toEqual({ ok: true, value: false });
    for (const bad of ["TRUE", "si", "1", "yes"]) expect(parseFlag("X", bad).ok).toBe(false);
  });

  it("valida el puerto", () => {
    expect(parsePort(undefined)).toEqual({ ok: true, value: 3000 });
    for (const bad of ["0", "70000", "3000a", "abc"]) expect(parsePort(bad).ok).toBe(false);
  });
});

describe("Diagnóstico sin base de datos", () => {
  it("detecta un .env guardado con BOM e indica qué variable se pierde", async () => {
    const env: NodeJS.ProcessEnv = {};
    const info = loadEnvFile(envFile("\uFEFFNODE_ENV=development\nAPI_PORT=3000\n"), env);
    expect(info).toMatchObject({ exists: true, hasBom: true, firstKey: "NODE_ENV" });
    // Igual que `node --env-file`: la API no ve NODE_ENV.
    expect(env.NODE_ENV).toBeUndefined();
    expect(env.API_PORT).toBe("3000");

    const results = await runDoctor({ env, envFile: info, migrationsDir: MIGRATIONS });
    const bom = find(results, /UTF-8 with BOM/);
    expect(bom?.status).toBe("error");
    expect(bom?.detail).toContain("NODE_ENV");
    expect(bom?.fix?.join(" ")).toMatch(/Save with Encoding/);
  });

  it("no pisa variables ya definidas en la terminal", () => {
    const env: NodeJS.ProcessEnv = { API_PORT: "4000" };
    loadEnvFile(envFile("API_PORT=3000\n"), env);
    expect(env.API_PORT).toBe("4000");
  });

  it("avisa si falta .env", async () => {
    const info = loadEnvFile(path.join(tmpdir(), "no-existe-doctor", ".env"), {});
    const results = await runDoctor({ env: {}, envFile: info, migrationsDir: MIGRATIONS });
    expect(find(results, /No existe el archivo .env/)?.fix?.[0]).toMatch(/Copy-Item .env.example .env/);
  });

  it("explica valores de sesión inválidos que impedirían arrancar la API", async () => {
    const results = await runDoctor({
      env: { NODE_ENV: "development", API_SESSION_TTL_HOURS: "12g", API_ALLOW_SIGNUP: "TRUE", API_BEARER_TOKEN: "viejo" },
      migrationsDir: MIGRATIONS,
    });
    expect(find(results, /API_SESSION_TTL_HOURS="12g"/)?.status).toBe("error");
    expect(find(results, /API_ALLOW_SIGNUP="TRUE"/)?.status).toBe("error");
    expect(find(results, /API_BEARER_TOKEN ya no se usa/)?.status).toBe("warn");
  });

  it("en producción no permite registro libre ni base vacía", async () => {
    const results = await runDoctor({ env: { NODE_ENV: "production", API_ALLOW_SIGNUP: "true" }, migrationsDir: MIGRATIONS });
    expect(find(results, /registro libre está activado en producción/)?.status).toBe("error");
    expect(find(results, /DATABASE_URL está vacía/)?.status).toBe("error");
  });

  it("en desarrollo una DATABASE_URL vacía es solo advertencia", async () => {
    const results = await runDoctor({ env: { NODE_ENV: "development" }, migrationsDir: MIGRATIONS });
    expect(find(results, /DATABASE_URL está vacía/)?.status).toBe("warn");
    expect(errors(results)).toHaveLength(0);
  });

  it("explica una URL mal escrita", async () => {
    const results = await runDoctor({ env: { DATABASE_URL: "127.0.0.1:54322/postgres" }, migrationsDir: MIGRATIONS });
    expect(errors(results).map((r) => r.title).join(" ")).toMatch(/DATABASE_URL/);
  });

  it("cuando nadie responde en el puerto, indica encender Supabase y comparar el puerto, sin mostrar la contraseña", async () => {
    const results = await runDoctor({
      env: { DATABASE_URL: "postgresql://postgres:secreta@127.0.0.1:1/postgres" },
      migrationsDir: MIGRATIONS,
      connectTimeoutMs: 2000,
    });
    const db = results.find((r) => r.section === "Base de datos");
    expect(db?.status).toBe("error");
    expect(db?.title).toMatch(/127\.0\.0\.1:1/);
    expect(db?.fix?.join(" ")).toMatch(/npx supabase start/);
    expect(JSON.stringify(results)).not.toContain("secreta");
    expect(find(results, /No se revisaron/)).toBeDefined();
  });

  it("oculta la contraseña de la URL", () => {
    expect(maskDatabaseUrl(new URL("postgresql://postgres:abc@h:5432/db"))).toBe("postgresql://postgres:****@h:5432/db");
  });

  it("el reporte agrupa por sección y resume errores", () => {
    const text = formatReport([
      { section: "Usuarios y sesiones", status: "ok", title: "B" },
      { section: "Archivo .env", status: "error", title: "A", fix: ["paso"] },
    ]);
    expect(text.indexOf("Archivo .env")).toBeLessThan(text.indexOf("Usuarios y sesiones"));
    expect(text).toContain("1. paso");
    expect(text).toContain("1 error(es), 0 advertencia(s)");
  });
});

describe.skipIf(!adminUrl)("Diagnóstico con PostgreSQL", () => {
  let db: TestDatabase;
  const env = () => ({ NODE_ENV: "development", DATABASE_URL: db.url, API_ALLOW_SIGNUP: "true", API_SESSION_TTL_HOURS: "12" });

  beforeAll(async () => {
    db = await createTestDatabase(adminUrl!);
  });
  afterAll(async () => db?.drop());
  beforeEach(async () => {
    await truncateAll(db.pool);
    await db.pool.query("DROP SCHEMA IF EXISTS supabase_migrations CASCADE");
  });

  it("base al día: sin errores y avisa que aún no hay usuarios", async () => {
    const results = await runDoctor({ env: env(), migrationsDir: MIGRATIONS });
    expect(errors(results)).toEqual([]);
    expect(find(results, /Conectado a PostgreSQL \d+/)?.status).toBe("ok");
    expect(find(results, /tablas esperadas existen/)?.status).toBe("ok");
    expect(find(results, /no hay usuarios/)?.fix?.[0]).toMatch(/api\/auth\/register/);
  });

  it("lista las migraciones pendientes según el registro de Supabase", async () => {
    await db.pool.query(`CREATE SCHEMA supabase_migrations;
      CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY);
      INSERT INTO supabase_migrations.schema_migrations VALUES
        ('20261124000100'), ('20261124000200'), ('20261126000100'), ('20261126000200'), ('20261128000100'), ('29990101000000');`);
    const results = await runDoctor({ env: env(), migrationsDir: MIGRATIONS });
    const pending = find(results, /migraciones sin aplicar/);
    expect(pending?.status).toBe("error");
    expect(pending?.detail).toContain("20261128000200_user_sessions.sql");
    expect(pending?.detail).toContain("20261201000100_login_attempts.sql");
    expect(pending?.fix?.join(" ")).toMatch(/npx supabase migration up/);
  });

  it("detecta tablas faltantes aunque no haya registro de migraciones", async () => {
    await db.pool.query("ALTER TABLE private.login_attempts RENAME TO login_attempts_tmp");
    try {
      const results = await runDoctor({ env: env(), migrationsDir: MIGRATIONS });
      const missing = find(results, /Faltan 1 tabla/);
      expect(missing?.detail).toContain("private.login_attempts (de 20261201000100_login_attempts.sql)");
    } finally {
      await db.pool.query("ALTER TABLE private.login_attempts_tmp RENAME TO login_attempts");
    }
  });

  it("señala empresas sin titular con el comando para asignarlo", async () => {
    const persistence = createPersistence({ pool: db.pool });
    const company = await persistence.companies.create(companyDto());
    const results = await runDoctor({ env: env(), migrationsDir: MIGRATIONS });
    const orphan = find(results, /sin titular/);
    expect(orphan?.status).toBe("warn");
    expect(orphan?.detail).toContain(company.id);
    expect(orphan?.fix?.[0]).toMatch(/--owner-of <id>/);
  });

  it("explica una contraseña incorrecta", async () => {
    const url = new URL(db.url);
    url.password = "incorrecta";
    const results = await runDoctor({ env: { DATABASE_URL: url.toString() }, migrationsDir: MIGRATIONS });
    expect(find(results, /rechazó el usuario o la contraseña/)?.status).toBe("error");
    expect(JSON.stringify(results)).not.toContain("incorrecta");
  });
});
