/**
 * Trabajador de la cola SUNAT: envía comprobantes y lotes, reintenta y consulta tickets.
 *   npm run worker
 * Se pueden correr varios a la vez contra la misma base de datos.
 */
import { consoleQueueLogger, createRuntimeFromEnv } from "./bootstrap.js";

const { persistence, services, sunatEnvironment, queue } = createRuntimeFromEnv("worker");

if (persistence.kind !== "postgres") {
  process.stderr.write("[worker] Sin DATABASE_URL la cola vive en la memoria de la API: activa la cola dentro de la API o configura PostgreSQL.\n");
  process.exit(1);
}

const worker = services.createSunatWorker({ intervalMs: queue.intervalMs, logger: consoleQueueLogger });
const sunat = services.emissionSettings.sunatSendEnabled ? `envío SUNAT ${sunatEnvironment}` : "envío SUNAT desactivado (los trabajos fallarán con SUNAT_SEND_DISABLED)";
process.stdout.write(`Cola SUNAT en marcha (${worker.workerId}) · ${sunat} · revisa cada ${queue.intervalMs / 1000} s\n`);
worker.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    process.stdout.write("Deteniendo la cola: se termina el trabajo en curso…\n");
    void worker.stop().finally(() => persistence.close().finally(() => process.exit(0)));
  });
}
