/**
 * Reglas puras de Ventas › Resúmenes y bajas (resúmenes diarios): estados, plazos, qué acciones
 * ofrece cada lote y cómo se arma la generación. Sin DOM, para poder probarlas con Vitest.
 */
import { BATCH_STATUS_LABELS } from "./sunat-queue-form.js";

export { BATCH_STATUS_LABELS };

export const SUMMARY_STATUS_FILTERS = [
  { code: "", label: "Todos los estados" },
  { code: "GENERADO", label: "Sin enviar" },
  { code: "EN_PROCESO", label: "En proceso" },
  { code: "ACEPTADO", label: "Aceptados" },
  { code: "RECHAZADO", label: "Rechazados" },
  { code: "ERROR_ENVIO", label: "Con error de envío" },
];

export const SUMMARIES_PAGE_SIZE = 25;
/** Mientras SUNAT procese un ticket o la cola tenga trabajos, la pantalla se vuelve a leer. */
export const REFRESH_MS = 5_000;

export function batchStatusTone(status) {
  if (status === "ACEPTADO") return "ok";
  if (status === "RECHAZADO" || status === "ERROR_ENVIO") return "error";
  if (status === "GENERADO") return "neutral";
  return "pending";
}

/** Consulta de una lista de lotes (RC o RA); se pide uno más para saber si hay otra página. */
export function summariesQuery(status, offset = 0, limit = SUMMARIES_PAGE_SIZE, kind = "RC") {
  const params = new URLSearchParams({ kind: kind === "RA" ? "RA" : "RC" });
  if (status && BATCH_STATUS_LABELS[status]) params.set("status", status);
  params.set("limit", String(limit + 1));
  if (offset) params.set("offset", String(offset));
  return params.toString();
}

/** "RC-20261220-1" → fecha de generación 20/12/2026 y correlativo 1. */
export function parseIdentifier(identifier) {
  const match = /^(RC|RA)-(\d{4})(\d{2})(\d{2})-(\d+)$/.exec(identifier ?? "");
  if (!match) return null;
  return { kind: match[1], issueDate: `${match[2]}-${match[3]}-${match[4]}`, correlative: Number(match[5]) };
}

/** Qué informa el lote, en una línea: "3 comprobantes", "2 informados · 1 anulado". */
export function linesSummary(batch) {
  const inform = batch.informCount ?? 0;
  const voids = batch.voidCount ?? 0;
  const total = batch.lineCount ?? inform + voids;
  if (voids && inform) return `${inform} informado${inform === 1 ? "" : "s"} · ${voids} anulado${voids === 1 ? "" : "s"}`;
  if (voids) return voids === 1 ? "1 anulación" : `${voids} anulaciones`;
  return `${total} comprobante${total === 1 ? "" : "s"}`;
}

const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Explica el estado de envío del lote para quien no conoce el ticket de SUNAT. */
export function batchStatusDetail(batch) {
  switch (batch.status) {
    case "GENERADO":
      return "Firmado y guardado. Aún no se envió a SUNAT.";
    case "EN_PROCESO":
      return batch.ticket ? `SUNAT entregó el ticket ${batch.ticket}; la cola consulta el resultado sola.` : "Enviado; esperando el ticket de SUNAT.";
    case "ACEPTADO":
      return batch.sunatDescription || (batch.kind === "RA"
        ? "SUNAT aceptó la baja: los comprobantes quedaron dados de baja."
        : "SUNAT aceptó el resumen: los comprobantes quedaron informados.");
    case "RECHAZADO":
      return `${sentence(`${batch.sunatResponseCode ? `${batch.sunatResponseCode}: ` : ""}${batch.sunatDescription || (batch.kind === "RA" ? "SUNAT rechazó la baja" : "SUNAT rechazó el resumen")}`)} ${batch.kind === "RA" || batch.voidCount > 0
        ? "Los comprobantes siguen vigentes; puedes pedir la baja de nuevo."
        : "Los comprobantes quedaron libres para un nuevo resumen."}`;
    case "ERROR_ENVIO":
      return `${sentence(batch.lastError || "No llegó a SUNAT")} Se puede volver a enviar.`;
    default:
      return "";
  }
}

/**
 * Acciones que ofrece cada lote. La API vuelve a validar: esto solo evita botones que fallarían.
 * Un resumen que anula boletas también exige poder dar de baja.
 * @returns {{ send: boolean, poll: boolean, cdr: boolean, reason: string }}
 */
export function summaryActions(batch, status, { queuedIds = [] } = {}) {
  const queued = new Set(queuedIds).has(batch.id);
  const voids = batch.kind === "RA" || batch.voidCount > 0;
  const roleOk = Boolean(status?.canSend) && (!voids || Boolean(status?.canVoid));
  const enabled = Boolean(status?.sunatSendEnabled);
  const sendable = batch.status === "GENERADO" || batch.status === "ERROR_ENVIO";
  let reason = "";
  if (sendable && !enabled) reason = "El envío a SUNAT está apagado en este servidor.";
  else if (sendable && !roleOk) reason = batch.kind === "RA" ? "Tu rol no permite enviar esta baja." : "Tu rol no permite enviar este resumen.";
  else if (sendable && queued) reason = "Ya está en la cola de envío.";
  return {
    send: sendable && enabled && roleOk && !queued,
    poll: batch.status === "EN_PROCESO" && Boolean(batch.ticket) && enabled && roleOk,
    cdr: Boolean(batch.status === "ACEPTADO" || batch.status === "RECHAZADO"),
    reason,
  };
}

/** Plazo para informar los comprobantes de una fecha. */
export function deadlineInfo(day) {
  if (day.future) return { tone: "error", text: "Fecha posterior a hoy" };
  if (day.expired) return { tone: "error", text: `Plazo vencido hace ${-day.daysLeft} día${day.daysLeft === -1 ? "" : "s"}` };
  if (day.daysLeft === 0) return { tone: "warn", text: "Vence hoy" };
  if (day.daysLeft <= 2) return { tone: "warn", text: `Vence en ${day.daysLeft} día${day.daysLeft === 1 ? "" : "s"}` };
  return { tone: "muted", text: `Quedan ${day.daysLeft} días` };
}

/** "3 boletas · 1 nota". */
export function dayCountLabel(day) {
  const parts = [];
  if (day.receipts) parts.push(`${day.receipts} boleta${day.receipts === 1 ? "" : "s"}`);
  if (day.creditNotes) parts.push(`${day.creditNotes} nota${day.creditNotes === 1 ? "" : "s"} de crédito`);
  return parts.join(" · ") || "Sin comprobantes";
}

/**
 * Si el día se puede generar ahora y, si no, por qué. El vencido no se bloquea aquí: la API decide
 * con el plazo configurado y devuelve el motivo.
 */
export function canGenerate(day, status) {
  if (!status?.canSend) return { ok: false, reason: "Tu rol no permite generar resúmenes." };
  if (day.future) return { ok: false, reason: "No se informa una fecha posterior a hoy." };
  if (day.expired) return { ok: false, reason: "Pasó el plazo para informar esta fecha. Revisa con tu contador cómo regularizarla." };
  if (day.missingReference?.length) {
    return { ok: false, reason: `Hay notas sin la boleta que modifican (${day.missingReference.join(", ")}); emítelas de nuevo para incluirlas.` };
  }
  return { ok: true, reason: "" };
}

/**
 * Cuerpos para POST /sunat/daily-summaries. Un resumen admite hasta `maxLines` comprobantes:
 * si el día tiene más, se parte en varios con cpeIds. Con el envío encendido, cada uno va a la cola.
 */
export function generateRequests(day, { maxLines = 500, send = false } = {}) {
  const extra = send ? { send: true, async: true } : {};
  if (day.count <= maxLines) return [{ referenceDate: day.referenceDate, ...extra }];
  const ids = day.documents.map((doc) => doc.id);
  const chunks = [];
  for (let i = 0; i < ids.length; i += maxLines) chunks.push({ referenceDate: day.referenceDate, cpeIds: ids.slice(i, i + maxLines), ...extra });
  return chunks;
}

/** Mensaje de un error de la API al generar, con los comprobantes que lo causan. */
export function generateErrorText(failure) {
  const problems = failure?.details?.problems;
  const conflicts = failure?.details?.conflicts;
  let extra = "";
  if (Array.isArray(problems) && problems.length) extra = ` ${problems.map((p) => `${p.fullNumber}: ${p.reason}`).join(" ")}`;
  else if (Array.isArray(conflicts) && conflicts.length) extra = ` Ya están en: ${conflicts.map((c) => `${c.fullNumber} (${c.identifier})`).join(", ")}.`;
  return `${failure?.message ?? "No se pudo generar el resumen."}${extra}`;
}

export function needsRefresh(batches, counts) {
  return batches.some((batch) => batch.status === "EN_PROCESO") || Boolean(counts && (counts.pending > 0 || counts.running > 0));
}
