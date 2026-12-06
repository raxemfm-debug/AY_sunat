import {
  SUNAT_JOB_KINDS,
  SUNAT_JOB_STATUSES,
  type SunatJobEntity,
  type SunatJobKind,
  type SunatJobStatus,
} from "../../database/repositories/sunat-job.repository.js";
import { roleHasPermission, type CompanyRole } from "../../modules/auth/permissions.js";
import type { ApiServices } from "../app-services.js";
import { ApiError, parseLimit, parseOffset, sendJson } from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import { requireCompanyAccess } from "../http/access.js";

/** Reintentar un envío exige poder enviar; si el lote da de baja comprobantes, también poder anularlos. */
async function assertCanRetry(services: ApiServices, role: CompanyRole, companyId: string, job: SunatJobEntity) {
  if (!roleHasPermission(role, "cpe:send_sunat")) {
    throw new ApiError(403, "FORBIDDEN", "Tu rol en esta empresa no permite enviar a SUNAT.");
  }
  if (job.kind === "SEND_CPE") return;
  const company = await services.companies.findById(companyId);
  const found = company ? await services.sunatBatches.get(company, job.targetId) : null;
  if (found?.lines.some((line) => line.action === "VOID") && !roleHasPermission(role, "cpe:void")) {
    throw new ApiError(403, "FORBIDDEN", "Tu rol en esta empresa no permite dar de baja comprobantes.");
  }
}

export function registerSunatQueueRoutes(router: Router, services: ApiServices): void {
  /** Trabajos de la cola SUNAT de la empresa (más recientes primero). */
  router.on("GET", "/api/companies/:companyId/sunat/jobs", async ({ response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const kind = query.get("kind");
    const status = query.get("status");
    const targetId = query.get("targetId");
    if (kind && !SUNAT_JOB_KINDS.includes(kind as SunatJobKind)) {
      throw new ApiError(400, "INVALID_INPUT", `kind debe ser uno de: ${SUNAT_JOB_KINDS.join(", ")}.`);
    }
    if (status && !SUNAT_JOB_STATUSES.includes(status as SunatJobStatus)) {
      throw new ApiError(400, "INVALID_INPUT", `status debe ser uno de: ${SUNAT_JOB_STATUSES.join(", ")}.`);
    }
    if (targetId && targetId.length > 64) throw new ApiError(400, "INVALID_INPUT", "targetId no es válido.");
    const limit = parseLimit(query.get("limit"), 50, 200);
    const offset = parseOffset(query.get("offset"));
    const jobs = await services.sunatQueue.list(company, {
      kind: (kind as SunatJobKind) || undefined,
      status: (status as SunatJobStatus) || undefined,
      targetId: targetId || undefined,
      limit,
      offset,
    });
    sendJson(response, 200, { data: jobs, limit, offset });
  });

  router.on("GET", "/api/companies/:companyId/sunat/jobs/:jobId", async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const job = await services.sunatQueue.get(company, params.jobId);
    // Un trabajo de otra empresa se responde igual que uno inexistente.
    if (!job) throw new ApiError(404, "JOB_NOT_FOUND", "Trabajo no encontrado.");
    sendJson(response, 200, job);
  });

  /** Vuelve a encolar un trabajo FAILED (p. ej. tras corregir la Clave SOL), con los intentos a cero. */
  router.on("POST", "/api/companies/:companyId/sunat/jobs/:jobId/retry", async ({ response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const job = await services.sunatQueue.get(company, params.jobId);
    if (!job) throw new ApiError(404, "JOB_NOT_FOUND", "Trabajo no encontrado.");
    await assertCanRetry(services, role, company.id, job);
    await services.sunatContext(company);
    sendJson(response, 202, await services.sunatQueue.retry(company, job.id));
  });
}
