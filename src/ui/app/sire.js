import { api, apiBlob } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { formatMoney, todayLima } from "./emission-form.js";
import { formatDate } from "./documents-form.js";
import { periodOf } from "./purchases-form.js";
import {
  availableBooks, CPE_LABELS, downloadPath, downloadState, fieldRows, filterLines, lineState, optionsNote, pickBook, previewPath,
} from "./sire-form.js";

/**
 * Compras › SIRE (RVIE / RCE): revisar el TXT de reemplazo de propuesta del período antes de
 * descargarlo. Subrutas: compras/sire/rvie y compras/sire/rce (sin subruta, el primer libro del rol).
 *
 * @param {{ company: { companyId: string, permissions: string[] }, rest: string, isCurrent: () => boolean }} options
 */
export function renderSire(holder, { company, rest, isCurrent }) {
  holder.className = "settings-page sire-page";
  holder.removeAttribute("aria-busy");
  const parts = rest ? rest.split("/") : [];
  const book = pickBook(parts[0], company.permissions);
  const href = (code) => companyHref(company.companyId, `compras/sire/${code}`);
  if (!book || parts.length > 1 || (parts[0] && parts[0] !== book.code)) {
    put(holder, h("section", { class: "card warning", role: "alert" },
      h("p", {}, book ? "Tu rol no puede revisar ese registro. " : "Pantalla no encontrada. "),
      h("a", { href: book ? href(book.code) : companyHref(company.companyId, "inicio") }, book ? `Ir a ${book.label}` : "Volver al inicio")));
    return;
  }

  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const state = {
    period: memory.period ?? periodOf(todayLima()),
    options: { ...(memory.options[book.code] ?? {}) },
    search: "",
    acknowledged: false,
    preview: null,
  };
  let seq = 0;

  // ---- Libro, período y búsqueda
  const books = availableBooks(company.permissions);
  const tabs = h("nav", { class: "segmented", "aria-label": "Registro" },
    books.map((b) => h("a", { class: `segment${b.code === book.code ? " selected" : ""}`, href: href(b.code), "aria-current": b.code === book.code ? "page" : null }, b.label)));
  const period = h("input", { type: "month", id: "sire-period", value: state.period, max: periodOf(todayLima()), required: true });
  const search = h("input", { type: "search", id: "sire-search", placeholder: `${book.counterpart}, RUC o F001-25`, autocomplete: "off", spellcheck: "false" });
  period.addEventListener("change", () => { if (period.value) { state.period = period.value; memory.period = period.value; load(); } });
  search.addEventListener("input", () => { state.search = search.value; drawLines(); });

  // ---- Formato del TXT
  const trailing = h("input", { type: "checkbox", id: "sire-trailing" });
  const fields = h("select", { id: "sire-fields" },
    h("option", { value: "41" }, "41 (del 38 al 41 vacíos)"),
    h("option", { value: "37" }, "37 (termina en el CAR original)"));
  const reset = h("button", { type: "button", class: "btn ghost small-btn", hidden: true }, "Usar lo del servidor");
  const formatNote = h("p", { class: "muted small" });
  trailing.addEventListener("change", () => { state.options.trailingSeparator = trailing.checked; rememberOptions(); load(); });
  fields.addEventListener("change", () => { state.options.rceFieldCount = Number(fields.value); rememberOptions(); load(); });
  reset.addEventListener("click", () => { state.options = {}; rememberOptions(); load(); });

  // ---- Archivo y líneas
  const fileHolder = h("div", { "aria-live": "polite" });
  const linesHolder = h("div", {});
  const linesStatus = h("p", { class: "muted small", "aria-live": "polite" });

  put(holder,
    h("section", { class: "card" },
      tabs,
      h("p", { class: "muted" }, `${book.name}: archivo de reemplazo de propuesta para cargar en SIRE.`),
      h("form", { class: "filters", role: "search", "aria-label": "Período y búsqueda", on: { submit: (event) => event.preventDefault() } },
        h("div", { class: "field" }, h("label", { for: "sire-period" }, "Período"), h("div", { class: "split-row" }, period)),
        h("div", { class: "field" }, h("label", { for: "sire-search" }, "Buscar en las líneas"), search))),
    h("section", { class: "card", "aria-labelledby": "sire-formato" },
      h("h2", { id: "sire-formato" }, "Formato del TXT"),
      h("p", { class: "muted small" }, "La plantilla de SUNAT no fija estos dos puntos; se confirman al cargar un archivo real en SIRE. ",
        "Si SIRE lo rechaza por el formato, cámbialos aquí y vuelve a descargar."),
      h("div", { class: "sire-options" },
        h("label", { class: "check-inline", for: "sire-trailing" }, trailing, " Terminar cada línea con «|»"),
        book.code === "rce" ? h("div", { class: "field" }, h("label", { for: "sire-fields" }, "Campos por línea"), fields) : null,
        reset),
      formatNote),
    h("section", { class: "card", "aria-labelledby": "sire-archivo" },
      h("h2", { id: "sire-archivo" }, "Archivo del período"),
      fileHolder),
    h("section", { class: "card", "aria-labelledby": "sire-lineas" },
      h("h2", { id: "sire-lineas" }, "Líneas del archivo"),
      linesStatus, linesHolder));

  function rememberOptions() { memory.options[book.code] = { ...state.options }; }

  async function load() {
    const mySeq = ++seq;
    state.acknowledged = false;
    fileHolder.setAttribute("aria-busy", "true");
    linesHolder.setAttribute("aria-busy", "true");
    linesStatus.textContent = "Cargando…";
    try {
      const preview = await api(previewPath(base, book.code, state.period, state.options, state.preview?.serverDefaults));
      if (!isCurrent() || mySeq !== seq) return;
      state.preview = preview;
      state.options = { ...preview.txtOptions };
      drawFormat();
      drawFile();
      drawLines();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      state.preview = null;
      linesStatus.textContent = "";
      put(fileHolder, h("div", { class: "notice warn", role: "alert" }, failure.message));
      put(linesHolder);
    } finally {
      if (mySeq === seq) { fileHolder.removeAttribute("aria-busy"); linesHolder.removeAttribute("aria-busy"); }
    }
  }

  function drawFormat() {
    const p = state.preview;
    trailing.checked = p.txtOptions.trailingSeparator;
    fields.value = String(p.txtOptions.rceFieldCount);
    const note = optionsNote(p);
    reset.hidden = !note.custom;
    formatNote.textContent = note.custom
      ? `Esta descarga: ${note.text}. Es distinto de lo configurado en el servidor.`
      : `Esta descarga: ${note.text} (lo configurado en el servidor).`;
  }

  function drawFile() {
    const p = state.preview;
    const download = h("button", { type: "button", class: "btn primary" }, "Descargar ZIP para SIRE");
    const reason = h("p", { class: "muted small", "aria-live": "polite" });
    const fileError = h("p", { class: "field-error", role: "alert", hidden: true });
    const ack = h("input", { type: "checkbox", id: "sire-ack", checked: state.acknowledged });
    const refresh = () => {
      const s = downloadState(p, state.acknowledged);
      download.disabled = !s.canDownload;
      reason.textContent = s.reason;
    };
    ack.addEventListener("change", () => { state.acknowledged = ack.checked; refresh(); });
    download.addEventListener("click", async () => {
      download.disabled = true;
      fileError.hidden = true;
      try {
        const blob = await apiBlob(downloadPath(base, book.code, state.period, state.options, p.serverDefaults));
        saveBlob(blob, p.zipFileName);
      } catch (failure) {
        fileError.textContent = failure.message;
        fileError.hidden = false;
      } finally {
        refresh();
      }
    });

    put(fileHolder,
      h("dl", { class: "sire-file" },
        h("dt", {}, "ZIP"), h("dd", { class: "mono" }, p.zipFileName),
        h("dt", {}, "TXT dentro del ZIP"), h("dd", { class: "mono" }, p.fileName)),
      h("div", { class: "purchase-stats", role: "group", "aria-label": `Resumen de ${monthLabel(p.period)}` },
        stat(String(p.lineCount), p.lineCount === 1 ? "línea" : "líneas"),
        stat(String(p.fieldCount), "campos por línea"),
        totalsStats(p)),
      h("p", { class: "muted small" }, "Totales del registro en soles: las notas de crédito restan",
        p.book === "rvie" ? " y los comprobantes de baja van con importes en cero." : "; no se suman las excluidas de SIRE.",
        " En el TXT cada importe va en la moneda del comprobante."),
      p.hasInformation ? null : h("div", { class: "notice info" },
        `No hay comprobantes en ${monthLabel(p.period)}: el archivo va vacío y su nombre indica «sin información».`),
      p.left.count ? h("p", { class: "small" }, `${p.left.count} comprobante${p.left.count === 1 ? "" : "s"} del período no va${p.left.count === 1 ? "" : "n"} en el archivo (${p.left.reason}).`) : null,
      p.blocked ? h("div", { class: "notice error", role: "alert" }, "No se puede generar el archivo: ", p.blocked) : null,
      p.warnings.length ? h("div", { class: "notice warn" }, `Revisa antes de descargar (${p.warnings.length}):`,
        h("ul", {}, p.warnings.map((w) => h("li", {}, w)))) : null,
      p.warnings.length && !p.blocked ? h("label", { class: "check-inline", for: "sire-ack" }, ack, " Revisé las advertencias") : null,
      h("div", { class: "form-actions sire-download" }, download),
      reason, fileError,
      h("p", { class: "muted small" }, "Cárgalo en SIRE, en la propuesta del período, con «Reemplazar propuesta». ",
        "AYSunat no lo envía a SIRE ni cambia la propuesta."));
    refresh();
  }

  function drawLines() {
    const p = state.preview;
    if (!p) return;
    if (p.blocked) { linesStatus.textContent = ""; put(linesHolder); return; }
    if (!p.lines.length) {
      linesStatus.textContent = "";
      put(linesHolder, h("div", { class: "empty-state" }, h("p", {}, "El archivo no tiene líneas.")));
      return;
    }
    const lines = filterLines(p.lines, state.search);
    linesStatus.textContent = [
      lines.length === p.lines.length ? `${p.lines.length} línea${p.lines.length === 1 ? "" : "s"}.` : `${lines.length} de ${p.lines.length} líneas con esa búsqueda.`,
      p.truncated ? ` Se muestran las primeras ${p.lines.length} de ${p.lineCount}; el archivo lleva todas.` : "",
      " Abre una línea para ver cada campo tal como va en el TXT.",
    ].join("");
    if (!lines.length) { put(linesHolder, h("div", { class: "empty-state" }, h("p", {}, "Ninguna línea coincide."))); return; }

    put(linesHolder,
      h("div", { class: "sire-lines-head", "aria-hidden": "true" },
        h("span", {}, "Comprobante"), h("span", {}, "Emisión"), h("span", {}, book.counterpart), h("span", { class: "num" }, "Total")),
      h("ul", { class: "sire-lines", "aria-label": "Líneas del archivo" }, lines.map((line) => {
        const s = lineState(line.state);
        const item = h("details", { class: "sire-line" },
          h("summary", {},
            h("span", { class: "sire-line-doc" }, h("span", { class: "mono strong" }, line.ref),
              h("span", { class: "cell-sub" }, CPE_LABELS[line.docType] ?? line.docType),
              h("span", { class: `pill ${s.tone} cell-pill` }, s.label)),
            h("span", { class: "sire-line-date nowrap" }, formatDate(line.issueDate)),
            h("span", { class: "sire-line-party" }, line.counterpartName, h("span", { class: "cell-sub mono" }, line.counterpartDocNumber)),
            h("span", { class: "sire-line-total num mono nowrap" }, formatMoney(line.total, line.currency)),
            h("span", { class: "sire-line-toggle small" }, "Campos")));
        // Los campos se arman al abrir la línea (un período puede traer cientos).
        item.addEventListener("toggle", () => {
          if (item.open && item.childElementCount === 1) item.append(fieldsView(p.fieldLabels, line));
        });
        return h("li", {}, item);
      })));
  }

  load();
}

// Período y formato elegidos se conservan al cambiar de libro (mientras dure la página).
const memory = { period: null, options: {} };

function fieldsView(labels, line) {
  return h("div", { class: "sire-fields" },
    h("ol", { class: "sire-field-list" }, fieldRows(labels, line.fields).map((f) =>
      h("li", { class: f.empty ? "empty" : "" },
        h("span", { class: "sire-field-no mono" }, String(f.number)),
        h("span", { class: "sire-field-label" }, f.label),
        h("span", { class: "sire-field-value mono" }, f.empty ? "vacío" : f.value)))),
    h("p", { class: "small strong" }, "Línea del TXT"),
    h("pre", { class: "sire-raw mono", tabindex: "0" }, line.raw));
}

function totalsStats(p) {
  const t = p.totals;
  const money = (value) => formatMoney(value, "PEN");
  if (p.book === "rvie") {
    return [
      stat(money(t.taxableBase), "base gravada"),
      stat(money(t.igv), "IGV"),
      stat(money(t.total), "total"),
      Number(t.exported) ? stat(money(t.exported), "exportación") : null,
      p.pendingSunat ? stat(String(p.pendingSunat), "sin respuesta de SUNAT", "pending") : null,
    ];
  }
  return [
    stat(money(t.baseGravada), "base gravada"),
    stat(money(t.igv), "IGV"),
    stat(money(t.total), "total"),
    stat(money(t.creditoFiscal), "crédito fiscal", "ok"),
  ];
}

function stat(value, label, tone = "") {
  return h("div", { class: `purchase-stat ${tone}` }, h("strong", { class: "mono" }, value), h("span", {}, label));
}

function monthLabel(period) {
  const [year, month] = period.split("-").map(Number);
  return new Intl.DateTimeFormat("es-PE", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function put(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
