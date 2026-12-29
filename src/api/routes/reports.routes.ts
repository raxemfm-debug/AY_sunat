import type { ApiServices } from "../app-services.js";
import { requireCompanyAccess } from "../http/access.js";
import { ApiError, requirePeriod, sendFile, sendJson } from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import { roleHasPermission } from "../../modules/auth/permissions.js";
import {
  ARCHIVE_KINDS,
  BATCH_FILE_KINDS,
  CPE_FILE_KINDS,
  journalToCsv,
  ledgerToCsv,
  PURCHASES_CSV_COLUMNS,
  SIRE_BOOKS,
  SALES_CSV_COLUMNS,
  toCsv,
  trialBalanceToCsv,
  type ArchiveKind,
  type Pdt621Overrides,
} from "../../modules/reports/index.js";
import type { SireTxtOptions } from "../../modules/sire/txt-format.js";

const CSV = "text/csv; charset=utf-8";

function format<T extends string>(value: string | null, allowed: readonly T[]): T {
  if (value === null || value === "") return allowed[0];
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ApiError(400, "INVALID_INPUT", `format debe ser uno de: ${allowed.join(", ")}.`);
  }
  return value as T;
}

function choice<T extends string>(value: string, allowed: readonly T[], field: string): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ApiError(400, "INVALID_INPUT", `${field} debe ser uno de: ${allowed.join(", ")}.`);
  }
  return value as T;
}

const AMOUNT = /^\d{1,13}(\.\d{1,2})?$/;
const COEFFICIENT = /^(0(\.\d{1,6})?|1(\.0{1,6})?)$/;

function pdtOverrides(query: URLSearchParams): Pdt621Overrides {
  const out: Pdt621Overrides = {};
  const amounts = ["accumulatedNetRevenueBeforePeriod", "previousIgvCreditBalance", "previousIncomeTaxCreditBalance", "igvPerceptions", "igvRetentions"] as const;
  for (const key of amounts) {
    const value = query.get(key);
    if (value === null || value === "") continue;
    if (!AMOUNT.test(value)) throw new ApiError(400, "INVALID_INPUT", `${key} debe ser un importe positivo con hasta 2 decimales.`);
    out[key] = value;
  }
  for (const key of ["incomeTaxCoefficient", "prorrataCoefficient"] as const) {
    const value = query.get(key);
    if (value === null || value === "") continue;
    if (!COEFFICIENT.test(value)) throw new ApiError(400, "INVALID_INPUT", `${key} debe estar entre 0 y 1 (hasta 6 decimales).`);
    out[key] = value;
  }
  const pdt625 = query.get("coefficientFromPdt625");
  if (pdt625 !== null && pdt625 !== "") {
    if (pdt625 !== "true" && pdt625 !== "false") throw new ApiError(400, "INVALID_INPUT", "coefficientFromPdt625 debe ser true o false.");
    out.coefficientFromPdt625 = pdt625 === "true";
  }
  return out;
}

/** Ajustes del TXT de SIRE para una descarga: `trailingSeparator=true|false`, `rceFields=37|41`. */
function sireTxtOverrides(query: URLSearchParams, allowRceFields: boolean): Partial<SireTxtOptions> {
  const out: Partial<SireTxtOptions> = {};
  const trailing = query.get("trailingSeparator");
  if (trailing !== null && trailing !== "") {
    if (trailing !== "true" && trailing !== "false") throw new ApiError(400, "INVALID_INPUT", "trailingSeparator debe ser true o false.");
    out.trailingSeparator = trailing === "true";
  }
  const fields = query.get("rceFields");
  if (fields !== null && fields !== "") {
    if (!allowRceFields) throw new ApiError(400, "INVALID_INPUT", "rceFields solo aplica al RCE (format=rce).");
    if (fields !== "37" && fields !== "41") throw new ApiError(400, "INVALID_INPUT", "rceFields debe ser 37 o 41.");
    out.rceFieldCount = Number(fields) as SireTxtOptions["rceFieldCount"];
  }
  return out;
}

/**
 * Reportes del período y descargas de archivos. Cada ruta exige el mismo permiso de lectura
 * que el dato que muestra; un comprobante o lote de otra empresa responde 404.
 */
export function registerReportRoutes(router: Router, services: ApiServices): void {
  const { reports, accounting } = services;
  const base = "/api/companies/:companyId";

  // ---- Registros de ventas y compras ----
  router.on("GET", `${base}/reports/sales`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const period = requirePeriod(query.get("period"));
    const as = format(query.get("format"), ["json", "csv", "rvie"] as const);
    if (as === "rvie") return sendFile(response, await reports.rvieFile(company, period, sireTxtOverrides(query, false)));
    const register = await reports.salesRegister(company, period);
    if (as === "csv") return sendFile(response, { body: toCsv(register.rows, SALES_CSV_COLUMNS), contentType: CSV, fileName: `${company.ruc}-ventas-${period}.csv` });
    sendJson(response, 200, register);
  });

  router.on("GET", `${base}/reports/purchases`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "purchases:read");
    const period = requirePeriod(query.get("period"));
    const as = format(query.get("format"), ["json", "csv", "rce"] as const);
    if (as === "rce") return sendFile(response, await reports.rceFile(company, period, sireTxtOverrides(query, true)));
    const register = await reports.purchaseRegister(company, period);
    if (as === "csv") return sendFile(response, { body: toCsv(register.rows, PURCHASES_CSV_COLUMNS), contentType: CSV, fileName: `${company.ruc}-compras-${period}.csv` });
    sendJson(response, 200, register);
  });

  // ---- Revisión del TXT de SIRE antes de descargarlo ----
  router.on("GET", `${base}/reports/sire`, async ({ response, params, query, user }) => {
    const book = choice(query.get("book") ?? "", SIRE_BOOKS, "book");
    const { company } = await requireCompanyAccess(services, user, params.companyId, book === "rvie" ? "cpe:read" : "purchases:read");
    const period = requirePeriod(query.get("period"));
    sendJson(response, 200, await reports.sirePreview(company, book, period, sireTxtOverrides(query, book === "rce")));
  });

  // ---- Preliquidación 621 (usa ventas y compras: la ve quien lleva la contabilidad) ----
  router.on("GET", `${base}/reports/pdt621`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "accounting:read");
    const period = requirePeriod(query.get("period"));
    const as = format(query.get("format"), ["json", "csv"] as const);
    const result = await reports.pdt621(company, period, pdtOverrides(query));
    if (as === "csv") {
      const rows = Object.entries(result.casillas).map(([casilla, importe]) => ({ casilla, importe }));
      const body = toCsv(rows, [
        { header: "Casilla", value: (r) => r.casilla },
        { header: "Importe", value: (r) => r.importe, numeric: true },
      ]);
      return sendFile(response, { body, contentType: CSV, fileName: `${company.ruc}-preliquidacion-621-${period}.csv` });
    }
    sendJson(response, 200, result);
  });

  // ---- Libros contables en CSV ----
  router.on("GET", `${base}/reports/journal`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "accounting:read");
    const period = requirePeriod(query.get("period"));
    const entries = await accounting.getJournalEntries(company.id, period);
    sendFile(response, { body: journalToCsv(entries), contentType: CSV, fileName: `${company.ruc}-libro-diario-${period}.csv` });
  });

  router.on("GET", `${base}/reports/general-ledger`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "accounting:read");
    const period = requirePeriod(query.get("period"));
    const ledger = await accounting.generateGeneralLedger(company.id, period);
    sendFile(response, { body: ledgerToCsv(ledger), contentType: CSV, fileName: `${company.ruc}-libro-mayor-${period}.csv` });
  });

  router.on("GET", `${base}/reports/trial-balance`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "accounting:read");
    const period = requirePeriod(query.get("period"));
    const balance = await accounting.generateTrialBalance(company.id, period);
    sendFile(response, { body: trialBalanceToCsv(balance), contentType: CSV, fileName: `${company.ruc}-balance-comprobacion-${period}.csv` });
  });

  // ---- Resumen del período: cada sección solo si el rol puede verla ----
  router.on("GET", `${base}/reports/dashboard`, async ({ response, params, query, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "company:read");
    const period = requirePeriod(query.get("period"));
    sendJson(response, 200, await reports.dashboard(company, period, {
      sales: roleHasPermission(role, "cpe:read"),
      purchases: roleHasPermission(role, "purchases:read"),
      accounting: roleHasPermission(role, "accounting:read"),
    }));
  });

  // ---- Archivos ----
  router.on("GET", `${base}/cpe/:cpeId/files/:kind`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const kind = choice(params.kind, CPE_FILE_KINDS, "kind");
    const file = await reports.cpeFile(company, params.cpeId, kind);
    sendFile(response, file, { inline: query.get("inline") === "true" && (kind === "pdf" || kind === "ticket") });
  });

  router.on("GET", `${base}/sunat/batches/:batchId/files/:kind`, async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    sendFile(response, await reports.batchFile(company, params.batchId, choice(params.kind, BATCH_FILE_KINDS, "kind")));
  });

  router.on("GET", `${base}/reports/cpe-archive`, async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const period = requirePeriod(query.get("period"));
    const raw = (query.get("include") ?? "xml,cdr").split(",").map((v) => v.trim()).filter(Boolean);
    if (raw.length === 0) throw new ApiError(400, "INVALID_INPUT", "include debe tener al menos un tipo de archivo.");
    const kinds = new Set<ArchiveKind>(raw.map((v) => choice(v, ARCHIVE_KINDS, "include")));
    sendFile(response, await reports.periodArchive(company, period, kinds));
  });
}
