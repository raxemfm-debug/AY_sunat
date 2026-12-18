import type { CompanyEntity, DocumentSeriesEntity, UpdateCompanyDto } from "../../database/repositories/types.js";
import type { TaxRegimeCode } from "../../core/tax-engine/types.js";
import type { ApiServices } from "../app-services.js";
import {
  ApiError,
  JsonObject,
  optionalBoolean,
  optionalString,
  readJson,
  requiredEnum,
  requiredString,
  sendJson,
} from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import { currentUser, requireCompanyAccess } from "../http/access.js";
import { ROLE_LABELS } from "../../modules/auth/permissions.js";

const TAX_REGIMES = ["RMT", "RER", "RG", "NRUS"] as const satisfies readonly TaxRegimeCode[];
const SERIES_CPE_TYPES = ["01", "03", "07", "08", "09"] as const;
/** Primera letra que SUNAT exige a cada serie electrónica (notas: F si modifican facturas, B si boletas). */
const SERIES_PREFIXES: Record<(typeof SERIES_CPE_TYPES)[number], string[]> = {
  "01": ["F"],
  "03": ["B"],
  "07": ["F", "B"],
  "08": ["F", "B"],
  "09": ["T"],
};
const MAX_CORRELATIVE = 99_999_999;

/**
 * Representación pública: las credenciales nunca salen de la API, solo si están configuradas.
 * Las columnas antiguas (solUserEncrypted, solPassEncrypted, certAlias) ya no se exponen ni se usan.
 */
export function toPublicCompany(company: CompanyEntity, flags: { hasSolCredentials: boolean; hasCertificate: boolean } = { hasSolCredentials: false, hasCertificate: false }) {
  const { solUserEncrypted: _user, solPassEncrypted: _pass, certAlias: _alias, ...rest } = company;
  return { ...rest, ...flags };
}

async function credentialFlags(services: ApiServices, companyId: string) {
  const status = await services.credentials.getStatus(companyId);
  return { hasSolCredentials: status.sol !== null, hasCertificate: status.certificate !== null };
}

export async function requireCompany(services: ApiServices, companyId: string): Promise<CompanyEntity> {
  const company = await services.companies.findById(companyId);
  if (!company) throw new ApiError(404, "COMPANY_NOT_FOUND", `Empresa con ID ${companyId} no encontrada.`);
  return company;
}

/** Código de establecimiento anexo (4 dígitos). Opcional: la empresa nueva queda con 0000 (domicilio fiscal). */
function establishmentField(body: JsonObject): string | undefined {
  const code = optionalString(body, "establishmentCode", 4);
  if (code !== undefined && !/^\d{4}$/.test(code)) {
    throw new ApiError(400, "INVALID_INPUT", "establishmentCode debe tener 4 dígitos (0000 = domicilio fiscal).");
  }
  return code;
}

function addressFields(body: JsonObject, required: boolean) {
  const read = required ? requiredString : optionalString;
  const ubigeo = read(body, "ubigeo", 6);
  if (ubigeo !== undefined && !/^\d{6}$/.test(ubigeo)) {
    throw new ApiError(400, "INVALID_INPUT", "ubigeo debe tener 6 dígitos.");
  }
  return {
    ubigeo,
    department: read(body, "department", 100),
    province: read(body, "province", 100),
    district: read(body, "district", 100),
    addressLine: read(body, "addressLine", 300),
    establishmentCode: establishmentField(body),
  };
}

/** Campos obligatorios de la empresa: en un PATCH pueden omitirse, pero no enviarse vacíos. */
const REQUIRED_ON_UPDATE = ["legalName", "ubigeo", "department", "province", "district", "addressLine", "establishmentCode"] as const;

function rejectBlankRequired(body: JsonObject): void {
  for (const field of REQUIRED_ON_UPDATE) {
    const value = body[field];
    if (value === null || (typeof value === "string" && value.trim() === "")) {
      throw new ApiError(400, "INVALID_INPUT", `El campo ${field} es obligatorio y no puede quedar vacío.`);
    }
  }
}

/** El nombre comercial es opcional: null o "" lo borran; ausente lo deja igual. */
function tradeNameUpdate(body: JsonObject): string | null | undefined {
  const value = body.tradeName;
  if (value === null || (typeof value === "string" && value.trim() === "")) return null;
  return optionalString(body, "tradeName", 300);
}

export function registerCompanyRoutes(router: Router, services: ApiServices): void {
  /** Solo las empresas de las que el usuario es miembro, con su rol en cada una. */
  router.on("GET", "/api/companies", async ({ response, query, user }) => {
    const active = query.get("active");
    const access = await services.access.listAccessibleCompanies(currentUser(user).id);
    const data = [];
    for (const item of access) {
      const company = await services.companies.findById(item.companyId);
      if (!company) continue;
      if (active !== null && company.isActive !== (active === "true")) continue;
      data.push({ ...toPublicCompany(company, await credentialFlags(services, company.id)), role: item.role, roleLabel: ROLE_LABELS[item.role] });
    }
    data.sort((a, b) => a.legalName.localeCompare(b.legalName));
    sendJson(response, 200, { data });
  });

  /** Cualquier usuario autenticado puede registrar una empresa; queda como su titular. */
  router.on("POST", "/api/companies", async ({ request, response, user }) => {
    const actor = currentUser(user);
    const body = await readJson(request);
    const ruc = requiredString(body, "ruc", 11);
    if (!/^\d{11}$/.test(ruc)) throw new ApiError(400, "INVALID_INPUT", "ruc debe tener 11 dígitos.");
    const address = addressFields(body, true) as Record<"ubigeo" | "department" | "province" | "district" | "addressLine", string> & { establishmentCode?: string };
    const company = await services.companies.create({
      ruc,
      legalName: requiredString(body, "legalName", 300),
      tradeName: optionalString(body, "tradeName", 300),
      taxRegime: requiredEnum(body, "taxRegime", TAX_REGIMES),
      ...address,
    });
    await services.access.assignInitialOwner(company.id, actor.id);
    sendJson(response, 201, { ...toPublicCompany(company), role: "OWNER", roleLabel: ROLE_LABELS.OWNER });
  });

  router.on("GET", "/api/companies/:companyId", async ({ response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "company:read");
    sendJson(response, 200, { ...toPublicCompany(company, await credentialFlags(services, company.id)), role, roleLabel: ROLE_LABELS[role] });
  });

  router.on("PATCH", "/api/companies/:companyId", async ({ request, response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "company:update");
    const body = await readJson(request);
    rejectBlankRequired(body);
    const updates: UpdateCompanyDto = {
      legalName: optionalString(body, "legalName", 300),
      tradeName: tradeNameUpdate(body),
      taxRegime: body.taxRegime === undefined ? undefined : requiredEnum(body, "taxRegime", TAX_REGIMES),
      isActive: optionalBoolean(body, "isActive"),
      isHabido: optionalBoolean(body, "isHabido"),
      ...addressFields(body, false),
    };
    const clean = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
    const company = await services.companies.update(params.companyId, clean as UpdateCompanyDto);
    sendJson(response, 200, toPublicCompany(company, await credentialFlags(services, company.id)));
  });

  router.on("GET", "/api/companies/:companyId/series", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "series:read");
    const series: DocumentSeriesEntity[] = await services.companies.listSeriesByCompany(params.companyId);
    sendJson(response, 200, { data: series });
  });

  router.on("POST", "/api/companies/:companyId/series", async ({ request, response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "series:create");
    const body = await readJson(request);
    const series = requiredString(body, "series", 4).toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(series)) throw new ApiError(400, "INVALID_INPUT", "series debe tener 4 caracteres alfanuméricos.");
    const cpeType = requiredEnum(body, "cpeType", SERIES_CPE_TYPES);
    const prefixes = SERIES_PREFIXES[cpeType];
    if (!prefixes.includes(series[0])) {
      throw new ApiError(400, "INVALID_INPUT", `La serie para el tipo ${cpeType} debe empezar con ${prefixes.join(" o ")}.`);
    }
    const initial = body.initialCorrelative;
    if (initial !== undefined && (!Number.isSafeInteger(initial) || Number(initial) < 0 || Number(initial) > MAX_CORRELATIVE)) {
      throw new ApiError(400, "INVALID_INPUT", `initialCorrelative debe ser un entero entre 0 y ${MAX_CORRELATIVE}.`);
    }
    const created = await services.companies.createSeries({
      companyId: params.companyId,
      cpeType,
      series,
      initialCorrelative: initial as number | undefined,
      description: optionalString(body, "description", 200),
    });
    sendJson(response, 201, created);
  });
}
