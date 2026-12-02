/**
 * Diagnóstico de la configuración local:
 *   npm run doctor            reporte legible
 *   npm run doctor -- --json  resultado en JSON
 * Revisa .env, DATABASE_URL, migraciones y configuración de sesiones; nunca modifica nada.
 * Sale con código 1 si encuentra errores.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { formatReport, loadEnvFile, runDoctor } from "../diagnostics/doctor.js";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { json: { type: "boolean", default: false } } });
  const root = process.cwd();
  const envFile = loadEnvFile(path.join(root, ".env"), process.env);
  const results = await runDoctor({ env: process.env, envFile, migrationsDir: path.join(root, "supabase", "migrations") });
  process.stdout.write(values.json ? `${JSON.stringify(results, null, 2)}\n` : formatReport(results));
  process.exitCode = results.some((result) => result.status === "error") ? 1 : 0;
}

main().catch((error) => {
  process.stderr.write(`No se pudo completar el diagnóstico: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
