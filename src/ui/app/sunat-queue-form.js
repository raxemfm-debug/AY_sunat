/**
 * Reglas puras de Ventas › Envíos a SUNAT: etiquetas, filtros, avisos de la cola y qué acciones
 * ofrece cada trabajo. Sin DOM, para poder probarlas con Vitest.
 */

export const JOB_KIND_LABELS = {
  SEND_CPE: "Envío de comprobante",
  SEND_BATCH: "Envío de resumen o baja",
  POLL_BATCH: "Consulta de ticket",
};
export const JOB_STATUS_LABELS = {
  PENDING: "Pendiente",
  RUNNING: "En curso",
  DONE: "Terminado",
  FAILED: "Fallido",
};
export const JOB_STATUS_FILTERS = [
  { code: "", label: "Todos los estados" },
  { code: "PENDING", label: "Pendientes" },
  { code: "RUNNING", label: "En curso" },
  { code: "FAILED", label: "Fallidos" },
  { code: "DONE", label: "Terminados" },
];
export const JOB_KIND_FILTERS = [
  { code: "", label: "Todos" },
  { code: "SEND_CPE", label: "Comprobantes" },
  { code: "SEND_BATCH", label: "Resúmenes y bajas" },
  { code: "POLL_BATCH", label: "Consultas de ticket" },
];
export const BATCH_STATUS_LABELS = {
  GENERADO: "Generado, sin enviar",
  EN_PROCESO: "SUNAT procesa el ticket",
  ACEPTADO: "Aceptado",
  ACEPTADO_CON_OBSERVACIONES: "Aceptado con observaciones",
  RECHAZADO: "Rechazado",
  ERROR_ENVIO: "Error de envío",
};
export const BATCH_KIND_LABELS = { RC: "Resumen diario", RA: "Comunicación de baja" };

export const JOBS_PAGE_SIZE = 25;
/** Mientras haya trabajos pendientes o en curso, la pantalla se vuelve a leer cada tanto. */
export const REFRESH_MS = 5_000;

export function jobStatusTone(status) {
  if (status === "DONE") return "ok";
  if (status === "FAILED") return "error";
  return "pending";
}

export const emptyJobFilters = () => ({ status: "", kind: "" });

export function jobsQuery(filters, offset = 0, limit = JOBS_PAGE_SIZE) {
  const params = new URLSearchParams();
  if (filters.status && JOB_STATUS_LABELS[filters.status]) params.set("status", filters.status);
  if (filters.kind && JOB_KIND_LABELS[filters.kind]) params.set("kind", filters.kind);
  params.set("limit", String(limit));
  if (offset) params.set("offset", String(offset));
  return params.toString();
}

export const hasActiveJobs = (counts) => Boolean(counts && (counts.pending > 0 || counts.running > 0));

/** "20/12/2026 21:02" en hora de Lima. */
export function formatLimaDateTime(iso) {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("es-PE", {
    timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour === "24" ? "00" : parts.hour}:${parts.minute}`;
}

/** "en 30 s", "hace 2 min", "ahora". */
export function relativeTime(iso, nowMs) {
  const at = Date.parse(iso ?? "");
  if (Number.isNaN(at)) return "";
  const diff = Math.round((at - nowMs) / 1000);
  const abs = Math.abs(diff);
  if (abs < 5) return "ahora";
  const text = abs < 60 ? `${abs} s` : abs < 3600 ? `${Math.round(abs / 60)} min` : abs < 86_400 ? `${Math.round(abs / 3600)} h` : `${Math.round(abs / 86_400)} d`;
  return diff > 0 ? `en ${text}` : `hace ${text}`;
}

/** "Intento 2 de 7" o "Consulta 3 de 20". */
export function jobProgress(job) {
  const noun = job.kind === "POLL_BATCH" ? "Consulta" : "Intento";
  if (job.status === "PENDING" && job.attempts === 0) return `Aún sin ${job.kind === "POLL_BATCH" ? "consultar" : "intentar"}`;
  return `${noun} ${job.attempts} de ${job.maxAttempts}`;
}

/** Qué pasa ahora con el trabajo, en una línea. */
export function jobTiming(job, nowMs) {
  if (job.status === "PENDING") {
    const at = Date.parse(job.runAt);
    if (at <= nowMs) return `Debía correr ${relativeTime(job.runAt, nowMs)}`.replace("Debía correr ahora", "Listo para correr");
    return `Próximo intento ${relativeTime(job.runAt, nowMs)}`;
  }
  if (job.status === "RUNNING") return "Un trabajador lo está procesando";
  const at = job.finishedAt ?? job.updatedAt;
  return `${job.status === "DONE" ? "Terminó" : "Falló"} ${formatLimaDateTime(at)}`;
}

/** Nombre de lo que se envía o consulta. */
export function targetLabel(job) {
  const target = job.target;
  if (!target?.label) return job.kind === "SEND_CPE" ? "Comprobante eliminado" : "Lote eliminado";
  return target.label;
}

export function targetSubtitle(job) {
  const target = job.target;
  if (!target?.label) return JOB_KIND_LABELS[job.kind];
  if (target.kind === "BATCH") {
    const kind = BATCH_KIND_LABELS[target.type] ?? target.type;
    return `${JOB_KIND_LABELS[job.kind]} · ${kind}${target.ticket ? ` · ticket ${target.ticket}` : ""}`;
  }
  return `${JOB_KIND_LABELS[job.kind]}${target.clientName ? ` · ${target.clientName}` : ""}`;
}

/** Una comunicación de baja (RA) también exige poder dar de baja. */
function canActOnTarget(job, status) {
  if (!status?.canSend) return false;
  if (job.target?.kind === "BATCH" && job.target.type === "RA" && !status.canVoid) return false;
  return true;
}

/**
 * Acciones que ofrece la fila. La API valida igual: esto solo evita botones que fallarían.
 * @returns {{ retry: boolean, pollNow: boolean }}
 */
export function jobActions(job, status) {
  const allowed = Boolean(status?.sunatSendEnabled) && canActOnTarget(job, status);
  const targetGone = !job.target?.label;
  return {
    retry: allowed && !targetGone && job.status === "FAILED",
    pollNow: allowed && !targetGone && job.kind === "POLL_BATCH" && job.status === "PENDING" && job.target?.status === "EN_PROCESO" && Boolean(job.target?.ticket),
  };
}

/** Avisos de la cabecera según la configuración del servidor y la cola. */
export function queueNotices(status) {
  if (!status) return [];
  const notices = [];
  if (!status.sunatSendEnabled) {
    notices.push({ tone: "warn", text: "El envío a SUNAT está apagado en este servidor. Los comprobantes quedan firmados sin enviar. Para enviar, pon SUNAT_SEND_ENABLED=true en el .env y reinicia la API." });
  } else if (status.sunatEnvironment === "beta") {
    notices.push({ tone: "info", text: "Ambiente de pruebas (beta): SUNAT responde, pero estos envíos no tienen validez tributaria." });
  }
  if (status.sunatSendEnabled && status.sunatEnvironment === "production" && status.solCredentialsMissing) {
    notices.push({ tone: "warn", text: "Falta la Clave SOL de esta empresa: en producción no se puede enviar hasta registrarla en Configuración › Certificado y Clave SOL.", link: "configuracion/credenciales" });
  }
  if (status.counts?.overdue > 0) {
    const n = status.counts.overdue;
    notices.push({ tone: "warn", text: `${n} ${n === 1 ? "trabajo lleva" : "trabajos llevan"} más de 2 minutos esperando. Parece que ningún trabajador está tomando la cola: si la API corre con SUNAT_QUEUE_WORKER=false, inicia \`npm run worker\` en otra terminal.` });
  }
  if (status.counts?.failed > 0) {
    const n = status.counts.failed;
    notices.push({ tone: "error", text: `${n} ${n === 1 ? "trabajo falló" : "trabajos fallaron"} y no se ${n === 1 ? "reintentará" : "reintentarán"} solo${n === 1 ? "" : "s"}. Revisa el motivo y usa «Reintentar» cuando lo corrijas.` });
  }
  return notices;
}

/**
 * Facturas y notas de facturas firmadas que aún no se enviaron ni están en la cola.
 * Las boletas y sus notas se informan en el resumen diario (Resúmenes y bajas).
 */
export function pendingToSend(docs, activeTargetIds) {
  const active = new Set(activeTargetIds);
  return docs
    .filter((doc) => doc.status === "FIRMADO_XML" && (doc.cpeType === "01" || (doc.cpeType === "07" && doc.series?.startsWith("F"))))
    .filter((doc) => !active.has(doc.id))
    .sort((a, b) => `${a.issueDate}${a.fullNumber}`.localeCompare(`${b.issueDate}${b.fullNumber}`));
}

/** Días desde la emisión hasta hoy (Lima); SUNAT da un plazo para enviar facturas. */
export function daysSince(issueDate, today) {
  const a = Date.parse(`${issueDate}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86_400_000);
}
