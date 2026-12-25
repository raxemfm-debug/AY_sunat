import { api, apiBlob } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { formatMoney } from "./emission-form.js";
import { CPE_TYPE_LABELS, formatDate } from "./documents-form.js";
import { formatLimaDateTime, queueNotices } from "./sunat-queue-form.js";
import {
  BATCH_STATUS_LABELS, batchStatusDetail, batchStatusTone, canGenerate, dayCountLabel, deadlineInfo, generateErrorText,
  generateRequests, linesSummary, needsRefresh, parseIdentifier, REFRESH_MS, SUMMARIES_PAGE_SIZE, SUMMARY_STATUS_FILTERS,
  summariesQuery, summaryActions,
} from "./daily-summaries-form.js";

const filterMemory = new Map();

/**
 * Ventas › Resúmenes y bajas: boletas por informar agrupadas por fecha y los resúmenes diarios (RC)
 * con su estado de envío, ticket y constancia. Se vuelve a leer sola mientras SUNAT procesa un ticket.
 *
 * @param {{ company: { companyId: string, permissions: string[] }, isCurrent: () => boolean }} options
 */
export function renderDailySummaries(holder, { company, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const docHref = (id) => companyHref(company.companyId, `ventas/comprobantes/${id}`);
  let statusFilter = filterMemory.get(company.companyId) ?? "";
  let status = null;
  let pending = null;
  let batches = [];
  let hasMore = false;
  let queuedIds = [];
  let seq = 0;
  let timer = null;
  let busy = false;
  const opened = new Map(); // batchId → líneas ya cargadas

  holder.className = "settings-page queue-page summaries-page";

  const noticesHolder = h("div", { "aria-live": "polite" });
  const updated = h("span", { class: "muted small", "aria-live": "off" });
  const refreshButton = h("button", { type: "button", class: "btn ghost small-btn", on: { click: () => load() } }, "Actualizar");
  const actionMessage = h("p", { class: "small", role: "status", hidden: true });
  const pendingHolder = h("div", {});
  const pendingTitle = h("h2", { id: "rc-pendientes" }, "Boletas por informar");

  const statusSelect = h("select", { id: "rc-status" }, SUMMARY_STATUS_FILTERS.map((o) => h("option", { value: o.code }, o.label)));
  statusSelect.value = statusFilter;
  statusSelect.addEventListener("change", () => {
    statusFilter = statusSelect.value;
    filterMemory.set(company.companyId, statusFilter);
    load();
  });
  const batchesHolder = h("div", {});
  const more = h("button", { type: "button", class: "btn ghost", hidden: true, on: { click: () => loadMore() } }, "Cargar más");

  holder.removeAttribute("aria-busy");
  holder.replaceChildren(
    noticesHolder,
    h("section", { class: "card", "aria-labelledby": "rc-pendientes" },
      h("div", { class: "doc-head" }, pendingTitle, h("div", { class: "split-row" }, updated, refreshButton)),
      h("p", { class: "muted small" }, "Las boletas y sus notas de crédito no se envían una por una: se informan a SUNAT en un resumen diario por fecha de emisión."),
      actionMessage,
      pendingHolder),
    h("section", { class: "card", "aria-labelledby": "rc-lotes" },
      h("div", { class: "doc-head" }, h("h2", { id: "rc-lotes" }, "Resúmenes diarios")),
      h("div", { class: "filters", role: "group", "aria-label": "Filtrar resúmenes" },
        h("div", { class: "field" }, h("label", { for: "rc-status" }, "Estado"), statusSelect)),
      batchesHolder,
      h("div", { class: "form-actions inline" }, more)),
    h("p", { class: "muted small" }, "Las comunicaciones de baja (RA) se añadirán en esta misma pantalla."));

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (!isCurrent()) return;
    if (needsRefresh(batches, status?.counts)) timer = setTimeout(() => (document.hidden ? schedule() : load({ quiet: true })), REFRESH_MS);
  }

  async function load({ quiet = false } = {}) {
    const mySeq = ++seq;
    if (!quiet) { batchesHolder.setAttribute("aria-busy", "true"); pendingHolder.setAttribute("aria-busy", "true"); }
    refreshButton.disabled = true;
    try {
      const [nextStatus, nextPending, page, active] = await Promise.all([
        api(`${base}/sunat/queue-status`),
        api(`${base}/sunat/daily-summaries/pending`),
        api(`${base}/sunat/batches?${summariesQuery(statusFilter, 0, Math.max(SUMMARIES_PAGE_SIZE, batches.length))}`),
        // Para no ofrecer "Enviar" de un resumen que ya está en la cola.
        Promise.all(["PENDING", "RUNNING"].map((s) => api(`${base}/sunat/jobs?kind=SEND_BATCH&status=${s}&limit=200`))),
      ]);
      if (!isCurrent() || mySeq !== seq) return;
      status = nextStatus;
      pending = nextPending;
      const limit = Math.max(SUMMARIES_PAGE_SIZE, batches.length);
      hasMore = page.data.length > limit;
      batches = page.data.slice(0, limit);
      queuedIds = active.flatMap((r) => r.data.map((job) => job.targetId));
      draw();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      if (!quiet) batchesHolder.replaceChildren(h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) {
        batchesHolder.removeAttribute("aria-busy");
        pendingHolder.removeAttribute("aria-busy");
        refreshButton.disabled = false;
        schedule();
      }
    }
  }

  async function loadMore() {
    more.disabled = true;
    try {
      const page = await api(`${base}/sunat/batches?${summariesQuery(statusFilter, batches.length)}`);
      if (!isCurrent()) return;
      hasMore = page.data.length > SUMMARIES_PAGE_SIZE;
      const known = new Set(batches.map((b) => b.id));
      batches = batches.concat(page.data.slice(0, SUMMARIES_PAGE_SIZE).filter((b) => !known.has(b.id)));
      drawBatches();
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

  async function act(button, request, describeError = (f) => f.message) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    showMessage("");
    try {
      showMessage(await request());
    } catch (failure) {
      showMessage(describeError(failure), true);
    } finally {
      busy = false;
      button.disabled = false;
      if (isCurrent()) load({ quiet: true });
    }
  }

  function draw() {
    updated.textContent = `Actualizado ${new Date().toLocaleTimeString("es-PE", { timeZone: "America/Lima", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
    // Solo los avisos del servidor; los de trabajos fallidos se ven en Envíos a SUNAT.
    const notices = queueNotices({ ...status, counts: { ...status.counts, failed: 0 } });
    noticesHolder.replaceChildren(...notices.map((notice) => h("div", { class: `notice ${notice.tone}` }, notice.text,
      notice.link && company.permissions.includes("credentials:read")
        ? h("span", {}, " ", h("a", { href: companyHref(company.companyId, notice.link) }, "Ir a Certificado y Clave SOL")) : null)));
    drawPending();
    drawBatches();
  }

  function drawPending() {
    const days = pending.days;
    const total = days.reduce((n, day) => n + day.count, 0);
    pendingTitle.textContent = total ? `Boletas por informar (${total})` : "Boletas por informar";
    if (!days.length) {
      pendingHolder.replaceChildren(h("div", { class: "empty-state" }, h("p", {}, "No hay boletas ni notas de boleta pendientes de informar.")));
      return;
    }
    const sending = Boolean(status.sunatSendEnabled);
    const rows = days.map((day) => {
      const deadline = deadlineInfo(day);
      const check = canGenerate(day, status);
      const label = formatDate(day.referenceDate);
      const button = h("button", {
        type: "button", class: "btn primary small-btn", disabled: !check.ok,
        "aria-label": `${sending ? "Generar y enviar" : "Generar"} el resumen del ${label}`,
        on: { click: (event) => act(event.currentTarget, async () => {
          const requests = generateRequests(day, { maxLines: pending.maxLinesPerBatch, send: sending });
          const created = [];
          for (const body of requests) created.push((await api(`${base}/sunat/daily-summaries`, { method: "POST", body })).identifier);
          return sending
            ? `${created.join(", ")} quedó firmado y en la cola de envío a SUNAT.`
            : `${created.join(", ")} quedó firmado. Se enviará cuando el servidor tenga el envío a SUNAT encendido.`;
        }, generateErrorText) },
      }, sending ? "Generar y enviar" : "Generar");
      const docs = h("details", { class: "day-docs" },
        h("summary", {}, "Ver comprobantes"),
        h("ul", { class: "plain-list" }, day.documents.map((doc) => h("li", {},
          h("a", { href: docHref(doc.id), class: "mono" }, doc.fullNumber), " ",
          h("span", { class: "muted small" }, `${CPE_TYPE_LABELS[doc.cpeType] ?? doc.cpeType} · ${doc.clientName} · ${formatMoney(doc.totalPagar, doc.currency)}`)))));
      return h("tr", {},
        h("td", { class: "nowrap" }, h("strong", {}, label)),
        h("td", {}, dayCountLabel(day), docs),
        h("td", { class: "num mono nowrap" }, day.totals.map((t) => h("div", {}, formatMoney(t.total, t.currency)))),
        h("td", {}, h("span", { class: deadline.tone === "error" ? "error-text" : deadline.tone === "warn" ? "warn-text" : "muted" }, deadline.text)),
        h("td", {}, button, check.reason ? h("span", { class: "cell-sub" }, check.reason) : null));
    });
    pendingHolder.replaceChildren(
      h("div", { class: "table-scroll", role: "region", "aria-label": "Boletas por informar por fecha", tabindex: "0" },
        h("table", { class: "data-table queue-table" },
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Fecha de emisión"), h("th", { scope: "col" }, "Comprobantes"),
            h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col" }, "Plazo"), h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Acción")))),
          h("tbody", {}, rows))),
      h("p", { class: "muted small" }, `Plazo configurado: ${pending.maxDaysAfterIssue} días desde la emisión.`
        + (sending ? "" : " El envío a SUNAT está apagado: el resumen queda firmado y se envía después.")),
      ...(pending.truncated ? [h("p", { class: "notice warn" }, "Hay más pendientes de los que se muestran. Informa las fechas más antiguas primero.")] : []));
  }

  function drawBatches() {
    more.hidden = !hasMore;
    if (!batches.length) {
      batchesHolder.replaceChildren(h("div", { class: "empty-state" }, h("p", {}, statusFilter
        ? "No hay resúmenes con ese estado."
        : "Todavía no se generó ningún resumen diario.")));
      return;
    }
    batchesHolder.replaceChildren(h("div", { class: "table-scroll", role: "region", "aria-label": "Resúmenes diarios", tabindex: "0" },
      h("table", { class: "data-table queue-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Resumen"), h("th", { scope: "col" }, "Estado de envío"), h("th", { scope: "col" }, "Comprobantes"),
          h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Acciones")))),
        h("tbody", {}, batches.flatMap((batch) => batchRows(batch))))));
  }

  function batchRows(batch) {
    const actions = summaryActions(batch, status, { queuedIds });
    const generatedOn = parseIdentifier(batch.identifier)?.issueDate ?? batch.issueDate;
    const buttons = [];
    if (actions.send) {
      buttons.push(h("button", { type: "button", class: "btn primary small-btn", "aria-label": `Enviar ${batch.identifier} a SUNAT`,
        on: { click: (event) => act(event.currentTarget, async () => {
          await api(`${base}/sunat/batches/${encodeURIComponent(batch.id)}/send?async=true`, { method: "POST" });
          return `${batch.identifier} quedó en la cola de envío.`;
        }) } }, batch.status === "ERROR_ENVIO" ? "Reenviar" : "Enviar"));
    }
    if (actions.poll) {
      buttons.push(h("button", { type: "button", class: "btn ghost small-btn", "aria-label": `Consultar ahora el ticket de ${batch.identifier}`,
        on: { click: (event) => act(event.currentTarget, async () => {
          const result = await api(`${base}/sunat/batches/${encodeURIComponent(batch.id)}/status`, { method: "POST" });
          if (result.status === "EN_PROCESO") return `SUNAT aún procesa ${batch.identifier}; se volverá a consultar sola.`;
          return `${batch.identifier}: ${BATCH_STATUS_LABELS[result.status] ?? result.status}.`;
        }) } }, "Consultar ahora"));
    }
    buttons.push(fileButton(batch, "xml", "XML"));
    if (actions.cdr) buttons.push(fileButton(batch, "cdr", "CDR"));

    const linesCell = h("td", {}, linesSummary(batch));
    const toggle = h("button", { type: "button", class: "btn link small-btn", "aria-expanded": opened.has(batch.id) ? "true" : "false" }, opened.has(batch.id) ? "Ocultar" : "Ver");
    linesCell.append(" ", toggle);
    const detailRow = h("tr", { class: "detail-row", hidden: !opened.has(batch.id) }, h("td", { colspan: "4" }, linesList(opened.get(batch.id))));
    toggle.addEventListener("click", async () => {
      if (opened.has(batch.id)) {
        opened.delete(batch.id);
        detailRow.hidden = true;
        toggle.textContent = "Ver";
        toggle.setAttribute("aria-expanded", "false");
        return;
      }
      toggle.disabled = true;
      try {
        const detail = await api(`${base}/sunat/batches/${encodeURIComponent(batch.id)}`);
        opened.set(batch.id, detail.lines);
        detailRow.firstChild.replaceChildren(linesList(detail.lines));
        detailRow.hidden = false;
        toggle.textContent = "Ocultar";
        toggle.setAttribute("aria-expanded", "true");
      } catch (failure) {
        showMessage(failure.message, true);
      } finally {
        toggle.disabled = false;
      }
    });

    const timing = batch.resolvedAt ? `Respuesta ${formatLimaDateTime(batch.resolvedAt)}`
      : batch.sentAt ? `Enviado ${formatLimaDateTime(batch.sentAt)}` : `Generado ${formatLimaDateTime(batch.createdAt)}`;
    return [
      h("tr", {},
        h("td", {}, h("span", { class: "mono strong" }, batch.identifier),
          h("span", { class: "cell-sub" }, `Comprobantes del ${formatDate(batch.referenceDate)}${generatedOn !== batch.referenceDate ? ` · generado el ${formatDate(generatedOn)}` : ""}`)),
        h("td", { class: "result-cell" },
          h("span", { class: `pill ${batchStatusTone(batch.status)}` }, BATCH_STATUS_LABELS[batch.status] ?? batch.status),
          h("span", { class: `cell-sub${batch.status === "RECHAZADO" || batch.status === "ERROR_ENVIO" ? " error-text" : ""}` }, batchStatusDetail(batch)),
          h("span", { class: "cell-sub" }, `${timing}${batch.sendAttempts ? ` · ${batch.sendAttempts} envío${batch.sendAttempts === 1 ? "" : "s"}` : ""}`),
          actions.reason ? h("span", { class: "cell-sub" }, actions.reason) : null),
        linesCell,
        h("td", { class: "nowrap actions-cell" }, buttons)),
      detailRow,
    ];
  }

  function linesList(lines) {
    if (!lines) return h("span", { class: "muted small" }, "…");
    return h("ul", { class: "plain-list" }, lines.map((line) => h("li", {},
      h("a", { href: docHref(line.cpeId), class: "mono" }, line.fullNumber), " ",
      h("span", { class: "muted small" }, `${CPE_TYPE_LABELS[line.cpeType] ?? line.cpeType} · ${line.action === "VOID" ? `anulación${line.voidReason ? `: ${line.voidReason}` : ""}` : "informado"}`))));
  }

  function fileButton(batch, kind, label) {
    return h("button", { type: "button", class: "btn ghost small-btn", "aria-label": `Descargar ${label} de ${batch.identifier}`,
      on: { click: async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const blob = await apiBlob(`${base}/sunat/batches/${encodeURIComponent(batch.id)}/files/${kind}`);
          const url = URL.createObjectURL(blob);
          const link = h("a", { href: url, download: `${kind === "cdr" ? "R-" : ""}${batch.identifier}.xml` });
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (failure) {
          showMessage(`${label} de ${batch.identifier}: ${failure.message}`, true);
        } finally {
          button.disabled = false;
        }
      } } }, label);
  }

  load();
}
