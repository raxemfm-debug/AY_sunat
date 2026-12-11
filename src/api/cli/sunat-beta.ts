/**
 * Set de pruebas contra el servicio beta de SUNAT (factura, crédito, USD, boleta, notas de crédito, RC y RA).
 * Uso: npm run sunat:beta -- --ruc 10XXXXXXXXX [--casos FACTURA_CONTADO,BOLETA_DNI] [--salida homologation-output]
 *
 * Siempre usa beta con [RUC]MODDATOS: no lee la Clave SOL, no toca la base de datos y no envía nada a producción.
 * Si SUNAT_CERT_PATH está configurado firma con ese certificado; si no, con uno autofirmado (beta lo admite).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadCertificateFromPfx } from "../../modules/signing/certificate.service.js";
import type { CertificateData } from "../../modules/signing/types.js";
import {
  HOMOLOGATION_CASES,
  formatHomologationReport,
  runHomologation,
  type HomologationCaseId,
} from "../../modules/homologation/index.js";

const LABEL = { ACEPTADO: "OK      ", OBSERVADO: "OBSERV. ", RECHAZADO: "RECHAZO ", ERROR: "ERROR   " } as const;

function fail(message: string): never {
  process.stderr.write(`\n${message}\n`);
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    ruc: { type: "string" },
    casos: { type: "string" },
    salida: { type: "string", default: "homologation-output" },
    "razon-social": { type: "string" },
    ayuda: { type: "boolean", short: "h" },
  },
  allowPositionals: false,
});

if (values.ayuda) {
  process.stdout.write(
    `Uso: npm run sunat:beta -- --ruc <RUC> [--casos A,B] [--salida carpeta] [--razon-social "NOMBRE"]\n\nCasos:\n${HOMOLOGATION_CASES.map((c) => `  ${c.id.padEnd(16)} ${c.title}`).join("\n")}\n`,
  );
  process.exit(0);
}

const ruc = (values.ruc ?? process.env.SUNAT_BETA_RUC ?? "").trim();
if (!ruc) fail("Indica el RUC del emisor: npm run sunat:beta -- --ruc 10XXXXXXXXX (o SUNAT_BETA_RUC en .env).");

let cases: HomologationCaseId[] | undefined;
if (values.casos) {
  const known = new Set(HOMOLOGATION_CASES.map((c) => c.id));
  cases = values.casos.split(",").map((c) => c.trim().toUpperCase()) as HomologationCaseId[];
  const unknown = cases.filter((c) => !known.has(c));
  if (unknown.length) fail(`Casos desconocidos: ${unknown.join(", ")}. Usa --ayuda para ver la lista.`);
}

let certificate: CertificateData | undefined;
if (process.env.SUNAT_CERT_PATH) {
  try {
    certificate = loadCertificateFromPfx(readFileSync(process.env.SUNAT_CERT_PATH), process.env.SUNAT_CERT_PASSWORD ?? "");
  } catch (error) {
    fail(`No se pudo leer el certificado de SUNAT_CERT_PATH: ${(error as Error).message}`);
  }
}

if (process.env.SUNAT_ENVIRONMENT === "production") {
  process.stderr.write("Aviso: SUNAT_ENVIRONMENT=production se ignora aquí; este comando solo usa el servicio beta.\n");
}

process.stdout.write(`Pruebas en SUNAT beta para el RUC ${ruc} (${certificate ? "certificado de SUNAT_CERT_PATH" : "certificado autofirmado"})\n\n`);

const report = await runHomologation({
  ruc,
  legalName: values["razon-social"],
  certificate,
  cases,
  onProgress: (r) => {
    process.stdout.write(`${LABEL[r.outcome]} ${r.title.padEnd(56)} ${(r.document ?? "").padEnd(16)} ${r.code ?? ""}\n`);
    if (r.outcome !== "ACEPTADO") process.stdout.write(`         ${[r.message, ...r.notes].join(" · ")}\n`);
  },
}).catch((error: Error) => fail(error.message));

const stamp = report.startedAt.replace(/[:.]/g, "-");
const outDir = resolve(values.salida!, `${report.ruc}-${stamp}`);
mkdirSync(outDir, { recursive: true });
for (const result of report.results) {
  for (const file of result.files) writeFileSync(join(outDir, file.name), file.content);
}
const { results, ...rest } = report;
writeFileSync(
  join(outDir, "informe.json"),
  JSON.stringify({ ...rest, results: results.map(({ files, ...r }) => ({ ...r, files: files.map((f) => f.name) })) }, null, 2),
);
writeFileSync(join(outDir, "informe.md"), formatHomologationReport(report));

const s = report.summary;
process.stdout.write(
  `\n${report.passed ? "Sin rechazos ni errores." : "Hay casos por corregir."} Aceptados ${s.ACEPTADO}, observados ${s.OBSERVADO}, rechazados ${s.RECHAZADO}, errores ${s.ERROR}.\nXML, ZIP, CDR e informe en: ${outDir}\n`,
);
process.exit(report.passed ? 0 : 1);
