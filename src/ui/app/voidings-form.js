/**
 * Reglas puras de las bajas en Ventas › Resúmenes y bajas: a dónde va cada comprobante, plazo,
 * motivo, qué lotes se generarán y cómo se arma el pedido. Sin DOM, para poder probarlas con Vitest.
 */
import { formatDate } from "./documents-form.js";

export const VOID_REASON_MAX = 100;
export const VOID_PATH = "baja";

/** Facturas y sus notas: comunicación de baja. Boletas y sus notas: resumen diario que las anula. */
export const DESTINATION_LABELS = {
  RA: "Comunicación de baja",
  RC: "Resumen diario (anulación)",
};

/** Plazo para dar de baja, con el mismo tono que el de los resúmenes. */
export function voidDeadline(doc) {
  if (doc.daysLeft < 0) return { tone: "error", text: "Plazo vencido" };
  if (doc.daysLeft === 0) return { tone: "warn", text: "Vence hoy" };
  if (doc.daysLeft <= 2) return { tone: "warn", text: `Vence en ${doc.daysLeft} día${doc.daysLeft === 1 ? "" : "s"}` };
  return { tone: "muted", text: `Quedan ${doc.daysLeft} días` };
}

/** Motivo de baja: obligatorio, hasta 100 caracteres (lo que admite SUNAT en la comunicación). */
export function validateReason(text) {
  const reason = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!reason) return { ok: false, reason, error: "Escribe el motivo de la baja." };
  if (reason.length > VOID_REASON_MAX) return { ok: false, reason, error: `El motivo admite hasta ${VOID_REASON_MAX} caracteres.` };
  return { ok: true, reason, error: "" };
}

/** Filtro de la lista por número, cliente o documento del cliente. */
export function filterCandidates(documents, text) {
  const q = String(text ?? "").trim().toUpperCase();
  if (!q) return documents;
  return documents.filter((doc) =>
    doc.fullNumber.toUpperCase().includes(q) || String(doc.clientName ?? "").toUpperCase().includes(q) || String(doc.clientDocNumber ?? "").includes(q));
}

/**
 * Lotes que se generarán con lo elegido: uno por destino y fecha de emisión, como hace la API.
 * @returns {{ kind: "RA" | "RC", date: string, count: number }[]}
 */
export function voidingPlan(selected) {
  const groups = new Map();
  for (const doc of selected) {
    const key = `${doc.issueDate}|${doc.destination}`;
    if (!groups.has(key)) groups.set(key, { kind: doc.destination, date: doc.issueDate, count: 0 });
    groups.get(key).count += 1;
  }
  return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

/** "1 comunicación de baja (03/12/2026) y 1 resumen de anulación (04/12/2026)". */
export function planText(plan) {
  if (!plan.length) return "";
  const parts = plan.map((group) => `${group.kind === "RA" ? "una comunicación de baja" : "un resumen de anulación"} del ${formatDate(group.date)} (${group.count} comprobante${group.count === 1 ? "" : "s"})`);
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}`;
  return `Se generará ${list}.`;
}

/** Qué puede hacer el usuario en el bloque de bajas. */
export function voidAbility(status) {
  if (!status?.canVoid) return { ok: false, send: false, reason: "Tu rol no permite dar de baja comprobantes." };
  const send = Boolean(status.sunatSendEnabled && status.canSend);
  return { ok: true, send, reason: "" };
}

/**
 * Cuerpos para POST /sunat/voidings, hasta `maxLines` comprobantes por pedido.
 * Con el envío encendido, cada lote va directo a la cola.
 */
export function voidingRequests(selected, reason, { maxLines = 500, send = false } = {}) {
  const extra = send ? { send: true, async: true } : {};
  const items = selected.map((doc) => ({ cpeId: doc.id, reason }));
  const chunks = [];
  for (let i = 0; i < items.length; i += maxLines) chunks.push({ items: items.slice(i, i + maxLines), ...extra });
  return chunks;
}

/** Avisos que conviene leer antes de confirmar. */
export function selectionWarnings(selected) {
  return selected
    .filter((doc) => doc.creditNotes?.length)
    .map((doc) => `${doc.fullNumber} tiene nota${doc.creditNotes.length === 1 ? "" : "s"} de crédito vigente${doc.creditNotes.length === 1 ? "" : "s"} (${doc.creditNotes.join(", ")}). Revisa si corresponde darlas de baja primero.`);
}

/** Error de la API al dar de baja, con los comprobantes que lo causan (el de conflicto ya los nombra). */
export function voidErrorText(failure) {
  const details = failure?.details ?? {};
  let extra = "";
  if (Array.isArray(details.problems) && details.problems.length) extra = ` ${details.problems.map((p) => `${p.fullNumber}: ${p.reason}`).join(" ")}`;
  else if (Array.isArray(details.documents) && details.documents.length) extra = ` (${details.documents.join(", ")})`;
  return `${failure?.message ?? "No se pudo generar la baja."}${extra}`;
}
