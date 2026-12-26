import { api, apiBlob, ApiClientError } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { AFFECTATION_LABELS, DOC_TYPE_LABELS, formatMoney, splitServerMessage, STATUS_LABELS, statusTone, todayLima, totalRows } from "./emission-form.js";
import {
  availableFiles, canHaveCreditNote, CPE_TYPE_LABELS, creditNoteBody, creditNoteFieldLabel, creditNoteSeries, DOC_STATUS_LABELS,
  docStatusTone, emptyCreditNoteForm, emptyFilters, fileName, formatDate, isCreditNoteDirty, lineSelectable, listQuery,
  MAX_REASON_LENGTH, modifiedReference, PAGE_SIZE, parseSearch, reasonFor, reasonsFor, STATUS_FILTERS, trimNumber, TYPE_FILTERS,
  validateCreditNoteForm,
} from "./documents-form.js";
import { pendingToSend } from "./sunat-queue-form.js";

const PREVIEW_DELAY_MS = 450;
const NOTE_PATH = "nota-credito";

/**
 * Ventas › Comprobantes. Subrutas:
 *   ventas/comprobantes                      lista con filtros
 *   ventas/comprobantes/<id>                 detalle, descargas y notas de crédito emitidas
 *   ventas/comprobantes/<id>/nota-credito    emitir una nota de crédito de ese comprobante
 *
 * @param {{ company: { companyId: string, legalName: string, permissions: string[] }, rest: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export function renderDocuments(holder, { company, rest, onDirtyChange, isCurrent }) {
  const parts = rest ? rest.split("/") : [];
  const ctx = {
    company,
    base: `/api/companies/${encodeURIComponent(company.companyId)}`,
    href: (path = "") => companyHref(company.companyId, path ? `ventas/comprobantes/${path}` : "ventas/comprobantes"),
    canEmit: company.permissions.includes("cpe:emit"),
    canSend: company.permissions.includes("cpe:send_sunat"),
    canVoid: company.permissions.includes("cpe:void"),
    onDirtyChange,
    isCurrent,
  };
  holder.className = "settings-page documents-page";
  if (parts.length === 0) return renderList(holder, ctx);
  if (parts.length === 1) return renderDetail(holder, ctx, parts[0]);
  if (parts.length === 2 && parts[1] === NOTE_PATH) return renderCreditNote(holder, ctx, parts[0]);
  holder.removeAttribute("aria-busy");
  holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, "Pantalla no encontrada. "), h("a", { href: ctx.href() }, "Volver a Comprobantes")));
}

// Los filtros se conservan al volver del detalle a la lista (mientras dure la página).
const filterMemory = new Map();

// ======================================================================== Lista

function renderList(holder, ctx) {
  holder.removeAttribute("aria-busy");
  const filters = { ...(filterMemory.get(ctx.company.companyId) ?? emptyFilters()) };
  let rows = [];
  let offset = 0;
  let hasMore = false;
  let seq = 0;

  const period = h("input", { type: "month", id: "doc-period", value: filters.period, max: todayLima().slice(0, 7) });
  const type = h("select", { id: "doc-type" }, TYPE_FILTERS.map((option) => h("option", { value: option.code }, option.label)));
  const status = h("select", { id: "doc-status" }, STATUS_FILTERS.map((option) => h("option", { value: option.code }, option.label)));
  const search = h("input", { type: "search", id: "doc-search", value: filters.search, placeholder: "F001-25 o RUC/DNI", autocomplete: "off", spellcheck: "false", class: "mono", "aria-describedby": "doc-search-help doc-search-error" });
  const searchError = h("p", { class: "field-error", id: "doc-search-error", hidden: true });
  type.value = filters.cpeType;
  status.value = filters.status;
  const allMonths = h("button", { type: "button", class: "btn ghost small-btn", on: { click: () => { period.value = ""; apply(); } } }, "Todos los meses");

  const form = h("form", { class: "filters", role: "search", "aria-label": "Filtrar comprobantes", on: { submit: (event) => { event.preventDefault(); apply(); } } },
    h("div", { class: "field" }, h("label", { for: "doc-period" }, "Mes"), h("div", { class: "split-row" }, period, allMonths)),
    h("div", { class: "field" }, h("label", { for: "doc-type" }, "Tipo"), type),
    h("div", { class: "field" }, h("label", { for: "doc-status" }, "Estado SUNAT"), status),
    h("div", { class: "field" }, h("label", { for: "doc-search" }, "Número o cliente"), search,
      h("p", { class: "field-help", id: "doc-search-help" }, "Con un número se busca en todos los meses."), searchError),
    h("div", { class: "form-actions inline" }, h("button", { type: "submit", class: "btn primary" }, "Buscar")));
  for (const control of [period, type, status]) control.addEventListener("change", apply);

  const status_ = h("p", { class: "muted small", "aria-live": "polite" });
  const tableHolder = h("div", {});
  const more = h("button", { type: "button", class: "btn ghost", hidden: true, on: { click: () => load(true) } }, "Cargar más");
  const fileError = h("p", { class: "field-error", role: "alert", hidden: true });

  holder.replaceChildren(
    h("section", { class: "card" }, form),
    h("section", { class: "card", "aria-labelledby": "doc-lista" },
      h("div", { class: "doc-head" }, h("h2", { id: "doc-lista" }, "Comprobantes"),
        ctx.company.permissions.includes("cpe:emit") ? h("a", { class: "btn ghost small-btn", href: companyHref(ctx.company.companyId, "ventas/emitir") }, "+ Emitir comprobante") : null),
      status_, fileError, tableHolder, h("div", { class: "form-actions inline" }, more)));

  function apply() {
    filters.period = period.value;
    filters.cpeType = type.value;
    filters.status = status.value;
    filters.search = search.value;
    const parsed = parseSearch(filters.search);
    searchError.textContent = parsed.error ?? "";
    searchError.hidden = !parsed.error;
    search.setAttribute("aria-invalid", parsed.error ? "true" : "false");
    if (parsed.error) return;
    filterMemory.set(ctx.company.companyId, { ...filters });
    load(false);
  }

  async function load(append) {
    const mySeq = ++seq;
    const from = append ? offset : 0;
    tableHolder.setAttribute("aria-busy", "true");
    more.disabled = true;
    if (!append) status_.textContent = "Buscando…";
    try {
      const result = await api(`${ctx.base}/cpe?${listQuery(filters, from, PAGE_SIZE)}`);
      if (!ctx.isCurrent() || mySeq !== seq) return;
      rows = append ? rows.concat(result.data) : result.data;
      offset = from + result.data.length;
      hasMore = Boolean(result.hasMore);
      draw();
    } catch (failure) {
      if (!ctx.isCurrent() || mySeq !== seq) return;
      status_.textContent = "";
      tableHolder.replaceChildren(h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) { tableHolder.removeAttribute("aria-busy"); more.disabled = false; }
    }
  }

  function describeFilters() {
    const parsed = parseSearch(filters.search);
    if (parsed.fullNumber) return `con el número ${parsed.fullNumber}`;
    const parts = [];
    parts.push(filters.period ? `de ${monthLabel(filters.period)}` : "de todos los meses");
    if (parsed.clientDocNumber) parts.push(`del cliente ${parsed.clientDocNumber}`);
    return parts.join(" ");
  }

  function draw() {
    more.hidden = !hasMore;
    if (rows.length === 0) {
      status_.textContent = "";
      tableHolder.replaceChildren(h("div", { class: "empty-state" },
        h("p", {}, `No hay comprobantes ${describeFilters()}${filters.cpeType || filters.status ? " con esos filtros" : ""}.`)));
      return;
    }
    status_.textContent = `${rows.length}${hasMore ? "+" : ""} comprobante${rows.length === 1 ? "" : "s"} ${describeFilters()}.`;
    tableHolder.replaceChildren(h("div", { class: "table-scroll", role: "region", "aria-label": "Lista de comprobantes", tabindex: "0" },
      h("table", { class: "data-table documents-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Comprobante"), h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Cliente"),
          h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col" }, "Estado"), h("th", { scope: "col" }, "Archivo"))),
        h("tbody", {}, rows.map((doc) => {
          const ref = modifiedReference(doc);
          const pdf = availableFiles(doc).find((file) => file.kind === "pdf");
          return h("tr", {},
            h("td", {}, h("a", { href: ctx.href(doc.id), class: "mono strong" }, doc.fullNumber),
              h("span", { class: "cell-sub" }, CPE_TYPE_LABELS[doc.cpeType] ?? doc.cpeType, ref ? ` · modifica ${ref.fullNumber}` : "")),
            h("td", { class: "nowrap" }, formatDate(doc.issueDate)),
            h("td", { class: "client-cell" }, doc.clientName, h("span", { class: "cell-sub mono" }, doc.clientDocType === "0" ? "Sin documento" : doc.clientDocNumber)),
            h("td", { class: "num mono nowrap" }, formatMoney(doc.totalPagar, doc.currency)),
            h("td", {}, h("span", { class: `pill ${docStatusTone(doc.status)}` }, DOC_STATUS_LABELS[doc.status] ?? doc.status)),
            h("td", { class: "nowrap" }, pdf ? h("button", { type: "button", class: "btn ghost small-btn", "aria-label": `PDF de ${doc.fullNumber}`,
              on: { click: (event) => download(ctx, doc, pdf, event.currentTarget, fileError) } }, "PDF") : null));
        })))));
  }

  load(false);
}

function monthLabel(period) {
  const [year, month] = period.split("-").map(Number);
  return new Intl.DateTimeFormat("es-PE", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
}

/** Descarga o abre (PDF) un archivo del comprobante. */
async function download(ctx, doc, file, button, errorNode) {
  button.disabled = true;
  errorNode.hidden = true;
  try {
    const blob = await apiBlob(`${ctx.base}/cpe/${encodeURIComponent(doc.id)}/files/${file.kind}${file.inline ? "?inline=true" : ""}`);
    openFile(blob, fileName(doc.fullNumber, file.kind), Boolean(file.inline));
  } catch (failure) {
    errorNode.textContent = `${file.label} de ${doc.fullNumber}: ${failure.message}`;
    errorNode.hidden = false;
  } finally {
    button.disabled = false;
  }
}

/** PDF en otra pestaña (o descarga si el navegador la bloquea); XML, ZIP y CDR se descargan. */
function openFile(blob, name, inline) {
  const url = URL.createObjectURL(blob);
  const opened = inline ? window.open(url, "_blank") : null;
  if (opened) opened.opener = null;
  else {
    const link = h("a", { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ======================================================================== Detalle

async function renderDetail(holder, ctx, cpeId) {
  let data;
  try {
    data = await api(`${ctx.base}/cpe/${encodeURIComponent(cpeId)}`);
  } catch (failure) {
    if (!ctx.isCurrent()) return;
    holder.removeAttribute("aria-busy");
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" },
      h("p", {}, failure.status === 404 ? "No encontramos ese comprobante en esta empresa." : failure.message),
      h("p", {}, h("a", { href: ctx.href() }, "← Volver a Comprobantes"))));
    return;
  }
  if (!ctx.isCurrent()) return;
  holder.removeAttribute("aria-busy");
  const { document: doc, items, creditNotes = [] } = data;
  const money = (amount) => formatMoney(amount, doc.currency);
  const typeLabel = CPE_TYPE_LABELS[doc.cpeType] ?? doc.cpeType;
  const ref = modifiedReference(doc);
  const fileError = h("p", { class: "field-error", role: "alert", hidden: true });
  const files = availableFiles(doc);
  const counted = creditNotes.filter((note) => note.counts);
  const credited = counted.reduce((sum, note) => sum + Math.round(Number(note.totalPagar) * 100), 0);

  const sunatLines = [];
  if (doc.sunatResponseCode || doc.sunatDescription) sunatLines.push(`${doc.sunatResponseCode ? `Código ${doc.sunatResponseCode}: ` : ""}${doc.sunatDescription ?? ""}`);
  if (doc.status === "FIRMADO_XML") sunatLines.push(doc.cpeType === "03" || doc.series.startsWith("B")
    ? "Se informa a SUNAT en el resumen diario de boletas o con su envío individual."
    : "Aún no se envió a SUNAT.");
  if (doc.status === "ENVIADO_SUNAT") sunatLines.push("SUNAT todavía no responde; la cola vuelve a consultar sola.");

  const actions = [];
  const sendMessage = h("p", { class: "small", role: "status", hidden: true });
  // Facturas y sus notas se envían una por una; las boletas van en el resumen diario.
  if (ctx.canSend && doc.status === "FIRMADO_XML" && pendingToSend([doc], []).length) {
    actions.push(h("button", { type: "button", class: "btn primary", on: { click: async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      sendMessage.hidden = true;
      try {
        await api(`${ctx.base}/cpe/${encodeURIComponent(doc.id)}/send`, { method: "POST" });
        if (!ctx.isCurrent()) return;
        sendMessage.className = "small";
        sendMessage.replaceChildren("Quedó en la cola de envío. ", h("a", { href: companyHref(ctx.company.companyId, "ventas/envios") }, "Ver Envíos a SUNAT"));
      } catch (failure) {
        sendMessage.className = "field-error";
        sendMessage.textContent = failure.message;
        button.disabled = false;
      }
      sendMessage.hidden = false;
    } } }, "Enviar a SUNAT"));
  }
  // La baja se pide en Resúmenes y bajas, que decide si va en comunicación de baja o en resumen.
  if (ctx.canVoid && ["ACEPTADO", "ACEPTADO_CON_OBSERVACIONES"].includes(doc.status) && ["01", "03", "07"].includes(doc.cpeType)) {
    actions.push(h("a", { class: "btn ghost", href: companyHref(ctx.company.companyId, `ventas/resumenes/baja/${doc.id}`) }, "Dar de baja"));
  }
  if (canHaveCreditNote(doc) && ctx.canEmit && !["RECHAZADO", "DE_BAJA", "BORRADOR", "CALCULADO"].includes(doc.status)) {
    actions.push(h("a", { class: "btn primary", href: ctx.href(`${doc.id}/${NOTE_PATH}`) }, "Emitir nota de crédito"));
  }

  const header = h("section", { class: "card", "aria-labelledby": "doc-titulo" },
    h("p", {}, h("a", { href: ctx.href() }, "← Comprobantes")),
    h("div", { class: "doc-head" },
      h("h2", { id: "doc-titulo" }, `${typeLabel} `, h("span", { class: "mono" }, doc.fullNumber)),
      h("span", { class: `pill ${docStatusTone(doc.status)}` }, DOC_STATUS_LABELS[doc.status] ?? doc.status)),
    h("dl", { class: "detail-list" },
      h("div", {}, h("dt", {}, "Fecha de emisión"), h("dd", {}, `${formatDate(doc.issueDate)} ${doc.issueTime ?? ""}`.trim())),
      h("div", {}, h("dt", {}, "Cliente"), h("dd", {}, doc.clientName, h("span", { class: "cell-sub" }, doc.clientDocType === "0" ? "Sin documento (clientes varios)" : `${DOC_TYPE_LABELS[doc.clientDocType] ?? doc.clientDocType} ${doc.clientDocNumber}`))),
      h("div", {}, h("dt", {}, "Total"), h("dd", { class: "mono" }, money(doc.totalPagar))),
      h("div", {}, h("dt", {}, "Forma de pago"), h("dd", {}, doc.paymentMethod === "CREDITO" ? "Crédito" : "Contado")),
      doc.currency === "USD" ? h("div", {}, h("dt", {}, "Tipo de cambio"), h("dd", { class: "mono" }, doc.exchangeRate ?? "—")) : null,
      ref ? h("div", {}, h("dt", {}, "Modifica a"), h("dd", {}, h("span", { class: "mono" }, ref.fullNumber), h("span", { class: "cell-sub" }, `${reasonFor(ref.code)?.label ?? `Motivo ${ref.code}`}: ${ref.reason ?? ""}`))) : null,
      h("div", {}, h("dt", {}, "Código hash"), h("dd", { class: "mono break" }, doc.xmlHash ?? "—"))),
    sunatLines.length ? h("ul", { class: "plain small" }, sunatLines.map((line) => h("li", {}, line))) : null,
    actions.length ? h("div", { class: "form-actions inline" }, actions) : null,
    sendMessage);

  const filesCard = h("section", { class: "card", "aria-labelledby": "doc-archivos" },
    h("h2", { id: "doc-archivos" }, "Archivos"),
    files.length
      ? h("div", { class: "form-actions inline" }, files.map((file) => h("button", {
        type: "button", class: file.kind === "pdf" ? "btn primary" : "btn ghost",
        on: { click: (event) => download(ctx, doc, file, event.currentTarget, fileError) },
      }, file.label)))
      : h("p", { class: "muted" }, "Este comprobante no llegó a firmarse: no tiene archivos."),
    doc.cdrReceivedAt || !files.length ? null : h("p", { class: "muted small" }, "La CDR aparece cuando SUNAT responde."),
    fileError);

  const itemsCard = h("section", { class: "card", "aria-labelledby": "doc-detalle" },
    h("h2", { id: "doc-detalle" }, "Detalle"),
    h("div", { class: "table-scroll", role: "region", "aria-label": "Líneas del comprobante", tabindex: "0" },
      h("table", { class: "data-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "#"), h("th", { scope: "col" }, "Descripción"), h("th", { scope: "col", class: "num" }, "Cant."),
          h("th", { scope: "col", class: "num" }, "Valor unit."), h("th", { scope: "col", class: "num" }, "IGV"), h("th", { scope: "col", class: "num" }, "Total"))),
        h("tbody", {}, items.map((item) => h("tr", {},
          h("td", {}, item.lineNumber),
          h("td", {}, item.description, h("span", { class: "cell-sub" }, AFFECTATION_LABELS[item.affectationType] ?? item.affectationType)),
          h("td", { class: "num mono" }, `${trimNumber(item.quantity)} ${item.unitCode ?? ""}`.trim()),
          h("td", { class: "num mono" }, item.unitValue),
          h("td", { class: "num mono" }, item.igvAmount),
          h("td", { class: "num mono" }, item.totalAmount)))))),
    h("dl", { class: "totals" },
      ...totalRows(documentTotals(doc)).flatMap((row) => [h("dt", {}, row.label), h("dd", { class: "mono" }, money(row.amount))]),
      h("dt", { class: "grand" }, "Total"), h("dd", { class: "grand mono" }, money(doc.totalPagar))),
    doc.installments?.length ? h("div", { class: "subform" },
      h("h3", {}, "Cuotas"),
      h("ul", { class: "plain small" }, doc.installments.map((cuota) => h("li", {}, `Cuota ${cuota.number}: ${money(cuota.amount)} · vence ${formatDate(cuota.dueDate)}`)))) : null);

  const notesCard = canHaveCreditNote(doc) ? h("section", { class: "card", "aria-labelledby": "doc-notas" },
    h("h2", { id: "doc-notas" }, "Notas de crédito"),
    creditNotes.length
      ? h("div", {},
        h("div", { class: "table-scroll", role: "region", "aria-label": "Notas de crédito emitidas", tabindex: "0" },
          h("table", { class: "data-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Nota"), h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Motivo"), h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col" }, "Estado"))),
            h("tbody", {}, creditNotes.map((note) => h("tr", {},
              h("td", {}, h("a", { href: ctx.href(note.id), class: "mono" }, note.fullNumber)),
              h("td", { class: "nowrap" }, formatDate(note.issueDate)),
              h("td", {}, reasonFor(note.discrepancyCode)?.label ?? note.discrepancyCode ?? "—", note.discrepancyReason ? h("span", { class: "cell-sub" }, note.discrepancyReason) : null),
              h("td", { class: "num mono nowrap" }, money(note.totalPagar)),
              h("td", {}, h("span", { class: `pill ${docStatusTone(note.status)}` }, DOC_STATUS_LABELS[note.status] ?? note.status), note.counts ? null : h("span", { class: "cell-sub" }, "No descuenta del saldo"))))))),
        h("p", { class: "small" }, `Acreditado: ${money(credited / 100)} · Saldo: ${money(Math.max(0, Math.round(Number(doc.totalPagar) * 100) - credited) / 100)}`))
      : h("p", { class: "muted" }, "Este comprobante no tiene notas de crédito.")) : null;

  holder.replaceChildren(
    h("div", { class: "document-layout" }, header, filesCard),
    itemsCard,
    ...(notesCard ? [notesCard] : []));
}

/** Totales guardados con las mismas claves que la vista previa, para reutilizar totalRows. */
function documentTotals(doc) {
  return {
    operacionesGravadas: doc.operacionesGravadas,
    operacionesExoneradas: doc.operacionesExoneradas,
    operacionesInafectas: doc.operacionesInafectas,
    operacionesExportacion: doc.operacionesExportacion,
    operacionesGratuitas: doc.operacionesGratuitas,
    totalDescuentos: doc.totalDescuentos,
    montoIgv: doc.montoIgv,
  };
}

// ======================================================================== Nota de crédito

async function renderCreditNote(holder, ctx, cpeId) {
  const back = ctx.href(cpeId);
  if (!ctx.canEmit) {
    holder.removeAttribute("aria-busy");
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" },
      h("p", {}, "Tu rol no permite emitir notas de crédito."), h("p", {}, h("a", { href: back }, "← Volver al comprobante"))));
    return;
  }
  let source;
  let allSeries;
  let options;
  try {
    [source, allSeries, options] = await Promise.all([
      api(`${ctx.base}/cpe/${encodeURIComponent(cpeId)}/credit-note-source`),
      api(`${ctx.base}/series`).then((result) => result.data),
      api(`${ctx.base}/cpe/emission-options`),
    ]);
  } catch (failure) {
    if (!ctx.isCurrent()) return;
    holder.removeAttribute("aria-busy");
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" },
      h("p", {}, failure.status === 404 ? "No encontramos ese comprobante en esta empresa." : failure.message),
      h("p", {}, h("a", { href: back }, "← Volver al comprobante"))));
    return;
  }
  if (!ctx.isCurrent()) return;
  holder.removeAttribute("aria-busy");
  holder.className = "settings-page emission-page documents-page";
  const doc = source.document;
  const money = (amount) => formatMoney(amount, doc.currency);
  const typeLabel = CPE_TYPE_LABELS[doc.cpeType];

  const intro = h("section", { class: "card", "aria-labelledby": "nc-origen" },
    h("p", {}, h("a", { href: back }, `← ${typeLabel} ${doc.fullNumber}`)),
    h("h2", { id: "nc-origen" }, `Nota de crédito de la ${typeLabel.toLowerCase()} `, h("span", { class: "mono" }, doc.fullNumber)),
    h("dl", { class: "detail-list" },
      h("div", {}, h("dt", {}, "Cliente"), h("dd", {}, source.client.name, h("span", { class: "cell-sub mono" }, source.client.docType === "0" ? "Sin documento" : source.client.docNumber))),
      h("div", {}, h("dt", {}, "Emitida el"), h("dd", {}, formatDate(doc.issueDate))),
      h("div", {}, h("dt", {}, "Total"), h("dd", { class: "mono" }, money(doc.totalPagar))),
      h("div", {}, h("dt", {}, "Saldo por acreditar"), h("dd", { class: "mono" }, money(source.remainingTotal)))));

  if (source.blockers.length) {
    holder.replaceChildren(intro, h("section", { class: "card warning", role: "alert" },
      h("h2", {}, "No se puede emitir una nota de crédito"),
      h("ul", {}, source.blockers.map((text) => h("li", {}, text))),
      h("p", {}, h("a", { href: back }, "← Volver al comprobante"))));
    return;
  }

  const knownSeries = creditNoteSeries(allSeries, source.seriesPrefix);
  const initial = emptyCreditNoteForm(source, { series: knownSeries[0] ?? "" });
  let form = structuredClone(initial);
  let dirty = false;
  let showAll = false;
  const touched = new Set();
  let errors = {};
  let preview = null;
  let previewSeq = 0;
  let previewTimer;

  const errorNodes = new Map();
  const controls = new Map();
  const errorNode = (key) => {
    const node = h("p", { class: "field-error", id: `${domId(key)}-error`, hidden: true });
    errorNodes.set(key, node);
    return node;
  };
  const register = (key, control) => {
    controls.set(key, control);
    control.id = domId(key);
    control.setAttribute("aria-describedby", [control.getAttribute("aria-describedby"), `${domId(key)}-error`].filter(Boolean).join(" "));
    control.addEventListener("blur", () => { touched.add(key); showErrors(); });
    return control;
  };

  // ---------- Motivo ----------
  const code = register("code", h("select", { name: "code" }, reasonsFor(source).map((reason) => h("option", { value: reason.code }, `${reason.code} · ${reason.label}`))));
  code.value = form.code;
  const reasonText = register("reason", h("input", { name: "reason", maxlength: MAX_REASON_LENGTH, autocomplete: "off", value: form.reason }));
  const series = register("series", h("select", { name: "series" }, knownSeries.length ? knownSeries.map((value) => h("option", { value }, value)) : h("option", { value: "" }, "Sin series")));
  series.disabled = knownSeries.length === 0;
  series.value = form.series;
  const issueDate = register("issueDate", h("input", { type: "date", name: "issueDate", value: form.issueDate, min: doc.issueDate, max: todayLima() }));
  const modeHelp = h("p", { class: "field-help", id: "nc-modo-ayuda" });
  code.setAttribute("aria-describedby", `nc-modo-ayuda ${code.getAttribute("aria-describedby")}`);
  const partialNote = Number(source.creditedTotal) > 0
    ? h("p", { class: "notice info small" }, `Ya se acreditó ${money(source.creditedTotal)} con notas anteriores: solo caben devoluciones o rebajas por el saldo.`)
    : null;

  code.addEventListener("change", () => {
    const previous = reasonFor(form.code);
    form.code = code.value;
    const next = reasonFor(form.code);
    // Se reemplaza la descripción solo si era la sugerida para el motivo anterior.
    if (!form.reason.trim() || form.reason === previous?.text) { form.reason = next.text; reasonText.value = form.reason; }
    form.lines.forEach((line, index) => { if (!lineSelectable(next.mode, source.lines[index])) line.selected = false; });
    drawLines();
    changed();
  });
  reasonText.addEventListener("input", () => { form.reason = reasonText.value; changed(); });
  series.addEventListener("change", () => { form.series = series.value; changed(); });
  issueDate.addEventListener("change", () => { form.issueDate = issueDate.value; changed(); });

  const reasonCard = h("section", { class: "card", "aria-labelledby": "nc-motivo" },
    h("h2", { id: "nc-motivo" }, "Motivo"),
    partialNote,
    h("div", { class: "field-grid" },
      h("div", { class: "field span-2" }, h("label", { for: domId("code") }, "Tipo de nota (Catálogo 09)"), code, modeHelp, errorNode("code")),
      h("div", { class: "field span-2" }, h("label", { for: domId("reason") }, "Descripción del motivo"), reasonText,
        h("p", { class: "field-help" }, "Aparece en el XML y en la representación impresa."), errorNode("reason")),
      h("div", { class: "field" }, h("label", { for: domId("series") }, "Serie"), series,
        h("p", { class: "field-help" }, `Serie de nota de crédito que empieza con ${source.seriesPrefix}.`), errorNode("series")),
      h("div", { class: "field" }, h("label", { for: domId("issueDate") }, "Fecha de emisión"), issueDate, errorNode("issueDate"))));

  // ---------- Líneas ----------
  const linesHolder = h("div", {});
  const linesCard = h("section", { class: "card", "aria-labelledby": "nc-lineas" }, h("h2", { id: "nc-lineas" }, "Líneas"), linesHolder);

  function drawLines() {
    const reason = reasonFor(form.code);
    modeHelp.textContent = reason.mode === "full"
      ? "Repite todas las líneas del comprobante con sus importes: lo deja sin efecto."
      : reason.mode === "quantity"
        ? "Marca lo que devuelve el cliente y la cantidad. Se acredita al mismo precio de la venta."
        : "Marca las líneas y el importe a rebajar sin IGV; el IGV se recalcula. No aplica a líneas gratuitas.";
    const rows = source.lines.map((line, index) => {
      const row = form.lines[index];
      const selectable = lineSelectable(reason.mode, line);
      const label = h("span", {}, h("strong", {}, line.description),
        h("span", { class: "cell-sub" }, `${trimNumber(line.original.quantity)} ${line.unitCode ?? ""} × ${line.original.unitValue} · ${AFFECTATION_LABELS[line.affectationType] ?? line.affectationType} · total ${line.original.isGratuitous ? `${line.original.baseAmount} (gratuito)` : line.original.totalAmount}`));
      if (reason.mode === "full") return h("li", { class: "nc-line" }, label);
      const check = h("input", { type: "checkbox", id: domId(`lines.${index}.selected`), checked: row.selected, disabled: !selectable });
      check.addEventListener("change", () => { row.selected = check.checked; drawLines(); changed(); });
      const parts = [h("label", { class: "check-inline nc-line-check", for: check.id }, check, label)];
      if (!selectable) parts.push(h("p", { class: "muted small" }, "Las líneas gratuitas no se rebajan de valor."));
      if (row.selected && reason.mode === "quantity") {
        const key = `lines.${index}.quantity`;
        const input = register(key, h("input", { inputmode: "decimal", class: "mono narrow-input", value: row.quantity, autocomplete: "off" }));
        input.addEventListener("input", () => { row.quantity = input.value; changed(); });
        parts.push(h("div", { class: "field nc-line-field" }, h("label", { for: input.id }, `Cantidad a devolver (máx. ${trimNumber(line.original.quantity)})`), input, errorNode(key)));
      }
      if (row.selected && reason.mode === "value") {
        const key = `lines.${index}.amount`;
        const input = register(key, h("input", { inputmode: "decimal", class: "mono narrow-input", value: row.amount, autocomplete: "off", placeholder: "0.00" }));
        input.addEventListener("input", () => { row.amount = input.value; changed(); });
        parts.push(h("div", { class: "field nc-line-field" }, h("label", { for: input.id }, `Rebaja sin IGV (máx. ${line.original.baseAmount})`), input, errorNode(key)));
      }
      return h("li", { class: row.selected ? "nc-line selected" : "nc-line" }, parts);
    });
    linesHolder.replaceChildren(h("ul", { class: "nc-lines" }, rows), errorNode("lines"));
    showErrors();
  }

  // ---------- Vista previa ----------
  const previewBody = h("div", { "aria-live": "polite" });
  const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
  const isBoletaNote = source.seriesPrefix === "B";
  const canSend = options.canSendToSunat;
  const sendNow = h("input", { type: "checkbox", id: "nc-enviar", checked: canSend });
  const sendRow = canSend
    ? h("label", { class: "check-inline" }, sendNow, ` Enviar a SUNAT al emitir${options.sunatEnvironment === "beta" ? " (ambiente de pruebas beta)" : ""}`)
    : h("p", { class: "muted small" }, options.sunatSendEnabled
      ? "Tu rol no envía a SUNAT: la nota quedará firmada para que la envíe el titular, un administrador o un facturador."
      : "El envío a SUNAT está desactivado en este servidor: la nota quedará firmada, sin enviar.");
  const emit = h("button", { type: "button", class: "btn primary", disabled: true, on: { click: onEmit } }, "Emitir nota de crédito");
  const previewCard = h("section", { class: "card preview-card", "aria-labelledby": "nc-vista" },
    h("h2", { id: "nc-vista" }, "Vista previa"), previewBody, summary, sendRow,
    h("div", { class: "form-actions inline" }, emit, h("a", { class: "btn ghost", href: back }, "Cancelar")));

  const bodyKey = () => JSON.stringify(creditNoteBody(form, source));

  function computeErrors() {
    errors = validateCreditNoteForm(form, source, { knownSeries });
    return errors;
  }
  function showErrors() {
    for (const [key, node] of errorNodes) {
      const visible = (showAll || touched.has(key) || key === "lines") ? errors[key] ?? "" : "";
      node.textContent = visible;
      node.hidden = !visible;
      controls.get(key)?.setAttribute("aria-invalid", visible ? "true" : "false");
    }
  }
  function changed() {
    const nowDirty = isCreditNoteDirty(form, initial);
    if (nowDirty !== dirty) { dirty = nowDirty; ctx.onDirtyChange(dirty); }
    summary.hidden = true;
    computeErrors();
    showErrors();
    updateEmitButton();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(requestPreview, PREVIEW_DELAY_MS);
  }
  function updateEmitButton() {
    const current = preview && preview.key === bodyKey() && preview.data;
    emit.disabled = !(current && Object.keys(errors).length === 0);
    emit.textContent = current ? `Emitir ${current.nextFullNumber}` : "Emitir nota de crédito";
  }

  async function requestPreview() {
    if (Object.keys(computeErrors()).length) {
      preview = null;
      previewBody.replaceChildren(h("p", { class: "muted" }, "Completa los datos marcados para ver los importes de la nota."));
      updateEmitButton();
      return;
    }
    const key = bodyKey();
    if (preview?.key === key) return updateEmitButton();
    const seq = ++previewSeq;
    previewBody.setAttribute("aria-busy", "true");
    try {
      const data = await api(`${ctx.base}/cpe/preview`, { method: "POST", body: creditNoteBody(form, source) });
      if (!ctx.isCurrent() || seq !== previewSeq) return;
      preview = { key, data };
      drawPreview(data);
    } catch (failure) {
      if (!ctx.isCurrent() || seq !== previewSeq) return;
      preview = { key, error: failure };
      const { title, items } = splitServerMessage(failure.message);
      previewBody.replaceChildren(h("div", { class: "notice warn", role: "alert" },
        h("strong", {}, failure instanceof ApiClientError && failure.status >= 400 && failure.status < 500 ? "No se puede emitir así:" : "No se pudo calcular:"),
        items.length ? h("ul", {}, items.map((text) => h("li", {}, text))) : h("p", {}, title)));
    } finally {
      if (seq === previewSeq) previewBody.removeAttribute("aria-busy");
    }
    updateEmitButton();
  }

  function drawPreview(data) {
    const remainingAfter = Math.max(0, Math.round(Number(source.remainingTotal) * 100) - Math.round(Number(data.totals.totalPagar) * 100)) / 100;
    previewBody.replaceChildren(
      h("div", { class: "preview-head" },
        h("div", {}, h("span", { class: "muted small" }, "Nota de crédito"), h("p", { class: "preview-number mono" }, data.nextFullNumber)),
        h("div", {}, h("span", { class: "muted small" }, "Modifica"), h("p", { class: "mono" }, doc.fullNumber))),
      h("div", { class: "table-scroll", role: "region", "aria-label": "Líneas de la nota", tabindex: "0" },
        h("table", { class: "data-table" },
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Descripción"), h("th", { scope: "col", class: "num" }, "Cant. × valor"), h("th", { scope: "col", class: "num" }, "Total"))),
          h("tbody", {}, data.items.map((item) => h("tr", {},
            h("td", {}, item.description),
            h("td", { class: "num mono" }, `${trimNumber(item.quantity)} × ${item.unitValue}`),
            h("td", { class: "num mono" }, item.isGratuitous ? h("span", { class: "muted" }, `${item.valueReferenceGratuitous ?? "0.00"} (gratuito)`) : item.totalAmount)))))),
      h("dl", { class: "totals" },
        ...totalRows(data.totals).flatMap((row) => [h("dt", {}, row.label), h("dd", { class: "mono" }, money(row.amount))]),
        h("dt", { class: "grand" }, "Total de la nota"), h("dd", { class: "grand mono" }, money(data.totals.totalPagar))),
      h("p", { class: "small" }, `Saldo de ${doc.fullNumber} después de esta nota: ${money(remainingAfter)}`));
  }

  function showSummary(message, list = []) {
    const entries = list.length ? list : Object.entries(errors).map(([key, text]) => ({ key, text }));
    summary.replaceChildren(h("strong", {}, message),
      entries.length ? h("ul", {}, entries.map((entry) => typeof entry === "string"
        ? h("li", {}, entry)
        : h("li", {}, h("a", { href: `#${domId(entry.key)}`, on: { click: (event) => { event.preventDefault(); controls.get(entry.key)?.focus(); } } }, `${creditNoteFieldLabel(entry.key)}: ${entry.text}`)))) : null);
    summary.hidden = false;
    summary.focus();
  }

  async function onEmit() {
    showAll = true;
    computeErrors();
    showErrors();
    if (Object.keys(errors).length) return showSummary("Revisa estos campos:");
    const current = preview?.key === bodyKey() ? preview.data : null;
    if (!current) return;
    const willSend = canSend && sendNow.checked;
    const question = `¿Emitir la nota de crédito ${current.nextFullNumber} por ${money(current.totals.totalPagar)} a ${doc.fullNumber}?\n\n`
      + (willSend ? "Se firmará y se enviará a SUNAT. " : "Se firmará y quedará sin enviar a SUNAT. ")
      + "Una nota emitida no se borra.";
    if (!window.confirm(question)) return;
    emit.disabled = true;
    emit.textContent = "Emitiendo…";
    try {
      const result = await api(`${ctx.base}/cpe`, { method: "POST", body: { ...creditNoteBody(form, source), options: willSend ? { queue: true } : { sendToSunat: false } } });
      if (!ctx.isCurrent()) return;
      dirty = false;
      ctx.onDirtyChange(false);
      drawResult(result, willSend);
    } catch (failure) {
      if (!ctx.isCurrent()) return;
      if (failure.code === "NETWORK_ERROR") {
        showSummary("Se perdió la conexión al emitir.", ["Puede que la nota sí se haya emitido: revisa el comprobante antes de volver a intentarlo."]);
      } else {
        const { title, items } = splitServerMessage(failure.message);
        showSummary(items.length ? "No se emitió la nota de crédito:" : `No se emitió la nota de crédito: ${title}`, items);
      }
      preview = null;
      requestPreview();
    } finally {
      if (ctx.isCurrent()) updateEmitButton();
    }
  }

  function drawResult(result, willSend) {
    const noteDoc = { id: result.cpeId, fullNumber: result.fullNumber, xmlHash: result.hashCpe };
    const fileError = h("p", { class: "field-error", role: "alert", hidden: true });
    const lines = [];
    if (result.job) lines.push("El envío a SUNAT quedó en cola: el estado se actualizará solo en unos segundos.");
    else if (!willSend) lines.push(options.sunatSendEnabled ? "Quedó firmada, sin enviar a SUNAT." : "Quedó firmada. El envío a SUNAT está desactivado en este servidor.");
    if (isBoletaNote) lines.push("Las notas de boletas también se informan en el resumen diario.");
    if (result.sunatResponse?.cdrDescription) lines.push(`SUNAT: ${result.sunatResponse.cdrDescription}`);
    const card = h("section", { class: "card result-card", tabindex: "-1", "aria-labelledby": "nc-resultado" },
      h("h2", { id: "nc-resultado" }, `Nota de crédito ${result.fullNumber} emitida`),
      h("p", {}, h("span", { class: `pill ${statusTone(result.job ? "ENVIADO_SUNAT" : result.status)}` },
        result.job ? "En cola para SUNAT" : STATUS_LABELS[result.status] ?? result.status)),
      h("dl", { class: "detail-list" },
        h("div", {}, h("dt", {}, "Modifica a"), h("dd", { class: "mono" }, doc.fullNumber)),
        h("div", {}, h("dt", {}, "Total"), h("dd", { class: "mono" }, money(result.totals.totalPagar))),
        h("div", {}, h("dt", {}, "Código hash"), h("dd", { class: "mono break" }, result.hashCpe ?? "—"))),
      lines.length ? h("ul", { class: "plain small" }, lines.map((line) => h("li", {}, line))) : null,
      h("div", { class: "form-actions inline" }, availableFiles(noteDoc).map((file) => h("button", {
        type: "button", class: file.kind === "pdf" ? "btn primary" : "btn ghost",
        on: { click: (event) => download(ctx, noteDoc, file, event.currentTarget, fileError) },
      }, file.label))),
      fileError,
      h("div", { class: "form-actions inline" },
        h("a", { class: "btn ghost", href: ctx.href(result.cpeId) }, "Ver la nota"),
        h("a", { class: "btn ghost", href: back }, `Volver a ${doc.fullNumber}`)));
    holder.replaceChildren(card);
    card.focus();
  }

  drawLines();
  holder.replaceChildren(
    ...(knownSeries.length ? [] : [h("div", { class: "notice warn", role: "alert" },
      `Esta empresa no tiene una serie activa de nota de crédito que empiece con ${source.seriesPrefix}. Pide al titular o a un administrador que la agregue en Configuración › Series (p. ej. ${source.seriesPrefix}C01).`)]),
    intro,
    h("div", { class: "emission-layout" },
      h("div", { class: "emission-main" }, reasonCard, linesCard),
      h("div", { class: "emission-side" }, previewCard)));
  computeErrors();
  showErrors();
  requestPreview();
}

function domId(key) {
  return `nc-${key.replace(/\./g, "-")}`;
}
