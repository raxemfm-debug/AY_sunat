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
import {
  DESTINATION_LABELS, filterCandidates, planText, selectionWarnings, VOID_PATH, VOID_REASON_MAX, voidAbility, voidDeadline,
  voidErrorText, voidingPlan, voidingRequests, validateReason,
} from "./voidings-form.js";

const filterMemory = new Map();

/**
 * Ventas › Resúmenes y bajas: boletas por informar agrupadas por fecha, los resúmenes diarios (RC),
 * la baja de comprobantes aceptados y las comunicaciones de baja (RA), cada lote con su estado de
 * envío, ticket y constancia. Se vuelve a leer sola mientras SUNAT procesa un ticket.
 * Con `rest` = "baja/<cpeId>" llega con ese comprobante ya elegido para darlo de baja.
 *
 * @param {{ company: { companyId: string, permissions: string[] }, rest?: string, isCurrent: () => boolean }} options
 */
export function renderDailySummaries(holder, { company, rest = "", isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const docHref = (id) => companyHref(company.companyId, `ventas/comprobantes/${id}`);
  const canVoidRole = company.permissions.includes("cpe:void");
  let status = null;
  let pending = null;
  let candidates = null;
  let queuedIds = [];
  const preselect = rest.startsWith(`${VOID_PATH}/`) ? rest.slice(VOID_PATH.length + 1) : "";
  const selected = new Set(preselect ? [preselect] : []);
  let preselectSeen = !preselect;
  let search = "";
  let confirming = false;
  /** Una lista por tipo de lote: resúmenes diarios (RC) y comunicaciones de baja (RA). */
  const lists = {
    RC: { kind: "RC", filter: filterMemory.get(`${company.companyId}|RC`) ?? "", batches: [], hasMore: false },
    RA: { kind: "RA", filter: filterMemory.get(`${company.companyId}|RA`) ?? "", batches: [], hasMore: false },
  };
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

  for (const list of Object.values(lists)) {
    const id = list.kind.toLowerCase();
    list.select = h("select", { id: `${id}-status` }, SUMMARY_STATUS_FILTERS.map((o) => h("option", { value: o.code }, o.label)));
    list.select.value = list.filter;
    list.select.addEventListener("change", () => {
      list.filter = list.select.value;
      filterMemory.set(`${company.companyId}|${list.kind}`, list.filter);
      load();
    });
    list.holder = h("div", {});
    list.more = h("button", { type: "button", class: "btn ghost", hidden: true, on: { click: () => loadMore(list) } }, "Cargar más");
  }
  const listSection = (list, title, intro) => h("section", { class: "card", "aria-labelledby": `${list.kind.toLowerCase()}-lotes` },
    h("div", { class: "doc-head" }, h("h2", { id: `${list.kind.toLowerCase()}-lotes` }, title)),
    intro ? h("p", { class: "muted small" }, intro) : null,
    h("div", { class: "filters", role: "group", "aria-label": `Filtrar ${title.toLowerCase()}` },
      h("div", { class: "field" }, h("label", { for: `${list.kind.toLowerCase()}-status` }, "Estado"), list.select)),
    list.holder,
    h("div", { class: "form-actions inline" }, list.more));

  // Baja de comprobantes aceptados.
  const voidTitle = h("h2", { id: "baja-titulo" }, "Dar de baja comprobantes");
  const voidMessage = h("p", { class: "small", role: "status", hidden: true });
  const voidSearch = h("input", { id: "baja-buscar", type: "search", autocomplete: "off", placeholder: "Número, cliente o documento" });
  voidSearch.addEventListener("input", () => { search = voidSearch.value; drawCandidates(); });
  const voidListHolder = h("div", {});
  const reasonInput = h("input", { id: "baja-motivo", type: "text", maxlength: String(VOID_REASON_MAX), autocomplete: "off", placeholder: "Ej.: Error en el RUC del cliente" });
  const reasonError = h("p", { class: "field-error", id: "baja-motivo-error", hidden: true });
  reasonInput.addEventListener("input", () => { reasonError.hidden = true; if (confirming) { confirming = false; } drawVoidActions(); });
  const voidActions = h("div", {});
  const voidSection = h("section", { class: "card", "aria-labelledby": "baja-titulo" },
    h("div", { class: "doc-head" }, voidTitle),
    h("p", { class: "muted small" }, "Solo se dan de baja comprobantes aceptados por SUNAT y dentro del plazo. Las facturas y sus notas van en una comunicación de baja (RA); las boletas y sus notas, en un resumen diario que las anula."),
    voidMessage,
    h("div", { class: "filters", role: "group", "aria-label": "Buscar comprobantes para dar de baja" },
      h("div", { class: "field" }, h("label", { for: "baja-buscar" }, "Buscar"), voidSearch)),
    voidListHolder,
    h("div", { class: "field" }, h("label", { for: "baja-motivo" }, "Motivo de la baja"), reasonInput,
      h("span", { class: "muted small" }, `Se envía a SUNAT con cada comprobante. Hasta ${VOID_REASON_MAX} caracteres.`), reasonError),
    voidActions);

  holder.removeAttribute("aria-busy");
  holder.replaceChildren(
    noticesHolder,
    h("section", { class: "card", "aria-labelledby": "rc-pendientes" },
      h("div", { class: "doc-head" }, pendingTitle, h("div", { class: "split-row" }, updated, refreshButton)),
      h("p", { class: "muted small" }, "Las boletas y sus notas de crédito no se envían una por una: se informan a SUNAT en un resumen diario por fecha de emisión."),
      actionMessage,
      pendingHolder),
    listSection(lists.RC, "Resúmenes diarios", ""),
    ...(canVoidRole ? [voidSection] : []),
    listSection(lists.RA, "Comunicaciones de baja", "Bajas de facturas y sus notas. Las bajas de boletas aparecen en Resúmenes diarios."));

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (!isCurrent()) return;
    if (needsRefresh([...lists.RC.batches, ...lists.RA.batches], status?.counts)) timer = setTimeout(() => (document.hidden ? schedule() : load({ quiet: true })), REFRESH_MS);
  }

  async function load({ quiet = false } = {}) {
    const mySeq = ++seq;
    const holders = [pendingHolder, lists.RC.holder, lists.RA.holder, voidListHolder];
    if (!quiet) holders.forEach((el) => el.setAttribute("aria-busy", "true"));
    refreshButton.disabled = true;
    try {
      const size = (list) => Math.max(SUMMARIES_PAGE_SIZE, list.batches.length);
      const [nextStatus, nextPending, rcPage, raPage, nextCandidates, active] = await Promise.all([
        api(`${base}/sunat/queue-status`),
        api(`${base}/sunat/daily-summaries/pending`),
        api(`${base}/sunat/batches?${summariesQuery(lists.RC.filter, 0, size(lists.RC), "RC")}`),
        api(`${base}/sunat/batches?${summariesQuery(lists.RA.filter, 0, size(lists.RA), "RA")}`),
        canVoidRole ? api(`${base}/sunat/voidings/candidates`) : Promise.resolve(null),
        // Para no ofrecer "Enviar" de un lote que ya está en la cola.
        Promise.all(["PENDING", "RUNNING"].map((s) => api(`${base}/sunat/jobs?kind=SEND_BATCH&status=${s}&limit=200`))),
      ]);
      if (!isCurrent() || mySeq !== seq) return;
      status = nextStatus;
      pending = nextPending;
      for (const [list, page] of [[lists.RC, rcPage], [lists.RA, raPage]]) {
        const limit = size(list);
        list.hasMore = page.data.length > limit;
        list.batches = page.data.slice(0, limit);
      }
      candidates = nextCandidates;
      if (candidates) {
        // Lo elegido que ya no se puede dar de baja (otra persona la pidió, venció el plazo) se suelta.
        const available = new Set(candidates.documents.filter((doc) => !doc.blockedReason).map((doc) => doc.id));
        if (!preselectSeen) {
          preselectSeen = true;
          if (!available.has(preselect)) showVoidMessage("Ese comprobante ya no se puede dar de baja aquí: no está aceptado, venció el plazo o ya tiene una baja en curso.", true);
        }
        for (const id of [...selected]) if (!available.has(id)) selected.delete(id);
      }
      queuedIds = active.flatMap((r) => r.data.map((job) => job.targetId));
      draw();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      if (!quiet) lists.RC.holder.replaceChildren(h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) {
        holders.forEach((el) => el.removeAttribute("aria-busy"));
        refreshButton.disabled = false;
        schedule();
      }
    }
  }

  async function loadMore(list) {
    list.more.disabled = true;
    try {
      const page = await api(`${base}/sunat/batches?${summariesQuery(list.filter, list.batches.length, SUMMARIES_PAGE_SIZE, list.kind)}`);
      if (!isCurrent()) return;
      list.hasMore = page.data.length > SUMMARIES_PAGE_SIZE;
      const known = new Set(list.batches.map((b) => b.id));
      list.batches = list.batches.concat(page.data.slice(0, SUMMARIES_PAGE_SIZE).filter((b) => !known.has(b.id)));
      drawBatches(list);
    } catch (failure) {
      showMessage(failure.message, true);
    } finally {
      list.more.disabled = false;
    }
  }

  function showVoidMessage(text, isError = false) {
    voidMessage.textContent = text;
    voidMessage.className = isError ? "field-error" : "small";
    voidMessage.setAttribute("role", isError ? "alert" : "status");
    voidMessage.hidden = !text;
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
    drawBatches(lists.RC);
    drawBatches(lists.RA);
    if (candidates) drawCandidates();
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

  function drawBatches(list) {
    list.more.hidden = !list.hasMore;
    const ra = list.kind === "RA";
    if (!list.batches.length) {
      list.holder.replaceChildren(h("div", { class: "empty-state" }, h("p", {}, list.filter
        ? (ra ? "No hay comunicaciones de baja con ese estado." : "No hay resúmenes con ese estado.")
        : (ra ? "Todavía no se generó ninguna comunicación de baja." : "Todavía no se generó ningún resumen diario."))));
      return;
    }
    list.holder.replaceChildren(h("div", { class: "table-scroll", role: "region", "aria-label": ra ? "Comunicaciones de baja" : "Resúmenes diarios", tabindex: "0" },
      h("table", { class: "data-table queue-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, ra ? "Comunicación" : "Resumen"), h("th", { scope: "col" }, "Estado de envío"), h("th", { scope: "col" }, "Comprobantes"),
          h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Acciones")))),
        h("tbody", {}, list.batches.flatMap((batch) => batchRows(batch))))));
  }

  function drawCandidates() {
    const docs = candidates.documents;
    const ability = voidAbility(status);
    voidTitle.textContent = docs.length ? `Dar de baja comprobantes (${docs.length})` : "Dar de baja comprobantes";
    if (!docs.length) {
      voidListHolder.replaceChildren(h("div", { class: "empty-state" }, h("p", {}, `No hay comprobantes aceptados de los últimos ${candidates.maxDaysAfterIssue} días que se puedan dar de baja.`)));
      drawVoidActions();
      return;
    }
    const shown = filterCandidates(docs, search);
    const rows = shown.map((doc) => {
      const deadline = voidDeadline(doc);
      const disabled = !ability.ok || Boolean(doc.blockedReason);
      const box = h("input", { type: "checkbox", id: `baja-${doc.id}`, checked: selected.has(doc.id), disabled,
        "aria-label": `Elegir ${doc.fullNumber} para darlo de baja` });
      box.addEventListener("change", () => {
        if (box.checked) selected.add(doc.id); else selected.delete(doc.id);
        confirming = false;
        drawVoidActions();
      });
      return h("tr", { class: selected.has(doc.id) ? "selected-row" : "" },
        h("td", { class: "check-cell" }, box),
        h("td", {}, h("a", { href: docHref(doc.id), class: "mono" }, doc.fullNumber),
          h("span", { class: "cell-sub" }, `${CPE_TYPE_LABELS[doc.cpeType] ?? doc.cpeType} · ${doc.clientName}`)),
        h("td", { class: "nowrap" }, formatDate(doc.issueDate),
          h("span", { class: `cell-sub ${deadline.tone === "error" ? "error-text" : deadline.tone === "warn" ? "warn-text" : "muted"}` }, deadline.text)),
        h("td", { class: "num mono nowrap" }, formatMoney(doc.totalPagar, doc.currency)),
        h("td", {}, DESTINATION_LABELS[doc.destination] ?? doc.destination,
          doc.blockedReason ? h("span", { class: "cell-sub error-text" }, doc.blockedReason) : null,
          doc.creditNotes.length ? h("span", { class: "cell-sub warn-text" }, `Tiene nota${doc.creditNotes.length === 1 ? "" : "s"}: ${doc.creditNotes.join(", ")}`) : null));
    });
    voidListHolder.replaceChildren(
      shown.length
        ? h("div", { class: "table-scroll", role: "region", "aria-label": "Comprobantes que se pueden dar de baja", tabindex: "0" },
          h("table", { class: "data-table queue-table void-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Elegir")), h("th", { scope: "col" }, "Comprobante"),
              h("th", { scope: "col" }, "Emisión y plazo"), h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col" }, "Se informa en"))),
            h("tbody", {}, rows)))
        : h("p", { class: "muted small" }, "Ningún comprobante coincide con la búsqueda."),
      ...(candidates.truncated ? [h("p", { class: "notice warn" }, "Hay más comprobantes de los que se muestran; busca por número para encontrarlo.")] : []),
      ...(ability.ok ? [] : [h("p", { class: "muted small" }, ability.reason)]));
    drawVoidActions();
  }

  function drawVoidActions() {
    if (!candidates) return;
    const ability = voidAbility(status);
    const chosen = candidates.documents.filter((doc) => selected.has(doc.id));
    const plan = voidingPlan(chosen);
    const label = ability.send ? "Dar de baja y enviar" : "Generar la baja";
    const parts = [];
    if (chosen.length) {
      parts.push(h("p", { class: "small" }, `${chosen.length} elegido${chosen.length === 1 ? "" : "s"}. ${planText(plan)}`));
      for (const text of selectionWarnings(chosen)) parts.push(h("p", { class: "notice warn" }, text));
    }
    if (!ability.send && ability.ok) parts.push(h("p", { class: "muted small" }, "El envío a SUNAT está apagado o tu rol no permite enviar: la baja queda firmada y se envía después."));
    if (!confirming) {
      parts.push(h("div", { class: "form-actions inline" },
        h("button", { type: "button", class: "btn danger-solid", disabled: !ability.ok || !chosen.length, on: { click: () => {
          const check = validateReason(reasonInput.value);
          if (!check.ok) {
            reasonError.textContent = check.error;
            reasonError.hidden = false;
            reasonInput.focus();
            return;
          }
          confirming = true;
          drawVoidActions();
        } } }, label),
        chosen.length ? h("button", { type: "button", class: "btn ghost", on: { click: () => { selected.clear(); drawCandidates(); } } }, "Quitar selección") : null));
    } else {
      const reason = validateReason(reasonInput.value).reason;
      const confirmButton = h("button", { type: "button", class: "btn danger-solid", on: { click: () => submitVoiding(confirmButton, chosen, reason, ability.send) } }, "Confirmar la baja");
      parts.push(h("div", { class: "notice warn", role: "alert" },
        h("p", {}, h("strong", {}, `Vas a dar de baja ${chosen.length === 1 ? chosen[0].fullNumber : `${chosen.length} comprobantes`}. `),
          "Cuando SUNAT acepte la baja ya no se puede revertir; si fue por error, tendrás que emitir un comprobante nuevo."),
        h("p", { class: "small" }, `Motivo: ${reason}`),
        h("div", { class: "form-actions inline" }, confirmButton,
          h("button", { type: "button", class: "btn ghost", on: { click: () => { confirming = false; drawVoidActions(); } } }, "Cancelar"))));
      setTimeout(() => confirmButton.focus(), 0);
    }
    voidActions.replaceChildren(...parts);
  }

  async function submitVoiding(button, chosen, reason, send) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    showVoidMessage("");
    try {
      const created = [];
      for (const body of voidingRequests(chosen, reason, { maxLines: candidates.maxLinesPerBatch, send })) {
        const result = await api(`${base}/sunat/voidings`, { method: "POST", body });
        created.push(...result.data.map((batch) => batch.identifier));
      }
      selected.clear();
      reasonInput.value = "";
      confirming = false;
      showVoidMessage(send
        ? `${created.join(", ")} ${created.length === 1 ? "quedó firmado" : "quedaron firmados"} y en la cola de envío a SUNAT.`
        : `${created.join(", ")} ${created.length === 1 ? "quedó firmado" : "quedaron firmados"}. Se enviará${created.length === 1 ? "" : "n"} cuando el envío a SUNAT esté encendido.`);
    } catch (failure) {
      confirming = false;
      showVoidMessage(voidErrorText(failure), true);
    } finally {
      busy = false;
      if (isCurrent()) load({ quiet: true });
    }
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
