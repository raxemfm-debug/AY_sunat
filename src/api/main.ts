import { readFileSync } from "node:fs";
import { createPersistence } from "../database/persistence.js";
import { loadCertificateFromPfx } from "../modules/signing/certificate.service.js";
import type { CertificateData } from "../modules/signing/types.js";
import { AnnualCloseApplication } from "./accounting/annual-close.application.js";
import { MemoryAnnualCloseRepository } from "./accounting/memory-annual-close.repository.js";
import { PostgresAnnualCloseRepository } from "./accounting/postgres-annual-close.repository.js";
import { createApiServices } from "./app-services.js";
import { createApiServer } from "./http-server.js";
import { parseFlag, parsePort, parseSessionTtlHours, type Parsed } from "./config.js";
import { parseCredentialKeyRing } from "../modules/credentials/key-config.js";

function required<T>(result: Parsed<T>): T {
  if (!result.ok) throw new Error(`${result.message} Ejecuta \`npm run doctor\` para revisar la configuración.`);
  return result.value;
}

const host = process.env.API_HOST ?? "127.0.0.1";
const port = required(parsePort(process.env.API_PORT));
const production = process.env.NODE_ENV === "production";

// Lanza error en producción si falta DATABASE_URL: nunca arranca con datos en memoria.
const persistence = createPersistence({ databaseUrl: process.env.DATABASE_URL });

function loadServerCertificate(): CertificateData | undefined {
  const certPath = process.env.SUNAT_CERT_PATH;
  if (!certPath) return undefined;
  return loadCertificateFromPfx(readFileSync(certPath), process.env.SUNAT_CERT_PASSWORD ?? "");
}

const sunatEnvironment = process.env.SUNAT_ENVIRONMENT === "production" ? "production" : "beta";
const sessionHours = required(parseSessionTtlHours(process.env.API_SESSION_TTL_HOURS));
const allowSignup = required(parseFlag("API_ALLOW_SIGNUP", process.env.API_ALLOW_SIGNUP));
const keyRing = parseCredentialKeyRing(process.env);
if (!keyRing.ok) throw new Error(`${keyRing.message} Ejecuta \`npm run doctor\` para revisar la configuración.`);
if (production && !keyRing.ring) {
  throw new Error("CREDENTIALS_MASTER_KEY es obligatoria en producción: sin ella no se pueden guardar ni usar certificados ni Claves SOL. Genera una con `npm run credentials:keygen`.");
}
if (!keyRing.ring) {
  process.stderr.write("[api] CREDENTIALS_MASTER_KEY no está configurada: no se podrán guardar certificados ni Claves SOL por empresa.\n");
}
if (process.env.API_BEARER_TOKEN) {
  process.stderr.write("[api] API_BEARER_TOKEN ya no se usa: la API exige inicio de sesión por usuario. Quítalo de .env.\n");
}

const services = createApiServices(
  persistence,
  {
    sunatSendEnabled: process.env.SUNAT_SEND_ENABLED === "true",
    sunatEnvironment,
    certificate: loadServerCertificate(),
    requireCertificate: production,
  },
  {
    allowSignup,
    sessionTtlMs: sessionHours * 60 * 60 * 1000,
  },
  { credentialKeyRing: keyRing.ring },
);

const annualCloseRepository = persistence.pool
  ? new PostgresAnnualCloseRepository(persistence.pool)
  : new MemoryAnnualCloseRepository();
const server = createApiServer({
  application: new AnnualCloseApplication(annualCloseRepository),
  services,
  host,
});

// Limpieza periódica de sesiones vencidas o revocadas.
const purgeTimer = setInterval(() => {
  services.sessions.purgeExpired().catch((error) => console.error("[api] limpieza de sesiones", error));
  services.loginThrottle.purgeExpired().catch((error) => console.error("[api] limpieza de intentos", error));
}, 60 * 60 * 1000);
purgeTimer.unref();

server.listen(port, host, () => {
  const storage = persistence.kind === "postgres" ? "PostgreSQL" : "memoria (solo desarrollo)";
  const sunat = services.emissionSettings.sunatSendEnabled ? `envío SUNAT ${sunatEnvironment}` : "envío SUNAT desactivado";
  const signup = services.authSettings.allowSignup ? "registro libre activado" : "registro libre desactivado";
  process.stdout.write(`API local disponible en http://${host}:${port} · ${storage} · ${sunat} · ${signup}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => {
    void persistence.close().finally(() => process.exit(0));
  }));
}
