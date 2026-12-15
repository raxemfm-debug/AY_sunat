import type { ApiServices } from "../app-services.js";
import { currentUser, requireCompanyAccess } from "../http/access.js";
import { ApiError, isObject, readJson, sendFile, sendJson } from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import type { PrintFormat } from "../../modules/printing/types.js";
import { MAX_LOGO_BYTES } from "../../modules/branding/branding-input.js";

/** Imagen de hasta 300 KB en base64 (~4/3) más el envoltorio JSON. */
const LOGO_BODY_BYTES = Math.ceil(MAX_LOGO_BYTES * 4 / 3) + 4 * 1024;
const FORMATS: Record<string, PrintFormat> = { a4: "a4", ticket: "ticket-80mm" };

/**
 * Logo y datos comerciales del PDF A4 y el ticket.
 * - Leer exige company:read; cambiar exige company:update (titular o administrador).
 * - El logo se sirve solo a miembros de la empresa, nunca como archivo público.
 */
export function registerBrandingRoutes(router: Router, services: ApiServices): void {
  router.on("GET", "/api/companies/:companyId/branding", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:read");
    sendJson(response, 200, await services.branding.get(params.companyId));
  });

  router.on("PUT", "/api/companies/:companyId/branding", async ({ request, response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:update");
    const body = await readJson(request);
    sendJson(response, 200, await services.branding.saveSettings(params.companyId, body, currentUser(user).id));
  });

  router.on("PUT", "/api/companies/:companyId/branding/logo", async ({ request, response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:update");
    const body = await readJson(request, LOGO_BODY_BYTES);
    sendJson(response, 200, await services.branding.saveLogo(params.companyId, body.image, currentUser(user).id));
  });

  router.on("DELETE", "/api/companies/:companyId/branding/logo", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:update");
    const deleted = await services.branding.deleteLogo(params.companyId, currentUser(user).id);
    if (!deleted) throw new ApiError(404, "LOGO_NOT_FOUND", "La empresa no tiene logo.");
    sendJson(response, 200, await services.branding.get(params.companyId));
  });

  router.on("GET", "/api/companies/:companyId/branding/logo", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:read");
    const logo = await services.branding.getLogo(params.companyId);
    if (!logo) throw new ApiError(404, "LOGO_NOT_FOUND", "La empresa no tiene logo.");
    const extension = logo.mimeType === "image/png" ? "png" : "jpg";
    sendFile(response, { body: logo.data, contentType: logo.mimeType, fileName: `logo.${extension}` }, { inline: true });
  });

  /**
   * PDF de muestra (marca de agua "sin valor tributario"). Sin cuerpo usa los datos guardados;
   * con { branding } muestra los del formulario antes de guardarlos. El logo es siempre el guardado.
   */
  router.on("POST", "/api/companies/:companyId/branding/preview", async ({ request, response, params, query, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "company:read");
    const format = FORMATS[query.get("format") ?? "a4"];
    if (!format) throw new ApiError(400, "INVALID_INPUT", "format debe ser a4 o ticket.");
    const hasBody = Number(request.headers["content-length"] ?? 0) > 0 || request.headers["transfer-encoding"] !== undefined;
    let draft: unknown;
    if (hasBody) {
      const body = await readJson(request);
      if (body.branding !== undefined && !isObject(body.branding)) throw new ApiError(400, "INVALID_INPUT", "branding debe ser un objeto.");
      draft = body.branding;
    }
    const pdf = await services.branding.preview(company, format, draft);
    const name = format === "a4" ? "muestra-a4.pdf" : "muestra-ticket.pdf";
    sendFile(response, { body: pdf, contentType: "application/pdf", fileName: name }, { inline: true });
  });
}
