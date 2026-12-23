import { api } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { formatMoney, todayLima } from "./emission-form.js";
import { CPE_TYPE_LABELS, DOC_STATUS_LABELS, formatDate } from "./documents-form.js";
import {
  BATCH_STATUS_LABELS, daysSince, emptyJobFilters, hasActiveJobs, JOB_KIND_FILTERS, JOB_STATUS_FILTERS, JOB_STATUS_LABELS,
  jobActions, jobProgress, JOBS_PAGE_SIZE, jobsQuery, jobStatusTone, jobTiming, pendingToSend, queueNotices, REFRESH_MS,
  targetLabel, targetSubtitle,
} from "./sunat-queue-form.js";

const filterMemory = new Map();

/**
 * Ventas › Envíos a SUNAT: estado de la cola, facturas por enviar, trabajos con sus reintentos y
 * consultas de ticket. Se vuelve a leer sola mientras haya trabajos pendientes o en curso.
 *
 * @param {{ company: { companyId: string, permissions: string[] }, isCurrent: () => boolean }} options
 */
export function renderSunatQueue(holder, { company, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const docHref = (id) => companyHref(company.companyId, `ventas/comprobantes/${id}`);
  const filters = { ...(filterMemory.get(company.companyId) ?? emptyJobFilters()) };
  let status = null;
  let jobs = [];
  let hasMore = false;
  let toSend = [];
  let seq = 0;
  let timer = null;
  let busy = false;

  holder.className = "settings-page queue-page";

  const noticesHolder = h("div", { "aria-live": "polite" });
  const countersHolder = h("div", { class: "queue-counters" });
  const updated = h("span", { class: "muted small", "aria-live": "off" });
  const refreshButton = h("button", { type: "button", class: "btn ghost small-btn", on: { click: () => load() } }, "Actualizar");
  const actionMessage = h("p", { class: "small", role: "status", hidden: true });

  const statusSelect = h("select", { id: "job-status" }, JOB_STATUS_FILTERS.map((o) => h("option", { value: o.code }, o.label)));
  const kindSelect = h("select", { id: "job-kind" }, JOB_KIND_FILTERS.map((o) => h("option", { value: o.code }, o.label)));
  statusSelect.value = filters.status;
  kindSelect.value = filters.kind;
  for (const select of [statusSelect, kindSelect]) select.addEventListener("change", () => setFilters({ status: statusSelect.value, kind: kindSelect.value }));

  const sendCard = h("section", { class: "card", "aria-labelledby": "envio-pendientes", hidden: true });
  const jobsHolder = h("div", {});
  const more = h("button", { type: "button", class: "btn ghost", hidden: true, on: { click: () => loadMoreJobs() } }, "Cargar más");

  holder.removeAttribute("aria-busy");
  holder.replaceChildren(
    noticesHolder,
    h("section", { class: "card", "aria-labelledby": "cola-estado" },
      h("div", { class: "doc-head" }, h("h2", { id: "cola-estado" }, "Cola de envío"), h("div", { class: "split-row" }, updated, refreshButton)),
      countersHolder, actionMessage),
    sendCard,
    h("section", { class: "card", "aria-labelledby": "cola-trabajos" },
      h("div", { class: "doc-head" }, h("h2", { id: "cola-trabajos" }, "Trabajos")),
      h("div", { class: "filters", role: "group", "aria-label": "Filtrar trabajos" },
        h("div", { class: "field" }, h("label", { for: "job-status" }, "Estado"), statusSelect),
        h("div", { class: "field" }, h("label", { for: "job-kind" }, "Tipo"), kindSelect)),
      jobsHolder,
      h("div", { class: "form-actions inline" }, more)));

  function setFilters(next) {
    Object.assign(filters, next);
    statusSelect.value = filters.status;
    kindSelect.value = filters.kind;
    filterMemory.set(company.companyId, { ...filters });
    load();
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (!isCurrent()) return;
    if (hasActiveJobs(status?.counts)) timer = setTimeout(() => (document.hidden ? schedule() : load({ quiet: true })), REFRESH_MS);
  }

  async function load({ quiet = false } = {}) {
    const mySeq = ++seq;
    if (!quiet) jobsHolder.setAttribute("aria-busy", "true");
    refreshButton.disabled = true;
    try {
      const canSendNow = company.permissions.includes("cpe:send_sunat");
      const [nextStatus, page, active, docs] = await Promise.all([
        api(`${base}/sunat/queue-status`),
        api(`${base}/sunat/jobs?${jobsQuery(filters, 0, Math.max(JOBS_PAGE_SIZE, jobs.length))}`),
        // Para no ofrecer "Enviar" de lo que ya está en la cola.
        Promise.all(["PENDING", "RUNNING"].map((s) => api(`${base}/sunat/jobs?kind=SEND_CPE&status=${s}&limit=200`))),
        canSendNow
          ? Promise.all(["01", "07"].map((type) => api(`${base}/cpe?status=FIRMADO_XML&cpeType=${type}&limit=200`)))
          : Promise.resolve([]),
      ]);
      if (!isCurrent() || mySeq !== seq) return;
      status = nextStatus;
      jobs = page.data;
      hasMore = Boolean(page.hasMore);
      toSend = pendingToSend(docs.flatMap((d) => d.data), active.flatMap((r) => r.data.map((job) => job.targetId)));
      draw();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      if (!quiet) jobsHolder.replaceChildren(h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) { jobsHolder.removeAttribute("aria-busy"); refreshButton.disabled = false; }
      if (mySeq === seq) schedule();
    }
  }

  async function loadMoreJobs() {
    more.disabled = true;
    try {
      const page = await api(`${base}/sunat/jobs?${jobsQuery(filters, jobs.length)}`);
      if (!isCurrent()) return;
      const known = new Set(jobs.map((job) => job.id));
      jobs = jobs.concat(page.data.filter((job) => !known.has(job.id)));
      hasMore = Boolean(page.hasMore);
      drawJobs();
    } catch (failure) {
      showMessage(failure.message, true);
    } finally {
      more.disabled = false;
    }
  }

  function showMessage(text, isError = false) {
    actionMessage.textContent = text;
    actionMessage.className = isError ? "field-error" : "small";
    actionMessage.setAttribute("role", isError ? "alert" : "status");
    actionMessage.hidden = !text;
  }

  async function act(button, label, request, success) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    showMessage("");
    try {
      await request();
      showMessage(success);
    } catch (failure) {
      showMessage(`${label}: ${failure.message}`, true);
    } finally {
      busy = false;
      button.disabled = false;
      if (isCurrent()) load({ quiet: true });
    }
  }

  function draw() {
    updated.textContent = `Actualizado ${new Date().toLocaleTimeString("es-PE", { timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
    noticesHolder.replaceChildren(...queueNotices(status).map((notice) => h("div", { class: `notice ${notice.tone}` }, notice.text,
      notice.link && company.permissions.includes("credentials:read")
        ? h("span", {}, " ", h("a", { href: companyHref(company.companyId, notice.link) }, "Ir a Certificado y Clave SOL")) : null)));
    const counts = status.counts;
    countersHolder.replaceChildren(...[
      ["PENDING", counts.pending], ["RUNNING", counts.running], ["FAILED", counts.failed], ["DONE", counts.done],
    ].map(([code, n]) => h("button", {
      type: "button", class: `counter ${jobStatusTone(code)}${filters.status === code ? " active" : ""}`, "aria-pressed": filters.status === code ? "true" : "false",
      on: { click: () => setFilters({ status: filters.status === code ? "" : code }) },
    }, h("strong", { class: "mono" }, String(n)), h("span", {}, JOB_STATUS_FILTERS.find((o) => o.code === code).label))));
    drawToSend();
    drawJobs();
  }

  function drawToSend() {
    const canSend = status.canSend && status.sunatSendEnabled;
    sendCard.hidden = !company.permissions.includes("cpe:send_sunat") || toSend.length === 0;
    if (sendCard.hidden) return;
    const today = todayLima();
    sendCard.replaceChildren(
      h("div", { class: "doc-head" }, h("h2", { id: "envio-pendientes" }, `Por enviar (${toSend.length})`)),
      h("p", { class: "muted small" }, "Facturas y sus notas de crédito firmadas que aún no se enviaron a SUNAT. Las boletas se informan en Resúmenes y bajas."),
      h("div", { class: "table-scroll", role: "region", "aria-label": "Comprobantes por enviar", tabindex: "0" },
        h("table", { class: "data-table queue-table" },
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Comprobante"), h("th", { scope: "col" }, "Emisión"), h("th", { scope: "col" }, "Cliente"),
            h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Acción")))),
          h("tbody", {}, toSend.map((doc) => {
            const days = daysSince(doc.issueDate, today);
            const send = h("button", { type: "button", class: "btn primary small-btn", disabled: !canSend, "aria-label": `Enviar ${doc.fullNumber} a SUNAT`,
              on: { click: (event) => act(event.currentTarget, doc.fullNumber,
                () => api(`${base}/cpe/${encodeURIComponent(doc.id)}/send`, { method: "POST" }),
                `${doc.fullNumber} quedó en la cola de envío.`) } }, "Enviar");
            return h("tr", {},
              h("td", {}, h("a", { href: docHref(doc.id), class: "mono strong" }, doc.fullNumber), h("span", { class: "cell-sub" }, CPE_TYPE_LABELS[doc.cpeType] ?? doc.cpeType)),
              h("td", { class: "nowrap" }, formatDate(doc.issueDate), days > 0 ? h("span", { class: `cell-sub${days >= 3 ? " warn-text" : ""}` }, `hace ${days} día${days === 1 ? "" : "s"}`) : h("span", { class: "cell-sub" }, "hoy")),
              h("td", { class: "client-cell" }, doc.clientName),
              h("td", { class: "num mono nowrap" }, formatMoney(doc.totalPagar, doc.currency)),
              h("td", { class: "nowrap" }, send));
          })))),
      ...(canSend ? [] : [h("p", { class: "muted small" }, status.sunatSendEnabled ? "Tu rol no permite enviar a SUNAT." : "Se podrán enviar cuando el servidor tenga el envío a SUNAT encendido.")]));
  }

  function drawJobs() {
    more.hidden = !hasMore;
    if (jobs.length === 0) {
      const filtered = filters.status || filters.kind;
      jobsHolder.replaceChildren(h("div", { class: "empty-state" }, h("p", {}, filtered
        ? "No hay trabajos con esos filtros."
        : "Todavía no hay envíos en la cola. Al emitir con envío a SUNAT, o al pulsar «Enviar», aparecen aquí.")));
      return;
    }
    const now = Date.now();
    jobsHolder.replaceChildren(h("div", { class: "table-scroll", role: "region", "aria-label": "Trabajos de la cola", tabindex: "0" },
      h("table", { class: "data-table queue-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Qué"), h("th", { scope: "col" }, "Estado"), h("th", { scope: "col" }, "Cuándo"),
          h("th", { scope: "col" }, "Resultado"), h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Acciones")))),
        h("tbody", {}, jobs.map((job) => jobRow(job, now))))));
  }

  function jobRow(job, now) {
    const target = job.target ?? {};
    const actions = jobActions(job, status);
    const label = targetLabel(job);
    const name = target.kind === "CPE" && target.label
      ? h("a", { href: docHref(job.targetId), class: "mono strong" }, label)
      : h("span", { class: target.label ? "mono strong" : "muted" }, label);
    const targetState = target.status
      ? h("span", { class: "cell-sub" }, target.kind === "CPE"
        ? `${CPE_TYPE_LABELS[target.type] ?? target.type ?? ""} · ${DOC_STATUS_LABELS[target.status] ?? target.status}`
        : BATCH_STATUS_LABELS[target.status] ?? target.status)
      : null;
    const result = [];
    if (job.status === "FAILED" || (job.lastError && job.status !== "DONE")) {
      result.push(h("span", { class: job.status === "FAILED" ? "error-text" : "" }, `${job.status === "FAILED" ? "" : "Error anterior: "}${job.lastErrorCode ? `${job.lastErrorCode}: ` : ""}${job.lastError ?? ""}`));
    }
    if (job.result) result.push(h("span", { class: "cell-sub" }, job.result));
    if (!result.length) result.push(h("span", { class: "muted" }, "—"));

    const buttons = [];
    if (actions.retry) {
      buttons.push(h("button", { type: "button", class: "btn ghost small-btn", "aria-label": `Reintentar ${label}`,
        on: { click: (event) => act(event.currentTarget, label,
          () => api(`${base}/sunat/jobs/${encodeURIComponent(job.id)}/retry`, { method: "POST" }),
          `${label} volvió a la cola con los intentos a cero.`) } }, "Reintentar"));
    }
    if (actions.pollNow) {
      buttons.push(h("button", { type: "button", class: "btn ghost small-btn", "aria-label": `Consultar ahora el ticket de ${label}`,
        on: { click: (event) => act(event.currentTarget, label,
          async () => {
            const batch = await api(`${base}/sunat/batches/${encodeURIComponent(job.targetId)}/status`, { method: "POST" });
            if (batch.status === "EN_PROCESO") throw new Error("SUNAT aún procesa el ticket; la cola volverá a consultar sola.");
          },
          `SUNAT respondió el ticket de ${label}.`) } }, "Consultar ahora"));
    }

    return h("tr", {},
      h("td", {}, name, h("span", { class: "cell-sub" }, targetSubtitle(job)), targetState),
      h("td", {}, h("span", { class: `pill ${jobStatusTone(job.status)}` }, JOB_STATUS_LABELS[job.status] ?? job.status), h("span", { class: "cell-sub" }, jobProgress(job))),
      h("td", { class: "nowrap" }, jobTiming(job, now), h("span", { class: "cell-sub" }, `Creado ${formatLimaShort(job.createdAt)}`)),
      h("td", { class: "result-cell" }, result),
      h("td", { class: "nowrap" }, buttons));
  }

  load();
}

function formatLimaShort(iso) {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

