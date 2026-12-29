import { api, apiBlob } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { DOC_TYPE_LABELS, formatMoney, splitServerMessage, todayLima } from "./emission-form.js";
import { formatDate } from "./documents-form.js";
import {
  CLASSIFICATIONS, DESTINATION_LABELS, emptyPurchaseForm, emptyPurchaseItem, filterRegisterRows, isNote, isPurchaseFormDirty,
  needsBancarization, periodOf, PURCHASE_DOC_LABELS, PURCHASE_DOC_TYPES, purchaseBody, purchaseFieldLabel, purchaseNumber,
  purchaseTotalRows, SIRE_LABELS, SIRE_STATUSES, sireTone, supplierDocTypesFor, TAX_DESTINATIONS, validatePurchaseForm, withIssueDate,
} from "./purchases-form.js";

const PREVIEW_DELAY_MS = 450;
const SUPPLIER_DELAY_MS = 250;
const NEW_PATH = "nueva";

/**
 * Compras › Registro de compras. Subrutas:
 *   compras/registro          registro del mes con totales en soles
 *   compras/registro/nueva    registrar un comprobante de proveedor (vista previa antes de guardar)
 *   compras/registro/<CAR>    detalle y estado en SIRE
 *
 * @param {{ company: { companyId: string, permissions: string[] }, rest: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export function renderPurchases(holder, { company, rest, onDirtyChange, isCurrent }) {
  const parts = rest ? rest.split("/") : [];
  const ctx = {
    company,
    base: `/api/companies/${encodeURIComponent(company.companyId)}`,
    href: (path = "") => companyHref(company.companyId, path ? `compras/registro/${path}` : "compras/registro"),
    canWrite: company.permissions.includes("purchases:write"),
    onDirtyChange,
    isCurrent,
  };
  holder.className = "settings-page purchases-page";
  if (parts.length === 0) return renderList(holder, ctx);
  if (parts.length === 1 && parts[0] === NEW_PATH) {
    if (!ctx.canWrite) return notFound(holder, ctx, "Tu rol puede consultar compras, pero no registrarlas.");
    return renderForm(holder, ctx);
  }
  if (parts.length === 1) return renderDetail(holder, ctx, parts[0].toUpperCase());
  notFound(holder, ctx, "Pantalla no encontrada.");
}

function notFound(holder, ctx, message) {
  holder.removeAttribute("aria-busy");
  put(holder, h("section", { class: "card warning", role: "alert" }, h("p", {}, `${message} `), h("a", { href: ctx.href() }, "Volver al registro de compras")));
}

/** Como replaceChildren, pero omite null/false (replaceChildren los escribiría como texto). */
function put(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}

/** El router solo admite minúsculas en la ruta; el CAR es alfanumérico y se guarda en mayúsculas. */
const carPath = (car) => car.toLowerCase();

const money = (amount, currency = "PEN") => formatMoney(amount, currency);
const monthLabel = (period) => {
  const [year, month] = period.split("-").map(Number);
  return new Intl.DateTimeFormat("es-PE", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(year, month - 1, 1)));
};

// El mes y los filtros se conservan al volver del detalle (mientras dure la página).
const filterMemory = new Map();

// ======================================================================== Registro del mes

function renderList(holder, ctx) {
  holder.removeAttribute("aria-busy");
  const filters = { period: periodOf(todayLima()), search: "", sireStatus: "", onlyWithoutCredit: false, ...(filterMemory.get(ctx.company.companyId) ?? {}) };
  let register = null;
  let seq = 0;

  const period = h("input", { type: "month", id: "pur-period", value: filters.period, max: periodOf(todayLima()), required: true });
  const search = h("input", { type: "search", id: "pur-search", value: filters.search, placeholder: "Proveedor, RUC o F001-25", autocomplete: "off", spellcheck: "false" });
  const sire = h("select", { id: "pur-sire" }, h("option", { value: "" }, "Todos"), SIRE_STATUSES.map((s) => h("option", { value: s.code }, s.label)));
  sire.value = filters.sireStatus;
  const noCredit = h("input", { type: "checkbox", id: "pur-nocredit", checked: filters.onlyWithoutCredit });
  const csv = h("button", { type: "button", class: "btn ghost small-btn", on: { click: (event) => downloadCsv(event.currentTarget) } }, "Descargar CSV");

  const form = h("form", { class: "filters", role: "search", "aria-label": "Filtrar compras", on: { submit: (event) => event.preventDefault() } },
    h("div", { class: "field" }, h("label", { for: "pur-period" }, "Período"), h("div", { class: "split-row" }, period)),
    h("div", { class: "field" }, h("label", { for: "pur-search" }, "Buscar"), search),
    h("div", { class: "field" }, h("label", { for: "pur-sire" }, "Estado en SIRE"), sire),
    h("div", { class: "field" }, h("span", { class: "label-spacer", "aria-hidden": "true" }, " "),
      h("label", { class: "check-inline", for: "pur-nocredit" }, noCredit, " Solo sin crédito fiscal")));
  period.addEventListener("change", () => { if (period.value) { filters.period = period.value; remember(); load(); } });
  search.addEventListener("input", () => { filters.search = search.value; remember(); draw(); });
  sire.addEventListener("change", () => { filters.sireStatus = sire.value; remember(); draw(); });
  noCredit.addEventListener("change", () => { filters.onlyWithoutCredit = noCredit.checked; remember(); draw(); });

  const status = h("p", { class: "muted small", "aria-live": "polite" });
  const summary = h("div", {});
  const tableHolder = h("div", {});
  const fileError = h("p", { class: "field-error", role: "alert", hidden: true });

  put(holder, 
    h("section", { class: "card" }, form),
    h("section", { class: "card", "aria-labelledby": "pur-lista" },
      h("div", { class: "doc-head" }, h("h2", { id: "pur-lista" }, "Registro de compras"),
        h("div", { class: "form-actions inline" }, csv,
          ctx.canWrite ? h("a", { class: "btn primary small-btn", href: ctx.href(NEW_PATH) }, "+ Registrar compra") : null)),
      status, fileError, summary, tableHolder));

  function remember() { filterMemory.set(ctx.company.companyId, { ...filters }); }

  async function load() {
    const mySeq = ++seq;
    tableHolder.setAttribute("aria-busy", "true");
    status.textContent = "Cargando…";
    try {
      const result = await api(`${ctx.base}/reports/purchases?period=${encodeURIComponent(filters.period)}&format=json`);
      if (!ctx.isCurrent() || mySeq !== seq) return;
      register = result;
      draw();
    } catch (failure) {
      if (!ctx.isCurrent() || mySeq !== seq) return;
      status.textContent = "";
      put(summary);
      put(tableHolder, h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) tableHolder.removeAttribute("aria-busy");
    }
  }

  function draw() {
    if (!register) return;
    const t = register.totals;
    put(summary, 
      h("div", { class: "purchase-stats", role: "group", "aria-label": `Totales de ${monthLabel(register.period)} en soles` },
        stat(String(t.documents), t.documents === 1 ? "comprobante" : "comprobantes"),
        stat(money(t.baseGravada), "base gravada"),
        stat(money(t.igv), "IGV"),
        stat(money(t.total), "total"),
        stat(money(t.creditoFiscal), "crédito fiscal", "ok"),
        stat(String(register.withoutFiscalCredit), "sin crédito fiscal", register.withoutFiscalCredit ? "pending" : "")),
      h("p", { class: "muted small" }, "Totales en soles; las notas de crédito restan y no se suman las excluidas de SIRE",
        register.excludedFromSire ? ` (${register.excludedFromSire} excluida${register.excludedFromSire === 1 ? "" : "s"})` : "", "."),
      register.warnings.length ? h("div", { class: "notice warn" }, h("ul", { class: "plain small" }, register.warnings.map((w) => h("li", {}, w)))) : null);

    const rows = filterRegisterRows(register.rows, filters);
    if (register.rows.length === 0) {
      status.textContent = "";
      put(tableHolder, h("div", { class: "empty-state" }, h("p", {}, `No hay compras anotadas en ${monthLabel(register.period)}.`),
        ctx.canWrite ? h("a", { class: "btn ghost", href: ctx.href(NEW_PATH) }, "Registrar la primera") : null));
      return;
    }
    status.textContent = rows.length === register.rows.length
      ? `${rows.length} comprobante${rows.length === 1 ? "" : "s"} anotado${rows.length === 1 ? "" : "s"} en ${monthLabel(register.period)}.`
      : `${rows.length} de ${register.rows.length} comprobantes con esos filtros.`;
    if (!rows.length) { put(tableHolder, h("div", { class: "empty-state" }, h("p", {}, "Ningún comprobante coincide con los filtros."))); return; }
    put(tableHolder, h("div", { class: "table-scroll", role: "region", "aria-label": "Compras del período", tabindex: "0" },
      h("table", { class: "data-table purchases-table" },
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Comprobante"), h("th", { scope: "col" }, "Emisión"), h("th", { scope: "col" }, "Proveedor"),
          h("th", { scope: "col", class: "num" }, "Total"), h("th", { scope: "col", class: "num" }, "Crédito fiscal"))),
        h("tbody", {}, rows.map((row) => {
          const number = purchaseNumber(row.series, row.correlative);
          const ref = row.modifiedDocument ? purchaseNumber(row.modifiedDocument.series, row.modifiedDocument.correlative) : "";
          return h("tr", {},
            h("td", {}, h("a", { href: ctx.href(carPath(row.car)), class: "mono strong" }, number),
              h("span", { class: "cell-sub" }, PURCHASE_DOC_LABELS[row.docType] ?? row.docType, ref ? ` · modifica ${ref}` : ""),
              h("span", { class: `pill ${sireTone(row.sireStatus)} cell-pill` }, SIRE_LABELS[row.sireStatus] ?? row.sireStatus)),
            h("td", { class: "nowrap" }, formatDate(row.issueDate)),
            h("td", { class: "client-cell" }, row.supplierName, h("span", { class: "cell-sub mono" }, row.supplierDocNumber)),
            h("td", { class: "num mono nowrap" }, money(row.total, row.currency),
              row.currency === "USD" ? h("span", { class: "cell-sub" }, `${money(row.totalPen)} · TC ${row.exchangeRate}`) : null),
            h("td", { class: "num nowrap" }, row.canUseFiscalCredit
              ? h("span", { class: "mono" }, money(row.creditoFiscalPen))
              : h("span", { class: "pill pending", title: row.fiscalCreditRestrictionReason ?? "" }, "Sin crédito")));
        })))));
  }

  async function downloadCsv(button) {
    button.disabled = true;
    fileError.hidden = true;
    try {
      const blob = await apiBlob(`${ctx.base}/reports/purchases?period=${encodeURIComponent(filters.period)}&format=csv`);
      saveBlob(blob, `compras-${filters.period}.csv`);
    } catch (failure) {
      fileError.textContent = `CSV: ${failure.message}`;
      fileError.hidden = false;
    } finally {
      button.disabled = false;
    }
  }

  load();
}

function stat(value, label, tone = "") {
  return h("div", { class: `purchase-stat ${tone}` }, h("strong", { class: "mono" }, value), h("span", {}, label));
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// ======================================================================== Detalle

async function renderDetail(holder, ctx, car) {
  let record;
  try {
    record = await api(`${ctx.base}/purchases/${encodeURIComponent(car)}`);
  } catch (failure) {
    if (!ctx.isCurrent()) return;
    return notFound(holder, ctx, failure.status === 404 ? "No encontramos ese comprobante de compra." : failure.message);
  }
  if (!ctx.isCurrent()) return;
  holder.removeAttribute("aria-busy");
  draw();

  function draw() {
    const cur = record.currency;
    const d = record.detraction;
    const m = record.modifiedDocument;
    const rows = [
      ["Proveedor", [record.supplier.name, h("span", { class: "cell-sub mono" }, `${DOC_TYPE_LABELS[record.supplier.docType] ?? record.supplier.docType} ${record.supplier.docNumber}`)]],
      ["Emisión", formatDate(record.issueDate)],
      record.dueDate ? ["Vencimiento", formatDate(record.dueDate)] : null,
      ["Anotado en", monthLabel(record.accountingPeriod)],
      ["Moneda", cur === "USD" ? `Dólares · TC ${record.exchangeRate}` : "Soles"],
      ["Forma de pago", record.paymentMethod === "CREDITO" ? "Crédito" : "Contado"],
      ["Pagado por banco", record.isBancarizado ? "Sí" : "No"],
      m ? ["Modifica", `${PURCHASE_DOC_LABELS[m.docType] ?? m.docType} ${purchaseNumber(m.series, m.correlative)} del ${formatDate(m.issueDate)}`] : null,
      d?.hasDetraction ? ["Detracción", [d.depositProofNumber ? `Constancia ${d.depositProofNumber}` : "Sin constancia de depósito",
        d.depositDate ? ` · depositada el ${formatDate(d.depositDate)}` : "", d.detractionAmount ? ` · ${money(d.detractionAmount)}` : ""]] : null,
      ["CAR", h("span", { class: "mono break" }, record.car)],
    ].filter(Boolean);

    const statusSection = ctx.canWrite ? sireForm() : null;
    put(holder, 
      h("p", {}, h("a", { href: ctx.href() }, "← Registro de compras")),
      h("section", { class: "card", "aria-labelledby": "pur-detalle" },
        h("div", { class: "doc-head" },
          h("h2", { id: "pur-detalle" }, `${PURCHASE_DOC_LABELS[record.docType] ?? record.docType} ${record.fullNumber}`),
          h("span", { class: `pill ${sireTone(record.sireStatus)}` }, SIRE_LABELS[record.sireStatus] ?? record.sireStatus)),
        record.canUseFiscalCredit ? null : h("div", { class: "notice warn", role: "note" }, h("strong", {}, "Sin crédito fiscal. "), record.fiscalCreditRestrictionReason ?? ""),
        h("dl", { class: "detail-list" }, rows.map(([label, value]) => h("div", {}, h("dt", {}, label), h("dd", {}, value))))),
      h("section", { class: "card", "aria-labelledby": "pur-items" },
        h("h2", { id: "pur-items" }, "Detalle"),
        h("div", { class: "table-scroll", role: "region", "aria-label": "Ítems", tabindex: "0" },
          h("table", { class: "data-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Descripción"), h("th", { scope: "col" }, "Destino"),
              h("th", { scope: "col", class: "num" }, "Cant."), h("th", { scope: "col", class: "num" }, "Base"),
              h("th", { scope: "col", class: "num" }, "IGV"), h("th", { scope: "col", class: "num" }, "Total"))),
            h("tbody", {}, record.items.map((item) => h("tr", {},
              h("td", {}, item.description, h("span", { class: "cell-sub" }, CLASSIFICATIONS.find((c) => c.code === item.classification)?.label ?? "")),
              h("td", {}, DESTINATION_LABELS[item.taxDestination] ?? item.taxDestination),
              h("td", { class: "num mono" }, String(item.quantity).replace(/\.?0+$/, "")),
              h("td", { class: "num mono nowrap" }, money(item.netBase, cur)),
              h("td", { class: "num mono nowrap" }, money(item.igvAmount, cur)),
              h("td", { class: "num mono nowrap" }, money(item.totalAmount, cur))))))),
        totalsList(record.totals, cur, record.canUseFiscalCredit)),
      statusSection);
  }

  function sireForm() {
    const select = h("select", { id: "pur-sire-status" }, SIRE_STATUSES.map((s) => h("option", { value: s.code }, s.label)));
    select.value = record.sireStatus;
    const message = h("p", { class: "small", "aria-live": "polite" });
    const save = h("button", { type: "submit", class: "btn primary" }, "Guardar estado");
    return h("section", { class: "card", "aria-labelledby": "pur-sire-h" },
      h("h2", { id: "pur-sire-h" }, "Estado en SIRE"),
      h("p", { class: "muted small" }, "Anota aquí lo que hiciste con este comprobante en la propuesta del RCE. Los excluidos no se suman al registro ni al TXT."),
      h("form", { class: "filters", on: { submit: async (event) => {
        event.preventDefault();
        if (select.value === record.sireStatus) return;
        if (select.value === "EXCLUIDO" && !window.confirm(`¿Excluir ${record.fullNumber} del registro de compras?\n\nDejará de sumarse en los totales, el TXT del RCE y la preliquidación.`)) return;
        save.disabled = true;
        message.textContent = "Guardando…";
        try {
          record = await api(`${ctx.base}/purchases/${encodeURIComponent(record.car)}/sire-status`, { method: "PATCH", body: { status: select.value } });
          if (!ctx.isCurrent()) return;
          draw();
          holder.querySelector("#pur-sire-msg")?.replaceChildren("Estado guardado.");
        } catch (failure) {
          message.textContent = failure.message;
          save.disabled = false;
        }
      } } },
        h("div", { class: "field" }, h("label", { for: "pur-sire-status" }, "Estado"), select),
        h("div", { class: "form-actions inline" }, save)),
      h("p", { class: "small", id: "pur-sire-msg", "aria-live": "polite" }), message);
  }
}

function totalsList(totals, currency, canUseFiscalCredit) {
  return h("dl", { class: "totals" },
    purchaseTotalRows(totals).map((row) => [h("dt", {}, row.label), h("dd", { class: "mono" }, money(row.amount, currency))]),
    h("dt", { class: "grand" }, "Total"), h("dd", { class: "grand mono" }, money(totals.totalAdquisicion, currency)),
    h("dt", {}, "Crédito fiscal"), h("dd", { class: `mono ${canUseFiscalCredit ? "" : "muted"}` }, money(totals.totalCreditoFiscal, currency)));
}

// ======================================================================== Registrar compra

function renderForm(holder, ctx) {
  holder.removeAttribute("aria-busy");
  let form = emptyPurchaseForm(todayLima());
  let errors = {};
  let showAll = false;
  const touched = new Set();
  let dirty = false;
  let preview = null; // { key, data } | { key, error }
  let previewSeq = 0;
  let previewTimer;
  let supplierSeq = 0;
  let supplierTimer;
  let suggestions = [];

  const errorNodes = new Map();
  const controls = new Map();
  const domId = (key) => `compra-${key.replace(/\./g, "-")}`;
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
  const field = (key, label, control, ...extra) =>
    h("div", { class: "field" }, h("label", { for: domId(key) }, label), register(key, control), ...extra, errorNode(key));
  const input = (attrs, onValue) => h("input", { ...attrs, on: { input: (event) => { onValue(event.currentTarget.value); changed(); } } });
  const select = (options, value, onValue) => {
    const node = h("select", { on: { change: (event) => { onValue(event.currentTarget.value); changed(); } } }, options.map(([code, label]) => h("option", { value: code }, label)));
    node.value = value;
    return node;
  };

  // ---- Comprobante
  const docType = select(PURCHASE_DOC_TYPES.map((t) => [t.code, t.label]), form.docType, (value) => {
    form.docType = value;
    const allowed = supplierDocTypesFor(value);
    if (!allowed.includes(form.supplier.docType)) { form.supplier.docType = allowed[0]; }
    drawSupplierType(); drawNote();
  });
  const series = input({ maxlength: "4", class: "mono upper", autocomplete: "off", spellcheck: "false", placeholder: "F001" }, (v) => { form.series = v; });
  const correlative = input({ inputmode: "numeric", maxlength: "8", class: "mono", autocomplete: "off", placeholder: "1234" }, (v) => { form.correlative = v; });
  const issueDate = input({ type: "date", value: form.issueDate, max: todayLima() }, (v) => { form = withIssueDate(form, v); accountingPeriod.value = form.accountingPeriod; });
  const dueDate = input({ type: "date" }, (v) => { form.dueDate = v; });
  const accountingPeriod = input({ type: "month", value: form.accountingPeriod, "aria-describedby": "compra-period-help" }, (v) => { form.accountingPeriod = v; form.periodTouched = true; });
  const docCard = h("section", { class: "card", "aria-labelledby": "compra-doc" },
    h("h2", { id: "compra-doc" }, "Comprobante del proveedor"),
    h("div", { class: "field-grid" },
      field("docType", "Tipo", docType),
      field("series", "Serie", series),
      field("correlative", "Número", correlative),
      field("issueDate", "Fecha de emisión", issueDate),
      field("dueDate", h("span", {}, "Vencimiento", h("span", { class: "muted" }, " (opcional)")), dueDate),
      field("accountingPeriod", "Anotar en el período", accountingPeriod,
        h("p", { class: "field-help", id: "compra-period-help" }, "Por defecto, el mes de emisión. Anotarlo después puede hacer perder el crédito fiscal."))));

  // ---- Proveedor
  const supplierType = h("select", { on: { change: (event) => { form.supplier.docType = event.currentTarget.value; changed(); } } });
  const datalist = h("datalist", { id: "compra-proveedores" });
  const supplierNumber = input({ class: "mono", maxlength: "15", autocomplete: "off", spellcheck: "false", list: "compra-proveedores", placeholder: "RUC" }, (v) => {
    form.supplier.docNumber = v.trim();
    const match = suggestions.find((s) => s.docNumber === form.supplier.docNumber);
    if (match) fillSupplier(match);
    findSuppliers(v);
  });
  const supplierName = input({ maxlength: "255", autocomplete: "off", list: "compra-proveedores-nombres" }, (v) => {
    form.supplier.name = v;
    const match = suggestions.find((s) => s.name === v.trim());
    if (match) fillSupplier(match);
    else findSuppliers(v);
  });
  const namesList = h("datalist", { id: "compra-proveedores-nombres" });
  const supplierNote = h("p", { class: "field-help", "aria-live": "polite" });
  const supplierCard = h("section", { class: "card", "aria-labelledby": "compra-prov" },
    h("h2", { id: "compra-prov" }, "Proveedor"),
    h("div", { class: "field-grid" },
      field("supplier.docType", "Documento", supplierType),
      field("supplier.docNumber", "Número", supplierNumber, datalist),
      h("div", { class: "field span-2" }, h("label", { for: domId("supplier.name") }, "Nombre o razón social"), register("supplier.name", supplierName), namesList, supplierNote, errorNode("supplier.name"))));

  function drawSupplierType() {
    put(supplierType, ...supplierDocTypesFor(form.docType).map((code) => h("option", { value: code }, DOC_TYPE_LABELS[code] ?? code)));
    supplierType.value = form.supplier.docType;
    supplierNumber.placeholder = form.supplier.docType === "6" ? "RUC" : "Número";
  }
  function fillSupplier(s) {
    if (supplierDocTypesFor(form.docType).includes(s.docType)) form.supplier.docType = s.docType;
    form.supplier.docNumber = s.docNumber;
    form.supplier.name = s.name;
    supplierType.value = form.supplier.docType;
    supplierNumber.value = s.docNumber;
    supplierName.value = s.name;
    supplierNote.textContent = s.isHabido === false || s.isActive === false
      ? "Atención: este proveedor figura como no habido o inactivo."
      : "Proveedor ya registrado en esta empresa.";
  }
  function findSuppliers(text) {
    clearTimeout(supplierTimer);
    const term = String(text ?? "").trim();
    if (term.length < 2) return;
    supplierTimer = setTimeout(async () => {
      const mySeq = ++supplierSeq;
      try {
        const result = await api(`${ctx.base}/purchases/suppliers?search=${encodeURIComponent(term)}&limit=10`);
        if (!ctx.isCurrent() || mySeq !== supplierSeq) return;
        suggestions = result.data;
        put(datalist, ...suggestions.map((s) => h("option", { value: s.docNumber }, s.name)));
        put(namesList, ...suggestions.map((s) => h("option", { value: s.name }, s.docNumber)));
      } catch {
        // Autocompletar es una ayuda: si falla, se escribe a mano.
      }
    }, SUPPLIER_DELAY_MS);
  }

  // ---- Moneda y pago
  const currency = select([["PEN", "Soles (S/)"], ["USD", "Dólares (US$)"]], form.currency, (v) => { form.currency = v; rateField.hidden = v !== "USD"; });
  const exchangeRate = input({ inputmode: "decimal", class: "mono", placeholder: "3.750", autocomplete: "off" }, (v) => { form.exchangeRate = v; });
  const rateField = field("exchangeRate", "Tipo de cambio", exchangeRate, h("p", { class: "field-help" }, "El de venta publicado por la SBS para la fecha de emisión."));
  rateField.hidden = true;
  const payment = select([["CONTADO", "Contado"], ["CREDITO", "Crédito"]], form.paymentMethod, (v) => { form.paymentMethod = v; });
  const bank = h("input", { type: "checkbox", id: "compra-bancarizado", on: { change: (event) => { form.isBancarizado = event.currentTarget.checked; changed(); } } });
  const bankHelp = h("p", { class: "field-help", id: "compra-bank-help" });
  const paymentCard = h("section", { class: "card", "aria-labelledby": "compra-pago" },
    h("h2", { id: "compra-pago" }, "Moneda y pago"),
    h("div", { class: "field-grid" },
      field("currency", "Moneda", currency), rateField, field("paymentMethod", "Forma de pago", payment)),
    h("label", { class: "check-inline", for: "compra-bancarizado" }, bank, " Se pagó por banco (transferencia, depósito, tarjeta o cheque)"),
    bankHelp);

  // ---- Nota de crédito o débito
  const mType = select([["01", "Factura"], ["03", "Boleta de venta"]], form.modifiedDocument.docType, (v) => { form.modifiedDocument.docType = v; });
  const mSeries = input({ maxlength: "4", class: "mono upper", autocomplete: "off", placeholder: "F001" }, (v) => { form.modifiedDocument.series = v; });
  const mCorrelative = input({ inputmode: "numeric", maxlength: "8", class: "mono", autocomplete: "off" }, (v) => { form.modifiedDocument.correlative = v; });
  const mDate = input({ type: "date", max: todayLima() }, (v) => { form.modifiedDocument.issueDate = v; });
  const noteCard = h("section", { class: "card", "aria-labelledby": "compra-nota", hidden: true },
    h("h2", { id: "compra-nota" }, "Comprobante que modifica"),
    h("p", { class: "muted small" }, "Una nota de crédito resta del registro; una de débito suma."),
    h("div", { class: "field-grid" },
      field("modifiedDocument.docType", "Tipo", mType),
      field("modifiedDocument.series", "Serie", mSeries),
      field("modifiedDocument.correlative", "Número", mCorrelative),
      field("modifiedDocument.issueDate", "Fecha de emisión", mDate)));
  function drawNote() { noteCard.hidden = !isNote(form.docType); }

  // ---- Detracción
  const detr = form.detraction;
  const hasDetraction = h("input", { type: "checkbox", id: "compra-detraccion", on: { change: (event) => { detr.hasDetraction = event.currentTarget.checked; detrFields.hidden = !detr.hasDetraction; changed(); } } });
  const detrFields = h("div", { class: "subform", hidden: true },
    h("div", { class: "field-grid" },
      field("detraction.detractionCode", h("span", {}, "Código del bien o servicio", h("span", { class: "muted" }, " (opcional)")), input({ maxlength: "3", class: "mono", placeholder: "037" }, (v) => { detr.detractionCode = v; })),
      field("detraction.detractionPercentage", h("span", {}, "Porcentaje", h("span", { class: "muted" }, " (opcional)")), input({ inputmode: "decimal", class: "mono", placeholder: "12" }, (v) => { detr.detractionPercentage = v; })),
      field("detraction.detractionAmount", h("span", {}, "Importe depositado (S/)", h("span", { class: "muted" }, " (opcional)")), input({ inputmode: "decimal", class: "mono" }, (v) => { detr.detractionAmount = v; })),
      field("detraction.depositDate", "Fecha de depósito", input({ type: "date", max: todayLima() }, (v) => { detr.depositDate = v; })),
      field("detraction.depositProofNumber", "N.° de constancia", input({ maxlength: "30", class: "mono", autocomplete: "off" }, (v) => { detr.depositProofNumber = v; }))),
    h("p", { class: "field-help" }, "Sin fecha y constancia de depósito, el crédito fiscal queda suspendido hasta que se deposite."));
  const detractionCard = h("section", { class: "card", "aria-labelledby": "compra-spot" },
    h("h2", { id: "compra-spot" }, "Detracción"),
    h("label", { class: "check-inline", for: "compra-detraccion" }, hasDetraction, " La operación está sujeta a detracción (SPOT)"),
    detrFields);

  // ---- Ítems
  const itemList = h("div", { class: "item-list" });
  const addItem = h("button", { type: "button", class: "btn ghost", on: { click: () => {
    form.items.push(emptyPurchaseItem());
    drawItems(); changed();
    controls.get(`items.${form.items.length - 1}.description`)?.focus();
  } } }, "+ Agregar ítem");
  const itemsCard = h("section", { class: "card", "aria-labelledby": "compra-items" },
    h("h2", { id: "compra-items" }, "Detalle"),
    h("p", { class: "muted small" }, "Escribe el valor unitario sin IGV; el IGV y el total se calculan."),
    itemList, errorNode("items"), h("div", { class: "form-actions inline" }, addItem));

  function drawItems() {
    for (const key of [...controls.keys()]) if (key.startsWith("items.")) controls.delete(key);
    for (const key of [...errorNodes.keys()]) if (key.startsWith("items.") ) errorNodes.delete(key);
    put(itemList, ...form.items.map((item, index) => {
      const key = (name) => `items.${index}.${name}`;
      const description = input({ maxlength: "500", value: item.description, autocomplete: "off" }, (v) => { item.description = v; });
      const quantity = input({ inputmode: "decimal", class: "mono", value: item.quantity }, (v) => { item.quantity = v; });
      const unitValue = input({ inputmode: "decimal", class: "mono", value: item.unitValue, placeholder: "0.00" }, (v) => { item.unitValue = v; });
      const destination = select(TAX_DESTINATIONS.map((d) => [d.code, d.label]), item.taxDestination, (v) => {
        item.taxDestination = v;
        destinationHelp.textContent = TAX_DESTINATIONS.find((d) => d.code === v)?.help ?? "";
      });
      const destinationHelp = h("p", { class: "field-help" }, TAX_DESTINATIONS.find((d) => d.code === item.taxDestination)?.help ?? "");
      const classification = select([["", "Sin clasificar"], ...CLASSIFICATIONS.map((c) => [c.code, c.label])], item.classification, (v) => { item.classification = v; });
      const remove = form.items.length > 1
        ? h("button", { type: "button", class: "btn ghost danger small-btn", "aria-label": `Quitar ítem ${index + 1}`, on: { click: () => {
          form.items.splice(index, 1);
          drawItems(); changed();
          controls.get(`items.${Math.max(0, index - 1)}.description`)?.focus();
        } } }, "Quitar")
        : null;
      return h("fieldset", { class: "item-row" },
        h("legend", {}, `Ítem ${index + 1}`),
        h("div", { class: "item-grid" },
          h("div", { class: "field item-description" }, h("label", { for: domId(key("description")) }, "Descripción"), register(key("description"), description), errorNode(key("description"))),
          h("div", { class: "field" }, h("label", { for: domId(key("taxDestination")) }, "Destino del IGV"), register(key("taxDestination"), destination), destinationHelp),
          h("div", { class: "field" }, h("label", { for: domId(key("classification")) }, "Clasificación"), register(key("classification"), classification)),
          h("div", { class: "field" }, h("label", { for: domId(key("quantity")) }, "Cantidad"), register(key("quantity"), quantity), errorNode(key("quantity"))),
          h("div", { class: "field" }, h("label", { for: domId(key("unitValue")) }, "Valor unitario sin IGV"), register(key("unitValue"), unitValue), errorNode(key("unitValue")))),
        remove ? h("div", { class: "item-actions" }, remove) : null);
    }));
    showErrors();
  }

  // ---- Vista previa y registro
  const previewBody = h("div", { "aria-live": "polite" });
  const summaryBox = h("div", { class: "form-error", role: "alert", hidden: true });
  const save = h("button", { type: "button", class: "btn primary", on: { click: onSave } }, "Registrar compra");
  const previewCard = h("section", { class: "card preview-card", "aria-labelledby": "compra-vista" },
    h("h2", { id: "compra-vista" }, "Vista previa"),
    previewBody, summaryBox,
    h("div", { class: "form-actions" }, save, h("a", { class: "btn ghost", href: ctx.href() }, "Cancelar")));

  const bodyKey = () => JSON.stringify(purchaseBody(form));

  function computeErrors() { errors = validatePurchaseForm(form, todayLima()); }
  function showErrors() {
    for (const [key, node] of errorNodes) {
      const message = errors[key];
      const visible = Boolean(message) && (showAll || touched.has(key) || key === "items");
      node.textContent = visible ? message : "";
      node.hidden = !visible;
      controls.get(key)?.setAttribute("aria-invalid", visible ? "true" : "false");
    }
  }

  function changed() {
    computeErrors();
    showErrors();
    const nowDirty = isPurchaseFormDirty(form);
    if (nowDirty !== dirty) { dirty = nowDirty; ctx.onDirtyChange(dirty); }
    summaryBox.hidden = true;
    requestPreview();
  }

  function requestPreview() {
    clearTimeout(previewTimer);
    if (Object.keys(errors).length) { drawPreview(); return; }
    const key = bodyKey();
    if (preview?.key === key) { drawPreview(); return; }
    drawPreview(true);
    previewTimer = setTimeout(async () => {
      const mySeq = ++previewSeq;
      try {
        const data = await api(`${ctx.base}/purchases/preview`, { method: "POST", body: JSON.parse(key) });
        if (!ctx.isCurrent() || mySeq !== previewSeq) return;
        preview = { key, data };
      } catch (failure) {
        if (!ctx.isCurrent() || mySeq !== previewSeq) return;
        preview = { key, error: failure.message };
      }
      drawPreview();
    }, PREVIEW_DELAY_MS);
  }

  function drawPreview(loading = false) {
    const current = preview?.key === bodyKey() ? preview : null;
    const pending = Object.keys(errors);
    // Ayuda de bancarización con el total calculado (o sin él, mientras tanto).
    const total = current?.data?.record.totals.totalAdquisicion;
    bankHelp.textContent = total && needsBancarization(total, form.currency) && !form.isBancarizado
      ? `El total supera ${form.currency === "USD" ? "US$ 500" : "S/ 2,000"}: si no se pagó por banco, no da crédito fiscal (Ley 28194).`
      : `Obligatorio desde ${form.currency === "USD" ? "US$ 500" : "S/ 2,000"} para usar el crédito fiscal.`;
    save.disabled = Boolean(pending.length || !current?.data || current.data.duplicate);
    if (pending.length) {
      put(previewBody, h("p", { class: "muted" }, showAll ? "Corrige los campos marcados para ver el cálculo." : "Completa el comprobante para ver el cálculo."));
      return;
    }
    if (!current || loading) { put(previewBody, h("p", { class: "muted" }, "Calculando…")); return; }
    if (current.error) {
      const { title, items } = splitServerMessage(current.error);
      put(previewBody, h("div", { class: "notice warn", role: "alert" }, title, items.length ? h("ul", { class: "plain small" }, items.map((i) => h("li", {}, i))) : null));
      return;
    }
    const { record, duplicate } = current.data;
    put(previewBody, 
      h("p", { class: "preview-number mono" }, `${PURCHASE_DOC_LABELS[record.docType]} ${record.fullNumber}`),
      h("p", { class: "small" }, record.supplier.name, h("span", { class: "cell-sub mono" }, record.supplier.docNumber)),
      duplicate ? h("div", { class: "notice warn", role: "alert" },
        h("strong", {}, "Ya está registrado. "),
        `${duplicate.fullNumber} de ${duplicate.supplierName} se anotó en ${monthLabel(duplicate.accountingPeriod)}. `,
        h("a", { href: ctx.href(carPath(duplicate.car)) }, "Ver el registro")) : null,
      totalsList(record.totals, record.currency, record.canUseFiscalCredit),
      record.canUseFiscalCredit
        ? h("p", { class: "small" }, h("span", { class: "pill ok" }, "Con crédito fiscal"))
        : h("div", { class: "notice warn" }, h("strong", {}, "Sin crédito fiscal. "), record.fiscalCreditRestrictionReason ?? ""),
      record.accountingPeriod !== periodOf(record.issueDate) ? h("p", { class: "muted small" }, `Se anotará en ${monthLabel(record.accountingPeriod)}.`) : null);
  }

  function showSummary(title, items = []) {
    put(summaryBox, h("p", {}, title), items.length ? h("ul", {}, items.map((item) => h("li", {}, item))) : null);
    summaryBox.hidden = false;
  }

  async function onSave() {
    showAll = true;
    computeErrors();
    showErrors();
    const keys = Object.keys(errors);
    if (keys.length) {
      showSummary("Revisa estos campos:", keys.map((key) => `${purchaseFieldLabel(key)}: ${errors[key]}`));
      controls.get(keys[0])?.focus();
      return;
    }
    const current = preview?.key === bodyKey() ? preview.data : null;
    if (!current || current.duplicate) return;
    const { record } = current;
    const question = `¿Registrar ${PURCHASE_DOC_LABELS[record.docType]} ${record.fullNumber} de ${record.supplier.name} por ${money(record.totals.totalAdquisicion, record.currency)}?\n\n`
      + `Se anotará en ${monthLabel(record.accountingPeriod)}${record.canUseFiscalCredit ? ` con ${money(record.totals.totalCreditoFiscal, record.currency)} de crédito fiscal.` : " sin crédito fiscal."}`;
    if (!window.confirm(question)) return;
    save.disabled = true;
    save.textContent = "Registrando…";
    try {
      const saved = await api(`${ctx.base}/purchases`, { method: "POST", body: purchaseBody(form) });
      if (!ctx.isCurrent()) return;
      dirty = false;
      ctx.onDirtyChange(false);
      drawResult(saved);
    } catch (failure) {
      if (!ctx.isCurrent()) return;
      if (failure.code === "NETWORK_ERROR") {
        showSummary("Se perdió la conexión al registrar.", ["Puede que sí se haya guardado: revisa el registro del mes antes de volver a intentarlo."]);
      } else {
        const { title, items } = splitServerMessage(failure.message);
        showSummary(`No se registró: ${title}`, items);
      }
      preview = null;
      requestPreview();
    } finally {
      if (ctx.isCurrent()) save.textContent = "Registrar compra";
    }
  }

  function drawResult(saved) {
    const again = h("button", { type: "button", class: "btn primary", on: { click: () => restart(saved) } }, "Registrar otra compra");
    const card = h("section", { class: "card result-card", "aria-labelledby": "compra-resultado", tabindex: "-1" },
      h("h2", { id: "compra-resultado" }, `${PURCHASE_DOC_LABELS[saved.docType]} ${saved.fullNumber} registrada`),
      h("dl", { class: "detail-list" },
        h("div", {}, h("dt", {}, "Proveedor"), h("dd", {}, saved.supplier.name)),
        h("div", {}, h("dt", {}, "Total"), h("dd", { class: "mono" }, money(saved.totals.totalAdquisicion, saved.currency))),
        h("div", {}, h("dt", {}, "Crédito fiscal"), h("dd", { class: "mono" }, saved.canUseFiscalCredit ? money(saved.totals.totalCreditoFiscal, saved.currency) : "Sin crédito fiscal")),
        h("div", {}, h("dt", {}, "Anotado en"), h("dd", {}, monthLabel(saved.accountingPeriod)))),
      h("div", { class: "form-actions inline" }, again,
        h("a", { class: "btn ghost", href: ctx.href(carPath(saved.car)) }, "Ver detalle"),
        h("a", { class: "btn ghost", href: ctx.href() }, "Ir al registro")));
    put(holder, card);
    card.focus();
  }

  // Otra compra: se conservan tipo, fechas, período y moneda (suele cargarse un mes de golpe).
  function restart(saved) {
    filterMemory.set(ctx.company.companyId, { ...(filterMemory.get(ctx.company.companyId) ?? {}), period: saved.accountingPeriod });
    const keep = { docType: form.docType, issueDate: form.issueDate, accountingPeriod: form.accountingPeriod, periodTouched: form.periodTouched, currency: form.currency, exchangeRate: form.exchangeRate };
    renderFormWith(keep);
  }
  function renderFormWith(keep) {
    put(holder);
    const next = renderForm(holder, ctx);
    return next?.prefill?.(keep);
  }

  function mount() {
    drawSupplierType(); drawNote(); drawItems();
    put(holder, 
      h("p", {}, h("a", { href: ctx.href() }, "← Registro de compras")),
      h("div", { class: "emission-layout" },
        h("div", { class: "emission-main" }, docCard, supplierCard, paymentCard, noteCard, detractionCard, itemsCard),
        h("div", { class: "emission-side" }, previewCard)));
    computeErrors();
    showErrors();
    drawPreview();
  }
  mount();

  return {
    /** Rellena tipo, fechas y moneda al registrar otra compra seguida. */
    prefill(keep) {
      Object.assign(form, keep);
      docType.value = form.docType; issueDate.value = form.issueDate; accountingPeriod.value = form.accountingPeriod;
      currency.value = form.currency; exchangeRate.value = form.exchangeRate; rateField.hidden = form.currency !== "USD";
      drawSupplierType(); drawNote();
      computeErrors(); showErrors(); drawPreview();
      supplierNumber.focus();
    },
  };
}
