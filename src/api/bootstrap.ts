import { readFileSync } from "node:fs";
import { createPersistence, type Persistence } from "../database/persistence.js";
import { loadCertificateFromPfx } from "../modules/signing/certificate.service.js";
import type { CertificateData } from "../modules/signing/types.js";
import { parseCredentialKeyRing } from "../modules/credentials/key-config.js";
import { createApiServices, type ApiServices } from "./app-services.js";
import {
  parseFlag,
  parseQueueIntervalSeconds,
  parseQueueMaxAttempts,
  parseSessionTtlHours,
  parseSireRceFieldCount,
  parseSireTrailingSeparator,
  type Parsed,
} from "./config.js";

/** Configuración inválida: el proceso no arranca y sugiere `npm run doctor`. */
export function required<T>(result: Parsed<T>): T {
  if (!result.ok) throw new Error(`${result.message} Ejecuta \`npm run doctor\` para revisar la configuración.`);
  return result.value;
}

export interface Runtime {
  persistence: Persistence;
  services: ApiServices;
  production: boolean;
  sunatEnvironment: "beta" | "production";
  queue: { inProcess: boolean; intervalMs: number };
}

function loadServerCertificate(): CertificateData | undefined {
  const certPath = process.env.SUNAT_CERT_PATH;
  if (!certPath) return undefined;
  return loadCertificateFromPfx(readFileSync(certPath), process.env.SUNAT_CERT_PASSWORD ?? "");
}

/** Lee el entorno y arma persistencia y servicios. Lo comparten la API y el trabajador de la cola. */
export function createRuntimeFromEnv(processName: string): Runtime {
  const production = process.env.NODE_ENV === "production";
  const sunatEnvironment = process.env.SUNAT_ENVIRONMENT === "production" ? "production" : "beta";
  const sessionHours = required(parseSessionTtlHours(process.env.API_SESSION_TTL_HOURS));
  const allowSignup = required(parseFlag("API_ALLOW_SIGNUP", process.env.API_ALLOW_SIGNUP));
  // Sin definir: dentro de la API en desarrollo; en producción, aparte con `npm run worker`.
  const inProcess = process.env.SUNAT_QUEUE_WORKER?.trim()
    ? required(parseFlag("SUNAT_QUEUE_WORKER", process.env.SUNAT_QUEUE_WORKER))
    : !production;
  const intervalSeconds = required(parseQueueIntervalSeconds(process.env.SUNAT_QUEUE_INTERVAL_SECONDS));
  const maxAttempts = required(parseQueueMaxAttempts(process.env.SUNAT_QUEUE_MAX_ATTEMPTS));
  const sireTxt = {
    trailingSeparator: required(parseSireTrailingSeparator(process.env.SIRE_TXT_TRAILING_SEPARATOR)),
    rceFieldCount: required(parseSireRceFieldCount(process.env.SIRE_RCE_FIELD_COUNT)),
  };
  const keyRing = parseCredentialKeyRing(process.env);
  if (!keyRing.ok) throw new Error(`${keyRing.message} Ejecuta \`npm run doctor\` para revisar la configuración.`);
  if (production && !keyRing.ring) {
    throw new Error("CREDENTIALS_MASTER_KEY es obligatoria en producción: sin ella no se pueden guardar ni usar certificados ni Claves SOL. Genera una con `npm run credentials:keygen`.");
  }
  if (!keyRing.ring) {
    process.stderr.write(`[${processName}] CREDENTIALS_MASTER_KEY no está configurada: no se podrán guardar certificados ni Claves SOL por empresa.\n`);
  }

  // Lanza error en producción si falta DATABASE_URL: nunca arranca con datos en memoria.
  const persistence = createPersistence({ databaseUrl: process.env.DATABASE_URL });
  const services = createApiServices(
    persistence,
    {
      sunatSendEnabled: process.env.SUNAT_SEND_ENABLED === "true",
      sunatEnvironment,
      certificate: loadServerCertificate(),
      requireCertificate: production,
      queuePolicy: { maxAttempts },
    },
    { allowSignup, sessionTtlMs: sessionHours * 60 * 60 * 1000 },
    { credentialKeyRing: keyRing.ring },
    { sireTxt },
  );
  return { persistence, services, production, sunatEnvironment, queue: { inProcess, intervalMs: intervalSeconds * 1000 } };
}

export const consoleQueueLogger = {
  info: (message: string) => process.stdout.write(`${message}\n`),
  error: (message: string, error?: unknown) => console.error(message, error instanceof Error ? error.message : error ?? ""),
};
