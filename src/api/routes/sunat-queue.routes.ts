import {
  SUNAT_JOB_KINDS,
  SUNAT_JOB_STATUSES,
  type SunatJobEntity,
  type SunatJobKind,
  type SunatJobStatus,
} from "../../database/repositories/sunat-job.repository.js";
import { roleHasPermission, type CompanyRole } from "../../modules/auth/permissions.js";
import type { ApiServices } from "../app-services.js";
import type { CompanyEntity } from "../../database/repositories/types.js";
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

/** Qué se envía o consulta en cada trabajo, para mostrarlo sin otra consulta por fila. */
export interface SunatJobTarget {
  kind: "CPE" | "BATCH";
  /** F001-00000001 o RC-20261220-1. null si ya no existe. */
  label: string | null;
  /** Tipo de comprobante (01, 03, 07) o de lote (RC, RA). */
  type?: string;
  status?: string;
  issueDate?: string;
  clientName?: string;
  total?: string;
  currency?: string;
  ticket?: string;
  sunatResponseCode?: string;
  sunatDescription?: string;
}

async function describeTarget(services: ApiServices, company: CompanyEntity, job: SunatJobEntity): Promise<SunatJobTarget> {
  if (job.kind === "SEND_CPE") {
    const aggregate = await services.cpe.findById(job.targetId).catch(() => null);
    const doc = aggregate && aggregate.document.companyId === company.id ? aggregate.document : null;
    if (!doc) return { kind: "CPE", label: null };
    return {
      kind: "CPE", label: doc.fullNumber, type: doc.cpeType, status: doc.status, issueDate: doc.issueDate,
      clientName: doc.clientName, total: doc.totalPagar, currency: doc.currency,
      sunatResponseCode: doc.sunatResponseCode, sunatDescription: doc.sunatDescription,
    };
  }
  const found = await services.sunatBatches.get(company, job.targetId).catch(() => null);
  if (!found) return { kind: "BATCH", label: null };
  const { batch } = found;
  return {
    kind: "BATCH", label: batch.identifier, type: batch.kind, status: batch.status, issueDate: batch.issueDate,
    ticket: batch.ticket, sunatResponseCode: batch.sunatResponseCode, sunatDescription: batch.sunatDescription,
  };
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
    // Se pide uno más para saber si hay otra página sin contar todo.
    const jobs = await services.sunatQueue.list(company, {
      kind: (kind as SunatJobKind) || undefined,
      status: (status as SunatJobStatus) || undefined,
      targetId: targetId || undefined,
      limit: limit + 1,
      offset,
    });
    const page = jobs.slice(0, limit);
    const data = await Promise.all(page.map(async (job) => ({ ...job, target: await describeTarget(services, company, job) })));
    sendJson(response, 200, { data, limit, offset, hasMore: jobs.length > limit });
  });

  /**
   * Estado de la cola para la pantalla de envíos: si el servidor envía, a qué ambiente, qué puede hacer
   * el rol, conteos por estado y trabajos atrasados (ningún trabajador los está tomando).
   */
  router.on("GET", "/api/companies/:companyId/sunat/queue-status", async ({ response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const settings = services.emissionSettings;
    let solMissing = false;
    if (settings.sunatSendEnabled && settings.sunatEnvironment === "production") {
      // Solo metadatos: no se descifra nada para responder.
      solMissing = !(await services.credentials.getStatus(company.id)).sol;
    }
    sendJson(response, 200, {
      sunatSendEnabled: settings.sunatSendEnabled,
      sunatEnvironment: settings.sunatEnvironment,
      solCredentialsMissing: solMissing,
      canSend: roleHasPermission(role, "cpe:send_sunat"),
      canVoid: roleHasPermission(role, "cpe:void"),
      counts: await services.sunatQueue.summary(company),
      maxAttempts: services.sunatQueue.policy.maxAttempts,
      maxPolls: services.sunatQueue.policy.maxPolls,
    });
  });

  router.on("GET", "/api/companies/:companyId/sunat/jobs/:jobId", async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const job = await services.sunatQueue.get(company, params.jobId);
    // Un trabajo de otra empresa se responde igual que uno inexistente.
    if (!job) throw new ApiError(404, "JOB_NOT_FOUND", "Trabajo no encontrado.");
    sendJson(response, 200, { ...job, target: await describeTarget(services, company, job) });
  });

  /** Vuelve a encolar un trabajo FAILED (p. ej. tras corregir la Clave SOL), con los intentos a cero. */
  router.on("POST", "/api/companies/:companyId/sunat/jobs/:jobId/retry", async ({ response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const job = await services.sunatQueue.get(company, params.jobId);
    if (!job) throw new ApiError(404, "JOB_NOT_FOUND", "Trabajo no encontrado.");
    await assertCanRetry(services, role, company.id, job);
    await services.sunatContext(company);
    const requeued = await services.sunatQueue.retry(company, job.id);
    sendJson(response, 202, { ...requeued, target: await describeTarget(services, company, requeued) });
  });
}
