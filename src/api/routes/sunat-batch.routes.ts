import type { CompanyEntity } from "../../database/repositories/types.js";
import type { SunatBatchEntity, SunatBatchLineEntity } from "../../database/repositories/sunat-batch.repository.js";
import { roleHasPermission, type CompanyRole, type Permission } from "../../modules/auth/permissions.js";
import type { BatchWithLines, SunatSendContext } from "../../modules/sunat-batch/sunat-batch.service.js";
import type { SunatBatchKind, SunatBatchStatus } from "../../modules/sunat-batch/types.js";
import type { ApiServices } from "../app-services.js";
import {
  ApiError,
  optionalBoolean,
  parseLimit,
  parseOffset,
  readJson,
  requiredDate,
  requiredObjectArray,
  requiredString,
  sendJson,
} from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import { requireCompanyAccess } from "../http/access.js";

const KINDS: readonly SunatBatchKind[] = ["RC", "RA"];
const STATUSES: readonly SunatBatchStatus[] = ["GENERADO", "EN_PROCESO", "ACEPTADO", "RECHAZADO", "ERROR_ENVIO"];

type Include = "xml" | "cdr";

function parseInclude(value: string | null): Set<Include> {
  const out = new Set<Include>();
  for (const part of (value ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    if (part !== "xml" && part !== "cdr") throw new ApiError(400, "INVALID_INPUT", "include admite: xml, cdr.");
    out.add(part);
  }
  return out;
}

/** El XML firmado y la CDR solo se devuelven si se piden (?include=xml,cdr). */
function presentBatch(batch: SunatBatchEntity, include: Set<Include> = new Set()) {
  const { xmlSigned, cdrXml, ...rest } = batch;
  return {
    ...rest,
    ...(include.has("xml") ? { xmlSigned } : {}),
    ...(include.has("cdr") ? { cdrXml: cdrXml ?? null } : {}),
  };
}

function present(result: BatchWithLines, include?: Set<Include>) {
  return { ...presentBatch(result.batch, include), lines: result.lines as SunatBatchLineEntity[] };
}

/** RC: quien envía a SUNAT. RA: quien da de baja. Un RC que anula boletas también exige baja. */
function permissionFor(result: BatchWithLines): Permission[] {
  const voids = result.lines.some((line) => line.action === "VOID");
  return voids ? ["cpe:send_sunat", "cpe:void"] : ["cpe:send_sunat"];
}

function assertPermissions(role: CompanyRole, permissions: Permission[]): void {
  if (!permissions.every((permission) => roleHasPermission(role, permission))) {
    throw new ApiError(403, "FORBIDDEN", "Tu rol en esta empresa no permite esta acción.");
  }
}

async function signingCertificateOrFail(services: ApiServices, company: CompanyEntity) {
  const certificate = await services.signingCertificate(company.id);
  if (!certificate) {
    throw new ApiError(503, "CERTIFICATE_NOT_CONFIGURED", "Sube el certificado digital de la empresa (PUT /api/companies/:id/credentials/certificate) antes de generar el lote.");
  }
  return certificate;
}

async function sendContext(services: ApiServices, company: CompanyEntity): Promise<SunatSendContext> {
  return services.sunatContext(company);
}

/** Tras un envío con ticket, la consulta del resultado queda programada en la cola. */
async function schedulePoll(services: ApiServices, result: BatchWithLines, userId?: string) {
  if (result.batch.status !== "EN_PROCESO") return null;
  const scheduled = await services.sunatQueue.enqueuePoll(result.batch.companyId, result.batch.id, { createdBy: userId });
  return scheduled?.job ?? null;
}

async function loadBatch(services: ApiServices, company: CompanyEntity, batchId: string): Promise<BatchWithLines> {
  const found = await services.sunatBatches.get(company, batchId);
  // Un lote de otra empresa se responde igual que uno inexistente.
  if (!found) throw new ApiError(404, "BATCH_NOT_FOUND", "Lote no encontrado.");
  return found;
}

export function registerSunatBatchRoutes(router: Router, services: ApiServices): void {
  /** Genera y firma el resumen diario de boletas y notas de una fecha. Con send: true también lo envía. */
  router.on("POST", "/api/companies/:companyId/sunat/daily-summaries", async ({ request, response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:send_sunat");
    const body = await readJson(request);
    const referenceDate = requiredDate(body, "referenceDate");
    let cpeIds: string[] | undefined;
    if (body.cpeIds !== undefined) {
      if (!Array.isArray(body.cpeIds) || body.cpeIds.length === 0 || body.cpeIds.length > 500 || !body.cpeIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 64)) {
        throw new ApiError(400, "INVALID_INPUT", "cpeIds debe ser una lista de 1 a 500 identificadores.");
      }
      cpeIds = body.cpeIds as string[];
    }
    const send = optionalBoolean(body, "send") ?? false;
    const queued = optionalBoolean(body, "async") ?? false;
    if (queued && !send) throw new ApiError(400, "INVALID_INPUT", "async solo se usa junto con send: true.");
    const ctx = send ? await sendContext(services, company) : null;
    const certificate = await signingCertificateOrFail(services, company);
    let result = await services.sunatBatches.createDailySummary(company, { referenceDate, cpeIds }, certificate, user?.id);
    let job = null;
    if (ctx) {
      assertPermissions(role, permissionFor(result));
      if (queued) {
        job = (await services.sunatQueue.enqueueBatchSend(company, result.batch.id, user?.id)).job;
      } else {
        result = await services.sunatBatches.send(company, result.batch.id, ctx);
        job = await schedulePoll(services, result, user?.id);
      }
    }
    sendJson(response, 201, { ...present(result), job });
  });

  /** Da de baja comprobantes aceptados: facturas por comunicación de baja, boletas por resumen con estado 3. */
  router.on("POST", "/api/companies/:companyId/sunat/voidings", async ({ request, response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:void");
    const body = await readJson(request);
    const items = requiredObjectArray(body, "items", 500).map((item) => ({
      cpeId: requiredString(item, "cpeId", 64),
      reason: requiredString(item, "reason", 100),
    }));
    const send = optionalBoolean(body, "send") ?? false;
    const queued = optionalBoolean(body, "async") ?? false;
    if (queued && !send) throw new ApiError(400, "INVALID_INPUT", "async solo se usa junto con send: true.");
    if (send) assertPermissions(role, ["cpe:send_sunat"]);
    const ctx = send ? await sendContext(services, company) : null;
    const certificate = await signingCertificateOrFail(services, company);
    const batches = await services.sunatBatches.createVoiding(company, items, certificate, user?.id);
    const data = [];
    for (let result of batches) {
      let job = null;
      if (ctx) {
        if (queued) {
          job = (await services.sunatQueue.enqueueBatchSend(company, result.batch.id, user?.id)).job;
        } else {
          result = await services.sunatBatches.send(company, result.batch.id, ctx);
          job = await schedulePoll(services, result, user?.id);
        }
      }
      data.push({ ...present(result), job });
    }
    sendJson(response, 201, { data });
  });

  /** Comprobantes aceptados que aún se pueden dar de baja (dentro del plazo y sin otra baja vigente). */
  router.on("GET", "/api/companies/:companyId/sunat/voidings/candidates", async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    sendJson(response, 200, await services.sunatBatches.voidableDocuments(company));
  });

  /** Boletas y notas de boleta firmadas que faltan informar, agrupadas por fecha, con su plazo. */
  router.on("GET", "/api/companies/:companyId/sunat/daily-summaries/pending", async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    sendJson(response, 200, await services.sunatBatches.pendingDailySummaries(company));
  });

  router.on("GET", "/api/companies/:companyId/sunat/batches", async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const kind = query.get("kind");
    const status = query.get("status");
    if (kind && !KINDS.includes(kind as SunatBatchKind)) throw new ApiError(400, "INVALID_INPUT", "kind debe ser RC o RA.");
    if (status && !STATUSES.includes(status as SunatBatchStatus)) {
      throw new ApiError(400, "INVALID_INPUT", `status debe ser uno de: ${STATUSES.join(", ")}.`);
    }
    const limit = parseLimit(query.get("limit"), 50, 200);
    const offset = parseOffset(query.get("offset"));
    const batches = await services.sunatBatches.list(company, {
      kind: (kind as SunatBatchKind) || undefined,
      status: (status as SunatBatchStatus) || undefined,
      limit,
      offset,
    });
    // Cuántos comprobantes informa o anula cada lote, para listarlos sin abrir uno por uno.
    const data = await Promise.all(batches.map(async (batch) => {
      const found = await services.sunatBatches.get(company, batch.id);
      const lines = found?.lines ?? [];
      return {
        ...presentBatch(batch),
        lineCount: lines.length,
        informCount: lines.filter((line) => line.action === "INFORM").length,
        voidCount: lines.filter((line) => line.action === "VOID").length,
      };
    }));
    sendJson(response, 200, { data, limit, offset });
  });

  router.on("GET", "/api/companies/:companyId/sunat/batches/:batchId", async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const include = parseInclude(query.get("include"));
    sendJson(response, 200, present(await loadBatch(services, company, params.batchId), include));
  });

  /**
   * Envía (o reenvía tras un error) el lote a SUNAT y guarda el ticket; la consulta del ticket
   * queda programada. Con ?async=true solo lo encola y responde 202.
   */
  router.on("POST", "/api/companies/:companyId/sunat/batches/:batchId/send", async ({ response, params, query, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const found = await loadBatch(services, company, params.batchId);
    assertPermissions(role, permissionFor(found));
    const ctx = await sendContext(services, company);
    if (query.get("async") === "true") {
      const { job, created } = await services.sunatQueue.enqueueBatchSend(company, found.batch.id, user?.id);
      sendJson(response, 202, { ...present(found), job, created });
      return;
    }
    const result = await services.sunatBatches.send(company, found.batch.id, ctx);
    const job = await schedulePoll(services, result, user?.id);
    sendJson(response, 200, { ...present(result), job });
  });

  /** Consulta el ticket en SUNAT y aplica el resultado a los comprobantes. */
  router.on("POST", "/api/companies/:companyId/sunat/batches/:batchId/status", async ({ response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const found = await loadBatch(services, company, params.batchId);
    assertPermissions(role, permissionFor(found));
    const ctx = await sendContext(services, company);
    sendJson(response, 200, present(await services.sunatBatches.checkStatus(company, found.batch.id, ctx)));
  });
}
