import { CREDENTIAL_KINDS, type CredentialKind } from "../../database/repositories/company-credential.repository.js";
import type { ApiServices } from "../app-services.js";
import { currentUser, requireCompanyAccess } from "../http/access.js";
import { ApiError, readJson, requiredString, sendJson, parseLimit, type JsonObject } from "../http/http-utils.js";
import type { Router } from "../http/router.js";

/** El .pfx en base64 pesa ~4/3 del archivo; 64 KB de archivo caben holgados en 128 KB de cuerpo. */
const CERTIFICATE_BODY_BYTES = 128 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const KIND_BY_SEGMENT: Record<string, CredentialKind> = { certificate: "CERTIFICATE", sol: "SOL" };

/** Lee un campo de texto secreto sin recortar espacios (son parte de la contraseña). */
function secretField(body: JsonObject, field: string, maxLength: number, allowEmpty: boolean): string {
  const value = body[field];
  if (typeof value !== "string" || (!allowEmpty && value.length === 0) || value.length > maxLength) {
    throw new ApiError(400, "INVALID_INPUT", `${field} es obligatorio y debe tener como máximo ${maxLength} caracteres.`);
  }
  return value;
}

/**
 * Certificado digital y Clave SOL por empresa.
 * - Escribir o borrar exige credentials:manage (titular o administrador).
 * - Leer el estado exige credentials:read; la respuesta nunca incluye claves privadas ni contraseñas.
 * - No existe ruta para descargar los secretos: solo el servidor los usa al firmar y enviar.
 */
export function registerCredentialRoutes(router: Router, services: ApiServices): void {
  router.on("GET", "/api/companies/:companyId/credentials", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "credentials:read");
    sendJson(response, 200, await services.credentials.getStatus(params.companyId));
  });

  router.on("GET", "/api/companies/:companyId/credentials/events", async ({ response, params, query, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "credentials:read");
    const limit = parseLimit(query.get("limit"), 50, 200);
    sendJson(response, 200, { data: await services.credentials.listEvents(params.companyId, limit) });
  });

  router.on("PUT", "/api/companies/:companyId/credentials/certificate", async ({ request, response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "credentials:manage");
    const body = await readJson(request, CERTIFICATE_BODY_BYTES);
    const pfxBase64 = requiredString(body, "pfxBase64", CERTIFICATE_BODY_BYTES).replace(/\s+/g, "");
    if (!BASE64_PATTERN.test(pfxBase64)) {
      throw new ApiError(400, "INVALID_INPUT", "pfxBase64 debe ser el contenido del archivo .pfx/.p12 codificado en base64.");
    }
    const password = secretField(body, "password", 200, true);
    const result = await services.credentials.setCertificate(company, currentUser(user).id, {
      pfx: Buffer.from(pfxBase64, "base64"),
      password,
    });
    sendJson(response, 200, { certificate: result.info, warnings: result.warnings });
  });

  router.on("PUT", "/api/companies/:companyId/credentials/sol", async ({ request, response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "credentials:manage");
    const body = await readJson(request);
    const result = await services.credentials.setSolCredentials(company, currentUser(user).id, {
      solUser: secretField(body, "solUser", 60, false),
      solPassword: secretField(body, "solPassword", 100, false),
    });
    sendJson(response, 200, { sol: result.info, warnings: result.warnings });
  });

  router.on("DELETE", "/api/companies/:companyId/credentials/:kind", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "credentials:manage");
    const kind = KIND_BY_SEGMENT[params.kind];
    if (!kind || !CREDENTIAL_KINDS.includes(kind)) {
      throw new ApiError(404, "NOT_FOUND", "Usa /credentials/certificate o /credentials/sol.");
    }
    await services.credentials.delete(params.companyId, kind, currentUser(user).id);
    sendJson(response, 200, { status: "ok" });
  });
}
