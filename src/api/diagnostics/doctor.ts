import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { MAX_SESSION_TTL_HOURS, parseFlag, parsePort, parseQueueIntervalSeconds, parseQueueMaxAttempts, parseSessionTtlHours, parseSireRceFieldCount, parseSireTrailingSeparator } from "../config.js";
import { parseCredentialKeyRing } from "../../modules/credentials/key-config.js";

export type CheckStatus = "ok" | "warn" | "error" | "info";

export interface CheckResult {
  section: "Archivo .env" | "Configuración" | "Base de datos" | "Migraciones" | "Usuarios y sesiones" | "Credenciales" | "Cola SUNAT";
  status: CheckStatus;
  title: string;
  detail?: string;
  /** Pasos concretos para corregirlo, en orden. */
  fix?: string[];
}

export interface EnvFileInfo {
  path: string;
  exists: boolean;
  hasBom: boolean;
  /** Primera variable del archivo (la que se pierde si hay BOM). */
  firstKey?: string;
}

export interface DoctorInput {
  env: NodeJS.ProcessEnv;
  envFile?: EnvFileInfo;
  migrationsDir: string;
  /** Tiempo máximo para conectar a PostgreSQL. */
  connectTimeoutMs?: number;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Lee .env igual que `node --env-file`: si el archivo empieza con BOM, la primera
 * variable queda con un carácter invisible delante y la API no la ve.
 * Solo completa variables que no estén ya definidas en la terminal.
 */
export function loadEnvFile(filePath: string, env: NodeJS.ProcessEnv): EnvFileInfo {
  if (!existsSync(filePath)) return { path: filePath, exists: false, hasBom: false };
  const content = readFileSync(filePath, "utf8");
  const hasBom = content.charCodeAt(0) === 0xfeff;
  const parsed = parseEnv(content);
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) env[key] = value;
  }
  const firstKey = (hasBom ? content.slice(1) : content)
    .split(/\r?\n/)
    .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1])
    .find(Boolean);
  return { path: filePath, exists: true, hasBom, firstKey };
}

export async function runDoctor(input: DoctorInput): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const env = input.env;
  checkEnvFile(input.envFile, results);
  checkConfiguration(env, results);

  const db = await checkDatabase(env, input.connectTimeoutMs ?? 5000, results);
  if (!db) {
    results.push({ section: "Migraciones", status: "info", title: "No se revisaron: no hay conexión a la base de datos." });
    return results;
  }
  try {
    const tablesOk = await checkMigrations(db.client, input.migrationsDir, db.local, results);
    if (tablesOk) await checkUsers(db.client, env, results);
    if (tablesOk) await checkStoredCredentials(db.client, env, results);
    if (tablesOk) await checkQueue(db.client, env, results);
    else results.push({ section: "Usuarios y sesiones", status: "info", title: "No se revisaron: faltan tablas." });
  } finally {
    await db.client.end().catch(() => undefined);
  }
  return results;
}

// ---------------------------------------------------------------------------
// .env y variables

function checkEnvFile(file: EnvFileInfo | undefined, results: CheckResult[]): void {
  if (!file) return;
  if (!file.exists) {
    results.push({
      section: "Archivo .env",
      status: "error",
      title: "No existe el archivo .env en esta carpeta.",
      detail: `Se buscó en ${file.path}. \`npm run api:dev\` no arranca sin él.`,
      fix: ["Copia la plantilla: `Copy-Item .env.example .env` (PowerShell) y completa los valores.", "Ejecuta el comando desde la carpeta del proyecto (donde está package.json)."],
    });
    return;
  }
  if (file.hasBom) {
    results.push({
      section: "Archivo .env",
      status: "error",
      title: "El archivo .env está guardado como «UTF-8 with BOM».",
      detail: `Node lee la primera variable (${file.firstKey ?? "la primera línea"}) con un carácter invisible delante, así que la API no la ve.`,
      fix: [
        "En VS Code, con .env abierto, haz clic en «UTF-8 with BOM» en la barra inferior.",
        "Elige «Save with Encoding» → «UTF-8».",
        "Vuelve a ejecutar `npm run doctor`.",
      ],
    });
    return;
  }
  results.push({ section: "Archivo .env", status: "ok", title: "Archivo .env encontrado y legible." });
}

function checkConfiguration(env: NodeJS.ProcessEnv, results: CheckResult[]): void {
  const section = "Configuración" as const;
  const nodeEnv = env.NODE_ENV;
  const production = nodeEnv === "production";
  if (nodeEnv === undefined || nodeEnv === "") {
    results.push({ section, status: "warn", title: "NODE_ENV no está definida; se trata como desarrollo.", fix: ["Añade `NODE_ENV=development` (o `production` en el servidor) al .env."] });
  } else if (!["development", "production", "test"].includes(nodeEnv)) {
    results.push({ section, status: "warn", title: `NODE_ENV="${nodeEnv}" no es un valor conocido; se trata como desarrollo.`, fix: ["Usa `development`, `production` o `test`."] });
  } else {
    results.push({ section, status: "ok", title: `NODE_ENV=${nodeEnv}` });
  }

  const port = parsePort(env.API_PORT);
  results.push(port.ok
    ? { section, status: "ok", title: `API_PORT=${port.value}` }
    : { section, status: "error", title: port.message, fix: ["Usa solo el número, por ejemplo `API_PORT=3000`."] });

  const host = env.API_HOST ?? "127.0.0.1";
  if (!LOCAL_HOSTS.has(host)) {
    results.push({
      section, status: "warn",
      title: `API_HOST=${host}: la API escucha fuera de este equipo.`,
      detail: "Los tokens de sesión viajan en cada solicitud.",
      fix: ["Publícala solo detrás de HTTPS, o usa `API_HOST=127.0.0.1` para trabajar en local."],
    });
  }

  const ttl = parseSessionTtlHours(env.API_SESSION_TTL_HOURS);
  if (!ttl.ok) {
    results.push({ section: "Usuarios y sesiones", status: "error", title: ttl.message, detail: "La API no arranca con este valor.", fix: ["Escribe solo el número, sin letras ni espacios, por ejemplo `API_SESSION_TTL_HOURS=12`."] });
  } else if (ttl.value > 7 * 24) {
    results.push({ section: "Usuarios y sesiones", status: "warn", title: `Las sesiones duran ${ttl.value} horas.`, detail: `El máximo es ${MAX_SESSION_TTL_HOURS}, pero sesiones de más de una semana aumentan el riesgo si se filtra un token.`, fix: ["Considera `API_SESSION_TTL_HOURS=12` o `24`."] });
  } else {
    results.push({ section: "Usuarios y sesiones", status: "ok", title: `Las sesiones duran ${ttl.value} horas${env.API_SESSION_TTL_HOURS ? "" : " (valor por defecto)"}.` });
  }

  const signup = parseFlag("API_ALLOW_SIGNUP", env.API_ALLOW_SIGNUP);
  if (!signup.ok) {
    results.push({ section: "Usuarios y sesiones", status: "error", title: signup.message, detail: "La API no arranca con este valor.", fix: ["Usa `API_ALLOW_SIGNUP=true` en desarrollo o `API_ALLOW_SIGNUP=false`."] });
  } else if (signup.value && production) {
    results.push({ section: "Usuarios y sesiones", status: "error", title: "El registro libre está activado en producción.", detail: "Cualquiera podría crearse una cuenta.", fix: ["Pon `API_ALLOW_SIGNUP=false`.", "Crea las cuentas con `npm run user:create -- --email ... --name \"...\"`."] });
  } else {
    results.push({ section: "Usuarios y sesiones", status: "ok", title: signup.value ? "Registro libre activado (POST /api/auth/register)." : "Registro libre desactivado; las cuentas se crean con `npm run user:create`." });
  }

  checkCredentialKey(env, production, results);
  checkQueueConfiguration(env, results);
  checkSireTxtConfiguration(env, results);

  if (env.API_BEARER_TOKEN) {
    results.push({ section: "Usuarios y sesiones", status: "warn", title: "API_BEARER_TOKEN ya no se usa.", detail: "La API exige inicio de sesión por usuario.", fix: ["Borra la línea API_BEARER_TOKEN del .env."] });
  }
}

// ---------------------------------------------------------------------------
// Conexión

/** Muestra la URL sin contraseña. */
export function maskDatabaseUrl(url: URL): string {
  const copy = new URL(url.toString());
  if (copy.password) copy.password = "****";
  return copy.toString();
}

async function checkDatabase(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  results: CheckResult[],
): Promise<{ client: pg.Client; local: boolean } | null> {
  const section = "Base de datos" as const;
  const raw = env.DATABASE_URL?.trim();
  if (!raw) {
    const production = env.NODE_ENV === "production";
    results.push({
      section,
      status: production ? "error" : "warn",
      title: "DATABASE_URL está vacía.",
      detail: production ? "En producción la API no arranca sin base de datos." : "La API usará memoria: todo se pierde al reiniciarla.",
      fix: [
        "Con Supabase local: abre Docker Desktop y ejecuta `npx supabase start`.",
        "Ejecuta `npx supabase status` y copia el valor de «DB URL».",
        "Pégalo en .env: `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:<puerto>/postgres`.",
      ],
    });
    return null;
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    results.push({ section, status: "error", title: "DATABASE_URL no tiene formato de URL.", fix: ["Debe verse así: `postgresql://usuario:clave@host:puerto/base`.", "Si la contraseña tiene caracteres como @, # o /, escríbelos codificados (%40, %23, %2F)."] });
    return null;
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    results.push({ section, status: "error", title: `DATABASE_URL empieza con "${url.protocol}" en lugar de "postgresql:".`, fix: ["Usa la cadena de conexión de PostgreSQL: `postgresql://...`."] });
    return null;
  }

  const local = LOCAL_HOSTS.has(url.hostname);
  const target = `${url.hostname}:${url.port || "5432"}`;
  const masked = maskDatabaseUrl(url);
  const client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs });
  client.on("error", () => undefined);
  try {
    await client.connect();
    const version = await client.query<{ v: string }>("SELECT current_setting('server_version') AS v");
    results.push({ section, status: "ok", title: `Conectado a PostgreSQL ${version.rows[0].v}.`, detail: masked });
    return { client, local };
  } catch (error) {
    await client.end().catch(() => undefined);
    results.push({ section, status: "error", ...explainConnectionError(error, target, local), detail: `${masked}\n${errorText(error)}` });
    return null;
  }
}

function errorText(error: unknown): string {
  const e = error as { code?: string; message?: string };
  return [e.code, e.message].filter(Boolean).join(": ") || String(error);
}

function explainConnectionError(error: unknown, target: string, local: boolean): Pick<CheckResult, "title" | "fix"> {
  const e = error as { code?: string; message?: string };
  const message = e.message ?? "";
  const startLocal = [
    "Abre Docker Desktop y espera a que diga que está corriendo.",
    "Ejecuta `npx supabase start`.",
    "Ejecuta `npx supabase status`: el puerto de «DB URL» debe coincidir con el de DATABASE_URL.",
  ];
  if (e.code === "ECONNREFUSED") {
    return local
      ? { title: `Nadie responde en ${target}: PostgreSQL no está encendido o el puerto no coincide.`, fix: startLocal }
      : { title: `El servidor ${target} rechazó la conexión.`, fix: ["Revisa host y puerto en el panel de Supabase → Connect.", "Comprueba que tu red permita salir a ese puerto."] };
  }
  if (e.code === "ENOTFOUND" || e.code === "EAI_AGAIN") {
    return { title: `No se encuentra el host de DATABASE_URL (${target.split(":")[0]}).`, fix: ["Revisa que el host esté bien escrito.", "En Supabase, si tu red no tiene IPv6, usa la cadena «Session pooler» en lugar de «Direct»."] };
  }
  if (e.code === "28P01") {
    return { title: "PostgreSQL rechazó el usuario o la contraseña.", fix: local ? ["Con Supabase local el usuario y la clave son `postgres` / `postgres`."] : ["Copia de nuevo la cadena desde Supabase → Connect y reemplaza [YOUR-PASSWORD] por la clave de la base."] };
  }
  if (e.code === "3D000") {
    return { title: "La base de datos indicada en DATABASE_URL no existe.", fix: ["La parte final de la URL debe ser el nombre de la base; con Supabase es `/postgres`."] };
  }
  if (e.code === "ETIMEDOUT" || /timeout/i.test(message)) {
    return { title: `PostgreSQL no respondió a tiempo en ${target}.`, fix: local ? startLocal : ["Comprueba tu conexión a internet y que el proyecto de Supabase no esté pausado."] };
  }
  if (/ssl|certificate/i.test(message)) {
    return { title: "Falló la conexión segura (SSL).", fix: ["Con Supabase en la nube añade `?sslmode=require` al final de DATABASE_URL."] };
  }
  return { title: "No se pudo conectar a PostgreSQL.", fix: local ? startLocal : ["Revisa la cadena en Supabase → Connect."] };
}

// ---------------------------------------------------------------------------
// Migraciones

interface LocalMigration {
  version: string;
  file: string;
  tables: string[];
}

export function readLocalMigrations(dir: string): LocalMigration[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => /^\d+_.+\.sql$/.test(file))
    .sort()
    .map((file) => {
      const sql = readFileSync(path.join(dir, file), "utf8");
      const tables = [...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][\w]*(?:\.[a-z_][\w]*)?)/gi)].map((match) =>
        match[1].includes(".") ? match[1].toLowerCase() : `public.${match[1].toLowerCase()}`,
      );
      return { version: file.split("_")[0], file, tables };
    });
}

async function checkMigrations(client: pg.Client, dir: string, local: boolean, results: CheckResult[]): Promise<boolean> {
  const section = "Migraciones" as const;
  const migrations = readLocalMigrations(dir);
  if (migrations.length === 0) {
    results.push({ section, status: "error", title: `No se encontraron migraciones en ${dir}.`, fix: ["Ejecuta el comando desde la carpeta del proyecto.", "Actualiza tu copia: `git pull origin main`."] });
    return false;
  }

  const applyFix = local
    ? ["Aplica las pendientes sin borrar datos: `npx supabase migration up`.", "O empieza de cero (borra los datos locales): `npx supabase db reset`."]
    : ["Aplícalas al proyecto enlazado: `npx supabase db push`."];

  const tracked = await client.query<{ exists: boolean }>("SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS exists");
  if (tracked.rows[0].exists) {
    const applied = new Set((await client.query<{ version: string }>("SELECT version FROM supabase_migrations.schema_migrations")).rows.map((row) => row.version));
    const pending = migrations.filter((migration) => !applied.has(migration.version));
    const known = new Set(migrations.map((migration) => migration.version));
    const unknown = [...applied].filter((version) => !known.has(version)).sort();
    if (pending.length > 0) {
      results.push({
        section, status: "error",
        title: `${pending.length} de ${migrations.length} migraciones sin aplicar.`,
        detail: pending.map((migration) => `· ${migration.file}`).join("\n"),
        fix: applyFix,
      });
      return false;
    }
    results.push({ section, status: "ok", title: `Las ${migrations.length} migraciones están aplicadas.`, detail: `Última: ${migrations[migrations.length - 1].file}` });
    if (unknown.length > 0) {
      results.push({ section, status: "warn", title: `La base tiene ${unknown.length} migración(es) que tu copia no tiene.`, detail: unknown.map((version) => `· ${version}`).join("\n"), fix: ["Actualiza tu copia: `git pull origin main`."] });
    }
  } else {
    results.push({ section, status: "info", title: "Esta base no lleva registro de migraciones de Supabase; se revisan las tablas directamente." });
  }

  const expected = migrations.flatMap((migration) => migration.tables.map((table) => ({ table, file: migration.file })));
  const existing = await client.query<{ name: string; present: boolean }>(
    "SELECT name, to_regclass(name) IS NOT NULL AS present FROM unnest($1::text[]) AS name",
    [expected.map((item) => item.table)],
  );
  const present = new Map(existing.rows.map((row) => [row.name, row.present]));
  const missing = expected.filter((item) => !present.get(item.table));
  if (missing.length > 0) {
    results.push({
      section, status: "error",
      title: `Faltan ${missing.length} tabla(s) en la base de datos.`,
      detail: missing.map((item) => `· ${item.table} (de ${item.file})`).join("\n"),
      fix: applyFix,
    });
    return false;
  }
  results.push({ section, status: "ok", title: `Las ${expected.length} tablas esperadas existen.` });
  return true;
}

// ---------------------------------------------------------------------------
// Usuarios

async function checkUsers(client: pg.Client, env: NodeJS.ProcessEnv, results: CheckResult[]): Promise<void> {
  const section = "Usuarios y sesiones" as const;
  const stats = await client.query<{ users: string; sessions: string; orphans: string; orphan_ids: string[] | null }>(`
    SELECT
      (SELECT count(*) FROM private.app_users WHERE is_active) AS users,
      (SELECT count(*) FROM private.user_sessions WHERE revoked_at IS NULL AND expires_at > now()) AS sessions,
      (SELECT count(*) FROM public.companies c WHERE NOT EXISTS (
         SELECT 1 FROM private.company_memberships m WHERE m.company_id = c.id AND m.role = 'OWNER')) AS orphans,
      (SELECT array_agg(id::text) FROM (SELECT c.id FROM public.companies c WHERE NOT EXISTS (
         SELECT 1 FROM private.company_memberships m WHERE m.company_id = c.id AND m.role = 'OWNER') ORDER BY c.id LIMIT 5) t) AS orphan_ids`);
  const row = stats.rows[0];
  const users = Number(row.users);
  if (users === 0) {
    const signup = env.API_ALLOW_SIGNUP?.trim() === "true";
    results.push({
      section, status: "warn",
      title: "Todavía no hay usuarios: nadie puede iniciar sesión.",
      fix: signup
        ? ["Con la API encendida, crea tu cuenta con `POST /api/auth/register` y luego inicia sesión con `POST /api/auth/login`."]
        : ["Crea tu cuenta: `npm run user:create -- --email tu@correo.pe --name \"Tu Nombre\"`."],
    });
  } else {
    results.push({ section, status: "ok", title: `${users} usuario(s) activo(s), ${Number(row.sessions)} sesión(es) abierta(s).` });
  }
  const orphans = Number(row.orphans);
  if (orphans > 0) {
    results.push({
      section, status: "warn",
      title: `${orphans} empresa(s) sin titular: nadie puede verlas por la API.`,
      detail: (row.orphan_ids ?? []).map((id) => `· ${id}`).join("\n") + (orphans > 5 ? "\n· ..." : ""),
      fix: ["Asigna un titular a cada una: `npm run user:create -- --email tu@correo.pe --name \"Tu Nombre\" --owner-of <id>`."],
    });
  }
}

// ---------------------------------------------------------------------------
// Credenciales por empresa

const KEYGEN_FIX = "Genera una clave con `npm run credentials:keygen`, copia la línea a tu .env y guárdala también en un gestor de contraseñas.";

function checkCredentialKey(env: NodeJS.ProcessEnv, production: boolean, results: CheckResult[]): void {
  const section = "Credenciales" as const;
  const config = parseCredentialKeyRing(env);
  if (!config.ok) {
    results.push({ section, status: "error", title: config.message, detail: "La API no arranca con este valor.", fix: [KEYGEN_FIX] });
    return;
  }
  if (!config.ring) {
    results.push(production
      ? { section, status: "error", title: "Falta CREDENTIALS_MASTER_KEY en producción.", detail: "La API no arranca: no podría guardar ni usar certificados ni Claves SOL.", fix: [KEYGEN_FIX] }
      : { section, status: "warn", title: "CREDENTIALS_MASTER_KEY no está configurada.", detail: "La API arranca, pero no podrá guardar certificados ni Claves SOL por empresa.", fix: [KEYGEN_FIX] });
    return;
  }
  const previous = config.ring.keyIds().filter((id) => id !== config.ring!.activeKeyId);
  results.push({
    section, status: "ok",
    title: `Clave maestra de credenciales configurada (ID ${config.ring.activeKeyId}).`,
    detail: previous.length ? `Claves anteriores solo para descifrar: ${previous.join(", ")}.` : undefined,
  });
}

function checkSireTxtConfiguration(env: NodeJS.ProcessEnv, results: CheckResult[]): void {
  const section = "Configuración" as const;
  const trailing = parseSireTrailingSeparator(env.SIRE_TXT_TRAILING_SEPARATOR);
  const fields = parseSireRceFieldCount(env.SIRE_RCE_FIELD_COUNT);
  if (!trailing.ok) results.push({ section, status: "error", title: trailing.message, detail: "La API no arranca con este valor.", fix: ["Usa `SIRE_TXT_TRAILING_SEPARATOR=false` (por defecto) o `true`."] });
  if (!fields.ok) results.push({ section, status: "error", title: fields.message, detail: "La API no arranca con este valor.", fix: ["Usa `SIRE_RCE_FIELD_COUNT=41` (por defecto, con los campos 38 a 41 vacíos) o `37`."] });
  if (trailing.ok && fields.ok) {
    results.push({
      section, status: "ok",
      title: `TXT de SIRE: ${trailing.value ? "con" : "sin"} palote final; RCE con ${fields.value} campos.`,
    });
  }
}

function checkQueueConfiguration(env: NodeJS.ProcessEnv, results: CheckResult[]): void {
  const section = "Cola SUNAT" as const;
  const inProcess = parseFlag("SUNAT_QUEUE_WORKER", env.SUNAT_QUEUE_WORKER);
  if (!inProcess.ok) {
    results.push({ section, status: "error", title: inProcess.message, detail: "La API no arranca con este valor.", fix: ["Usa `SUNAT_QUEUE_WORKER=true` para correr la cola dentro de la API, o `false` si usas `npm run worker`."] });
  }
  for (const parsed of [parseQueueIntervalSeconds(env.SUNAT_QUEUE_INTERVAL_SECONDS), parseQueueMaxAttempts(env.SUNAT_QUEUE_MAX_ATTEMPTS)]) {
    if (!parsed.ok) results.push({ section, status: "error", title: parsed.message, detail: "La API y el trabajador no arrancan con este valor.", fix: ["Escribe solo el número, sin letras ni espacios."] });
  }
  if (inProcess.ok) {
    const value = env.SUNAT_QUEUE_WORKER?.trim() ? inProcess.value : env.NODE_ENV !== "production";
    results.push({
      section, status: "ok",
      title: value
        ? "La cola SUNAT corre dentro de la API (SUNAT_QUEUE_WORKER=true)."
        : "La cola SUNAT se ejecuta aparte con `npm run worker`.",
    });
  }
}

async function checkQueue(client: pg.Client, env: NodeJS.ProcessEnv, results: CheckResult[]): Promise<void> {
  const section = "Cola SUNAT" as const;
  const exists = await client.query<{ present: boolean }>(`SELECT to_regclass('private.sunat_jobs') IS NOT NULL AS present`);
  if (!exists.rows[0]?.present) return;
  const { rows } = await client.query<{ failed: string; overdue: string; stuck: string }>(
    `SELECT count(*) FILTER (WHERE status = 'FAILED')::text AS failed,
            count(*) FILTER (WHERE status = 'PENDING' AND run_at < now() - interval '10 minutes')::text AS overdue,
            count(*) FILTER (WHERE status = 'RUNNING' AND locked_until < now())::text AS stuck
       FROM private.sunat_jobs`,
  );
  const failed = Number(rows[0]?.failed ?? 0);
  const overdue = Number(rows[0]?.overdue ?? 0);
  const stuck = Number(rows[0]?.stuck ?? 0);
  if (overdue + stuck > 0) {
    results.push({
      section, status: "warn",
      title: `${overdue + stuck} trabajo(s) de la cola llevan más de 10 minutos esperando.`,
      detail: "Parece que no hay ningún trabajador de la cola en marcha.",
      fix: ["Ejecuta `npm run worker` en otra terminal, o pon `SUNAT_QUEUE_WORKER=true` y reinicia la API."],
    });
  }
  if (failed > 0) {
    results.push({
      section, status: "warn",
      title: `${failed} trabajo(s) de la cola fallaron y esperan revisión.`,
      fix: ["Revísalos con `GET /api/companies/:id/sunat/jobs?status=FAILED` y, tras corregir la causa, usa `POST .../sunat/jobs/:jobId/retry`."],
    });
  }
  if (overdue + stuck === 0 && failed === 0) {
    results.push({ section, status: "ok", title: "La cola SUNAT no tiene trabajos atrasados ni fallidos." });
  }
  if (env.SUNAT_SEND_ENABLED !== "true") {
    results.push({ section, status: "info", title: "SUNAT_SEND_ENABLED no está activado: la cola no enviará nada a SUNAT." });
  }
}

async function checkStoredCredentials(client: pg.Client, env: NodeJS.ProcessEnv, results: CheckResult[]): Promise<void> {
  const section = "Credenciales" as const;
  const exists = await client.query<{ present: boolean }>(`SELECT to_regclass('private.company_credentials') IS NOT NULL AS present`);
  if (!exists.rows[0]?.present) return;
  const rows = await client.query<{ key_id: string; total: string }>(
    `SELECT key_id, count(*)::text AS total FROM private.company_credentials GROUP BY key_id ORDER BY key_id`,
  );
  const total = rows.rows.reduce((sum, row) => sum + Number(row.total), 0);
  if (total === 0) {
    results.push({ section, status: "info", title: "Ninguna empresa tiene certificado ni Clave SOL guardados todavía." });
    return;
  }
  const config = parseCredentialKeyRing(env);
  const ring = config.ok ? config.ring : null;
  const known = new Set(ring?.keyIds() ?? []);
  const unknown = rows.rows.filter((row) => !known.has(row.key_id));
  const old = rows.rows.filter((row) => known.has(row.key_id) && row.key_id !== ring?.activeKeyId);
  if (unknown.length > 0) {
    results.push({
      section, status: "error",
      title: `${unknown.reduce((s, r) => s + Number(r.total), 0)} credencial(es) cifradas con claves que este servidor no tiene (${unknown.map((r) => r.key_id).join(", ")}).`,
      detail: "No se podrán usar para firmar ni enviar a SUNAT.",
      fix: [
        "Si cambiaste la clave, pon la anterior en `CREDENTIALS_PREVIOUS_KEYS=id:clave` y ejecuta `npm run credentials:rotate`.",
        "Si la clave se perdió, vuelve a subir el certificado y la Clave SOL de esas empresas.",
      ],
    });
  }
  if (old.length > 0) {
    results.push({
      section, status: "warn",
      title: `${old.reduce((s, r) => s + Number(r.total), 0)} credencial(es) siguen cifradas con una clave anterior (${old.map((r) => r.key_id).join(", ")}).`,
      fix: ["Ejecuta `npm run credentials:rotate` y luego quita esa clave de CREDENTIALS_PREVIOUS_KEYS."],
    });
  }
  if (unknown.length === 0 && old.length === 0) {
    results.push({ section, status: "ok", title: `${total} credencial(es) guardadas, todas cifradas con la clave activa.` });
  }
  const expiring = await client.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM private.company_credentials
     WHERE kind = 'CERTIFICATE' AND (metadata->>'validTo')::timestamptz < now() + interval '30 days'`,
  );
  const soon = Number(expiring.rows[0]?.total ?? 0);
  if (soon > 0) {
    results.push({ section, status: "warn", title: `${soon} certificado(s) vencidos o por vencer en menos de 30 días.`, fix: ["Revisa `GET /api/companies/:id/credentials` y sube el certificado renovado."] });
  }
}

// ---------------------------------------------------------------------------
// Reporte

const ICONS: Record<CheckStatus, string> = { ok: "✔", warn: "⚠", error: "✖", info: "·" };

const SECTION_ORDER: CheckResult["section"][] = ["Archivo .env", "Configuración", "Base de datos", "Migraciones", "Usuarios y sesiones", "Credenciales"];

export function formatReport(results: CheckResult[]): string {
  const lines: string[] = ["", "Diagnóstico de AY Sunat", ""];
  let currentSection = "";
  const ordered = [...results].sort((a, b) => SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section));
  for (const result of ordered) {
    if (result.section !== currentSection) {
      currentSection = result.section;
      lines.push(currentSection);
    }
    lines.push(`  ${ICONS[result.status]} ${result.title}`);
    for (const detailLine of result.detail?.split("\n") ?? []) lines.push(`      ${detailLine}`);
    if (result.fix?.length) {
      lines.push("      Cómo corregirlo:");
      result.fix.forEach((step, index) => lines.push(`        ${index + 1}. ${step}`));
    }
  }
  const errors = results.filter((result) => result.status === "error").length;
  const warnings = results.filter((result) => result.status === "warn").length;
  lines.push("");
  lines.push(errors === 0 && warnings === 0
    ? "Todo en orden. Puedes iniciar la API con `npm run api:dev`."
    : `${errors} error(es), ${warnings} advertencia(s).${errors > 0 ? " Corrige los errores y vuelve a ejecutar `npm run doctor`." : ""}`);
  lines.push("");
  return lines.join("\n");
}
