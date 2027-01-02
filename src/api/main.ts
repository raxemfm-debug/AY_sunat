import { AnnualCloseApplication } from "./accounting/annual-close.application.js";
import { MemoryAnnualCloseRepository } from "./accounting/memory-annual-close.repository.js";
import { PostgresAnnualCloseRepository } from "./accounting/postgres-annual-close.repository.js";
import { MemoryAccountingLedgerRepository } from "../database/repositories/accounting-ledger.repository.js";
import { consoleQueueLogger, createRuntimeFromEnv, required } from "./bootstrap.js";
import { createApiServer } from "./http-server.js";
import { parsePort } from "./config.js";
import { createStaticUi } from "./http/static-ui.js";
import { resolve } from "node:path";

const host = process.env.API_HOST ?? "127.0.0.1";
const port = required(parsePort(process.env.API_PORT));
const { persistence, services, sunatEnvironment, queue } = createRuntimeFromEnv("api");

if (process.env.API_BEARER_TOKEN) {
  process.stderr.write("[api] API_BEARER_TOKEN ya no se usa: la API exige inicio de sesión por usuario. Quítalo de .env.\n");
}

// En memoria, el cierre anual trabaja sobre el mismo libro que el resto de la contabilidad.
const annualCloseRepository = persistence.pool
  ? new PostgresAnnualCloseRepository(persistence.pool)
  : persistence.ledger instanceof MemoryAccountingLedgerRepository
    ? persistence.ledger
    : new MemoryAnnualCloseRepository();
const server = createApiServer({
  application: new AnnualCloseApplication(annualCloseRepository),
  services,
  host,
  // Interfaz web en http://host:puerto/. UI_ENABLED=false la apaga; UI_DIR cambia la carpeta.
  ui: process.env.UI_ENABLED === "false" ? undefined : createStaticUi({ rootDir: resolve(process.env.UI_DIR ?? "src/ui") }),
});

// Limpieza periódica de sesiones vencidas o revocadas.
const purgeTimer = setInterval(() => {
  services.sessions.purgeExpired().catch((error) => console.error("[api] limpieza de sesiones", error));
  services.loginThrottle.purgeExpired().catch((error) => console.error("[api] limpieza de intentos", error));
}, 60 * 60 * 1000);
purgeTimer.unref();

// Con almacenamiento en memoria la cola solo existe en este proceso: el trabajador va aquí sí o sí.
const worker = queue.inProcess || persistence.kind === "memory"
  ? services.createSunatWorker({ intervalMs: queue.intervalMs, logger: consoleQueueLogger })
  : null;

server.listen(port, host, () => {
  const storage = persistence.kind === "postgres" ? "PostgreSQL" : "memoria (solo desarrollo)";
  const sunat = services.emissionSettings.sunatSendEnabled ? `envío SUNAT ${sunatEnvironment}` : "envío SUNAT desactivado";
  const signup = services.authSettings.allowSignup ? "registro libre activado" : "registro libre desactivado";
  const cola = worker ? "cola SUNAT en este proceso" : "cola SUNAT con `npm run worker`";
  const ui = process.env.UI_ENABLED === "false" ? "interfaz web desactivada" : `interfaz web en http://${host}:${port}/`;
  process.stdout.write(`API local disponible en http://${host}:${port} · ${ui} · ${storage} · ${sunat} · ${signup} · ${cola}\n`);
  worker?.start();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void (worker?.stop() ?? Promise.resolve()).finally(() => server.close(() => {
      void persistence.close().finally(() => process.exit(0));
    }));
  });
}
