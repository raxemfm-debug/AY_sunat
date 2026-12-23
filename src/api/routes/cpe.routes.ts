import type { CreditNoteSpecificData, IgvAffectationCode, IdentityDocTypeCode, ItemCalculationInput } from "../../core/tax-engine/types.js";
import { EXPORT_OPERATION_TYPES } from "../../core/tax-engine/types.js";
import type { CpeDatabaseStatus } from "../../database/repositories/types.js";
import type { EmitCpeRequest, EmitCpeResult } from "../../modules/cpe/types.js";
import type { ApiServices } from "../app-services.js";
import { UNIDENTIFIED_CLIENT } from "../../core/tax-engine/validators.js";
import {
  ApiError,
  JsonObject,
  LARGE_MAX_BODY_BYTES,
  optionalAmount,
  optionalBoolean,
  optionalDate,
  optionalEnum,
  optionalObject,
  optionalString,
  parseLimit,
  parseOffset,
  readJson,
  requiredAmount,
  requiredEnum,
  requiredObject,
  requiredObjectArray,
  requiredString,
  sendJson,
} from "../http/http-utils.js";
import type { Router } from "../http/router.js";
import { requireCompanyAccess } from "../http/access.js";
import { roleHasPermission } from "../../modules/auth/permissions.js";
import { assertCreditNoteAllowed, buildCreditNoteSource, findCreditNotesFor } from "../../modules/cpe/credit-note-source.js";

const CPE_TYPES = ["01", "03", "07"] as const;
const IDENTITY_DOC_TYPES = ["0", "1", "4", "6", "7"] as const satisfies readonly IdentityDocTypeCode[];
const IGV_CODES = [
  "10", "11", "12", "13", "14", "15", "16", "17", "20", "21",
  "30", "31", "32", "33", "34", "35", "36", "40",
] as const satisfies readonly IgvAffectationCode[];
const CREDIT_NOTE_CODES = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13"] as const;
const FILE_KINDS = ["xml", "zip", "pdf", "ticket", "cdr"] as const;
type FileKind = (typeof FILE_KINDS)[number];
const DB_STATUSES = [
  "BORRADOR", "CALCULADO", "FIRMADO_XML", "ENVIADO_SUNAT", "ACEPTADO",
  "ACEPTADO_CON_OBSERVACIONES", "RECHAZADO", "DE_BAJA",
] as const satisfies readonly CpeDatabaseStatus[];
const MAX_ITEMS = 500;

function parseItem(item: JsonObject): ItemCalculationInput {
  const priceIncludesIgv = optionalBoolean(item, "priceIncludesIgv");
  if (priceIncludesIgv === undefined) {
    throw new ApiError(400, "INVALID_INPUT", "Cada ítem debe indicar priceIncludesIgv (true o false).");
  }
  return {
    code: optionalString(item, "code", 30),
    description: requiredString(item, "description", 500),
    quantity: requiredAmount(item, "quantity"),
    unitCode: optionalString(item, "unitCode", 3),
    unitPrice: requiredAmount(item, "unitPrice"),
    priceIncludesIgv,
    affectationType: requiredEnum(item, "affectationType", IGV_CODES),
    discountPercentage: optionalAmount(item, "discountPercentage"),
    discountAmount: optionalAmount(item, "discountAmount"),
  };
}

const MAX_INSTALLMENTS = 60;

function parseInstallments(body: JsonObject): EmitCpeRequest["installments"] {
  if (body.installments === undefined) return undefined;
  return requiredObjectArray(body, "installments", MAX_INSTALLMENTS).map((cuota, index) => {
    const dueDate = optionalDate(cuota, "dueDate");
    if (!dueDate) throw new ApiError(400, "INVALID_INPUT", `installments[${index}].dueDate es obligatorio (YYYY-MM-DD).`);
    return { amount: requiredAmount(cuota, "amount"), dueDate };
  });
}

function parseCreditNote(body: JsonObject): CreditNoteSpecificData {
  const correlative = body.modifiedDocCorrelative;
  if (!Number.isSafeInteger(correlative) || Number(correlative) < 1) {
    throw new ApiError(400, "INVALID_INPUT", "creditNoteInfo.modifiedDocCorrelative debe ser un entero positivo.");
  }
  return {
    discrepancyCode: requiredEnum(body, "discrepancyCode", CREDIT_NOTE_CODES),
    discrepancyReason: requiredString(body, "discrepancyReason", 250),
    modifiedDocType: requiredEnum(body, "modifiedDocType", ["01", "03"] as const),
    modifiedDocSeries: requiredString(body, "modifiedDocSeries", 4).toUpperCase(),
    modifiedDocCorrelative: Number(correlative),
  };
}

/** Código de país ISO 3166-1 alfa-2 (se normaliza a mayúsculas). */
function optionalCountry(body: JsonObject, key: string): string | undefined {
  const value = optionalString(body, key, 2);
  if (value === undefined) return undefined;
  const code = value.toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new ApiError(400, "INVALID_INPUT", `${key} debe ser un código de país ISO 3166-1 de 2 letras.`);
  return code;
}

/** Con tipo de documento 0 (clientes varios) el número y el nombre son opcionales. */
function parseClient(client: JsonObject): EmitCpeRequest["client"] {
  const docType = requiredEnum(client, "docType", IDENTITY_DOC_TYPES);
  const unidentified = docType === UNIDENTIFIED_CLIENT.docType;
  return {
    docType,
    docNumber: unidentified
      ? optionalString(client, "docNumber", 15) ?? UNIDENTIFIED_CLIENT.docNumber
      : requiredString(client, "docNumber", 15),
    name: unidentified ? optionalString(client, "name", 300) ?? UNIDENTIFIED_CLIENT.name : requiredString(client, "name", 300),
    address: optionalString(client, "address", 300),
    email: optionalString(client, "email", 200),
    countryCode: optionalCountry(client, "countryCode"),
  };
}

export function parseEmitRequest(companyId: string, body: JsonObject): EmitCpeRequest {
  const client = requiredObject(body, "client");
  const cpeType = requiredEnum(body, "cpeType", CPE_TYPES);
  const creditNote = optionalObject(body, "creditNoteInfo");
  if (cpeType === "07" && !creditNote) {
    throw new ApiError(400, "INVALID_INPUT", "La nota de crédito (07) requiere creditNoteInfo.");
  }
  const issueTime = optionalString(body, "issueTime", 8);
  if (issueTime !== undefined && !/^\d{2}:\d{2}:\d{2}$/.test(issueTime)) {
    throw new ApiError(400, "INVALID_INPUT", "issueTime debe tener formato HH:mm:ss.");
  }
  return {
    companyId,
    cpeType,
    series: requiredString(body, "series", 4).toUpperCase(),
    client: parseClient(client),
    items: requiredObjectArray(body, "items", MAX_ITEMS).map(parseItem),
    paymentMethod: requiredEnum(body, "paymentMethod", ["CONTADO", "CREDITO"] as const),
    installments: parseInstallments(body),
    issueDate: optionalDate(body, "issueDate"),
    issueTime,
    currency: optionalEnum(body, "currency", ["PEN", "USD"] as const),
    exchangeRate: optionalAmount(body, "exchangeRate"),
    globalDiscountAmount: optionalAmount(body, "globalDiscountAmount"),
    creditNoteInfo: creditNote && cpeType === "07" ? parseCreditNote(creditNote) : undefined,
    operationType: optionalEnum(body, "operationType", EXPORT_OPERATION_TYPES),
    serviceUseCountry: optionalCountry(body, "serviceUseCountry"),
  };
}

function parseFileKinds(options: JsonObject | undefined): Set<FileKind> {
  const value = options?.returnFiles;
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.some((kind) => !FILE_KINDS.includes(kind as FileKind))) {
    throw new ApiError(400, "INVALID_INPUT", `options.returnFiles admite: ${FILE_KINDS.join(", ")}.`);
  }
  return new Set(value as FileKind[]);
}

function toEmitResponse(result: EmitCpeResult, files: Set<FileKind>) {
  const { cdrRawXml, ...sunatResponse } = result.sunatResponse ?? ({} as NonNullable<EmitCpeResult["sunatResponse"]>);
  const payload: Record<string, unknown> = {
    cpeId: result.cpeId,
    fullNumber: result.fullNumber,
    status: result.status,
    hashCpe: result.hashCpe,
    qrPayload: result.qrPayload,
    zipFileName: result.zipFileName,
    totals: result.calculation.totals,
    sunatResponse: result.sunatResponse ? sunatResponse : null,
  };
  if (files.size > 0) {
    payload.files = {
      xmlSigned: files.has("xml") ? result.xmlSigned : undefined,
      zipBase64: files.has("zip") ? result.zipBuffer.toString("base64") : undefined,
      pdfA4Base64: files.has("pdf") ? result.pdfA4?.toString("base64") : undefined,
      ticket80mmBase64: files.has("ticket") ? result.ticket80mm?.toString("base64") : undefined,
      cdrXml: files.has("cdr") ? cdrRawXml : undefined,
    };
  }
  return payload;
}

/** "f1-25" o "F001-25" → "F001-00000025" (búsqueda por número). */
export function normalizeFullNumber(value: string): string {
  const match = /^\s*([A-Za-z0-9]{4})\s*-\s*(\d{1,8})\s*$/.exec(value);
  if (!match) throw new ApiError(400, "INVALID_INPUT", "fullNumber debe tener la forma SERIE-NÚMERO, p. ej. F001-25.");
  return `${match[1].toUpperCase()}-${match[2].padStart(8, "0")}`;
}

/** Nota de crédito: se calcula como la vista previa y se contrasta con el comprobante que modifica. */
async function guardCreditNote(services: ApiServices, request: EmitCpeRequest): Promise<void> {
  if (request.cpeType !== "07") return;
  const preview = await services.emission.previewDocument(request);
  await assertCreditNoteAllowed(services.cpe, request, preview.totals.totalPagar);
}

/**
 * Las notas de crédito de un mismo comprobante se emiten de una en una dentro de este proceso,
 * para que dos solicitudes simultáneas no pasen juntas el control de saldo.
 * Con varias instancias de la API detrás de un balanceador esto no basta (ver docs/api-rest.md).
 */
const creditNoteLocks = new Map<string, Promise<unknown>>();
async function serializeCreditNote<T>(request: EmitCpeRequest, work: () => Promise<T>): Promise<T> {
  const info = request.creditNoteInfo;
  if (request.cpeType !== "07" || !info) return work();
  const key = `${request.companyId}|${info.modifiedDocType}|${info.modifiedDocSeries.toUpperCase()}|${Number(info.modifiedDocCorrelative)}`;
  const previous = creditNoteLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  creditNoteLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (creditNoteLocks.get(key) === tail) creditNoteLocks.delete(key);
  }
}

export function registerCpeRoutes(router: Router, services: ApiServices): void {
  router.on("POST", "/api/companies/:companyId/cpe", async ({ request, response, params, user }) => {
    const { company, role } = await requireCompanyAccess(services, user, params.companyId, "cpe:emit");
    const body = await readJson(request, LARGE_MAX_BODY_BYTES);
    const emitRequest = parseEmitRequest(company.id, body);
    const options = optionalObject(body, "options");
    const files = parseFileKinds(options);
    const settings = services.emissionSettings;

    const requestedSend = options ? optionalBoolean(options, "sendToSunat") : undefined;
    // queue: true emite y deja el envío a la cola (responde sin esperar a SUNAT).
    const queued = options ? optionalBoolean(options, "queue") ?? false : false;
    if ((requestedSend === true || queued) && !settings.sunatSendEnabled) {
      throw new ApiError(409, "SUNAT_SEND_DISABLED", "El envío a SUNAT está desactivado en este servidor (SUNAT_SEND_ENABLED).");
    }
    if (queued && requestedSend === false) {
      throw new ApiError(400, "INVALID_INPUT", "options.queue no se puede usar con sendToSunat: false.");
    }
    const sendToSunat = settings.sunatSendEnabled && requestedSend !== false && !queued;
    if ((sendToSunat || queued) && !roleHasPermission(role, "cpe:send_sunat")) {
      throw new ApiError(403, "FORBIDDEN", "Tu rol en esta empresa no permite enviar comprobantes a SUNAT.");
    }
    // Certificado propio de la empresa (cifrado) o, si no tiene, el del servidor.
    const certificate = (await services.credentials.getSigningCertificate(company.id)) ?? settings.certificate;
    if ((settings.requireCertificate || sendToSunat) && !certificate) {
      throw new ApiError(503, "CERTIFICATE_NOT_CONFIGURED", "Sube el certificado digital de la empresa (PUT /api/companies/:id/credentials/certificate) antes de emitir.");
    }
    const solCredentials = sendToSunat || queued ? await services.credentials.getSolCredentials(company.id) : null;
    if ((sendToSunat || queued) && settings.sunatEnvironment === "production" && !solCredentials) {
      throw new ApiError(422, "SOL_CREDENTIALS_MISSING", "La empresa no tiene credenciales SOL configuradas para producción.");
    }

    const result = await serializeCreditNote(emitRequest, async () => {
      await guardCreditNote(services, emitRequest);
      return services.emission.emitDocument(emitRequest, {
        sendToSunat,
        validateXsd: options ? optionalBoolean(options, "validateXsd") ?? false : false,
        generatePdf: files.has("pdf"),
        generateTicket: files.has("ticket"),
        sunatEnvironment: settings.sunatEnvironment,
        certificateData: certificate,
        solCredentials: solCredentials ?? undefined,
        customFetchFn: settings.sunatFetch,
        branding: files.has("pdf") || files.has("ticket") ? await services.branding.forPrinting(company.id) : undefined,
      });
    });
    // En cola desde el inicio, o reintento automático si SUNAT o la red fallaron al enviar.
    const job = queued || result.status === "ERROR_COMUNICACION"
      ? (await services.sunatQueue.enqueueCpe(company, result.cpeId, user?.id)).job
      : null;
    sendJson(response, 201, { ...toEmitResponse(result, files), job });
  });

  /** Qué permite este servidor al emitir: si envía a SUNAT, a qué ambiente y si tu rol puede enviar. */
  router.on("GET", "/api/companies/:companyId/cpe/emission-options", async ({ response, params, user }) => {
    const { role } = await requireCompanyAccess(services, user, params.companyId, "cpe:emit");
    const settings = services.emissionSettings;
    sendJson(response, 200, {
      sunatSendEnabled: settings.sunatSendEnabled,
      sunatEnvironment: settings.sunatEnvironment,
      canSendToSunat: settings.sunatSendEnabled && roleHasPermission(role, "cpe:send_sunat"),
    });
  });

  /**
   * Vista previa: valida y calcula igual que la emisión, sin reservar número, guardar, firmar ni enviar.
   * Mismo cuerpo que POST /cpe (se ignora options).
   */
  router.on("POST", "/api/companies/:companyId/cpe/preview", async ({ request, response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:emit");
    const body = await readJson(request, LARGE_MAX_BODY_BYTES);
    const previewRequest = parseEmitRequest(company.id, body);
    const preview = await services.emission.previewDocument(previewRequest);
    await assertCreditNoteAllowed(services.cpe, previewRequest, preview.totals.totalPagar);
    sendJson(response, 200, preview);
  });

  /**
   * Datos para emitir una nota de crédito de este comprobante: cliente, moneda, líneas del original,
   * notas ya emitidas y saldo por acreditar. `blockers` explica por qué no se puede, si es el caso.
   */
  router.on("GET", "/api/companies/:companyId/cpe/:cpeId/credit-note-source", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "cpe:emit");
    const aggregate = await services.cpe.findById(params.cpeId);
    if (!aggregate || aggregate.document.companyId !== params.companyId) {
      throw new ApiError(404, "CPE_NOT_FOUND", "Comprobante no encontrado.");
    }
    sendJson(response, 200, await buildCreditNoteSource(services.cpe, aggregate));
  });

  /** Encola el envío (o reenvío) a SUNAT de un comprobante firmado. Responde 202 con el trabajo. */
  router.on("POST", "/api/companies/:companyId/cpe/:cpeId/send", async ({ response, params, user }) => {
    const { company } = await requireCompanyAccess(services, user, params.companyId, "cpe:send_sunat");
    await services.sunatContext(company);
    const { job, created } = await services.sunatQueue.enqueueCpe(company, params.cpeId, user?.id);
    sendJson(response, 202, { job, created });
  });

  router.on("GET", "/api/companies/:companyId/cpe", async ({ response, params, query, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const filter = Object.fromEntries(
      ["cpeType", "series", "startDate", "endDate", "clientDocNumber", "status", "fullNumber"]
        .map((key) => [key, query.get(key) ?? undefined])
        .filter(([, value]) => value !== undefined),
    ) as Record<string, string>;
    for (const key of ["startDate", "endDate"]) {
      if (filter[key] && !/^\d{4}-\d{2}-\d{2}$/.test(filter[key])) {
        throw new ApiError(400, "INVALID_INPUT", `${key} debe tener formato YYYY-MM-DD.`);
      }
    }
    if (filter.status && !DB_STATUSES.includes(filter.status as CpeDatabaseStatus)) {
      throw new ApiError(400, "INVALID_INPUT", `status debe ser uno de: ${DB_STATUSES.join(", ")}.`);
    }
    const limit = parseLimit(query.get("limit"), 50, 200);
    const offset = parseOffset(query.get("offset"));
    if (filter.fullNumber) filter.fullNumber = normalizeFullNumber(filter.fullNumber);
    // Se pide uno más para saber si hay otra página sin contar todo.
    const documents = await services.cpe.listByCompany(params.companyId, {
      ...filter,
      status: filter.status as CpeDatabaseStatus | undefined,
      limit: limit + 1,
      offset,
    });
    sendJson(response, 200, { data: documents.slice(0, limit), limit, offset, hasMore: documents.length > limit });
  });

  router.on("GET", "/api/companies/:companyId/cpe/:cpeId", async ({ response, params, user }) => {
    await requireCompanyAccess(services, user, params.companyId, "cpe:read");
    const aggregate = await services.cpe.findById(params.cpeId);
    // Un comprobante de otra empresa se responde igual que uno inexistente.
    if (!aggregate || aggregate.document.companyId !== params.companyId) {
      throw new ApiError(404, "CPE_NOT_FOUND", "Comprobante no encontrado.");
    }
    const creditNotes = ["01", "03"].includes(aggregate.document.cpeType) ? await findCreditNotesFor(services.cpe, aggregate.document) : [];
    sendJson(response, 200, { ...aggregate, creditNotes });
  });
}
