import { api, apiBlob, ApiClientError } from "./api.js";
import { h } from "./dom.js";
import {
  AFFECTATION_GROUPS, AFFECTATION_LABELS, canPreview, CPE_TYPES, currencySymbol, docTypeLabel, docTypesFor, downloadName,
  emissionBody, emptyEmissionForm, emptyItem, EXPORT, EXPORT_OPERATIONS, fieldLabel, formatMoney, isEmissionFormDirty,
  isExportForm, isGratuitous, MAX_INSTALLMENTS, needsServiceCountry, splitInstallments, splitServerMessage, STATUS_LABELS,
  statusTone, todayLima, totalRows, UNITS, validateEmissionForm,
} from "./emission-form.js";

const PREVIEW_DELAY_MS = 450;

/**
 * Ventas › Emitir comprobante: factura o boleta con vista previa calculada por la API
 * (mismo motor que la emisión) antes de confirmar.
 *
 * @param {{ company: { companyId: string, legalName: string }, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export async function renderEmission(holder, { company, onDirtyChange, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  let allSeries;
  let options;
  try {
    [allSeries, options] = await Promise.all([api(`${base}/series`).then((r) => r.data), api(`${base}/cpe/emission-options`)]);
  } catch (error) {
    if (!isCurrent()) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (!isCurrent()) return;
  holder.removeAttribute("aria-busy");
  holder.className = "settings-page emission-page";

  const seriesFor = (cpeType) => allSeries.filter((row) => row.cpeType === cpeType && row.isActive).map((row) => row.series).sort();
  const firstType = CPE_TYPES.find((type) => seriesFor(type.code).length)?.code ?? "01";

  let form = emptyEmissionForm(todayLima(), firstType);
  form.series = seriesFor(firstType)[0] ?? "";
  let dirty = false;
  let showAll = false;
  const touched = new Set();
  let preview = null; // { key, data } | { key, error }
  let previewSeq = 0;
  let previewTimer;
  let errors = {};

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

  // ---------- Comprobante ----------
  const typeButtons = h("div", { class: "segmented", role: "radiogroup", "aria-label": "Tipo de comprobante" });
  const seriesSelect = register("series", h("select", { name: "series" }));
  const issueDate = register("issueDate", h("input", { type: "date", name: "issueDate", value: form.issueDate, max: todayLima() }));
  const currency = h("select", { id: "emision-currency", name: "currency" }, h("option", { value: "PEN" }, "Soles (S/)"), h("option", { value: "USD" }, "Dólares (US$)"));
  const exchangeRate = register("exchangeRate", h("input", { name: "exchangeRate", inputmode: "decimal", autocomplete: "off", placeholder: "3.750", class: "mono" }));
  const rateField = h("div", { class: "field", hidden: true },
    h("label", { for: "emision-exchangeRate" }, "Tipo de cambio"), exchangeRate,
    h("p", { class: "field-help" }, "Tipo de cambio venta publicado por SUNAT para la fecha de emisión."), errorNode("exchangeRate"));

  function drawTypes() {
    typeButtons.replaceChildren(...CPE_TYPES.map((type) => {
      const available = seriesFor(type.code).length > 0;
      const selected = form.cpeType === type.code;
      return h("button", {
        type: "button", role: "radio", "aria-checked": selected ? "true" : "false", class: selected ? "segment selected" : "segment",
        title: available ? undefined : "No hay series activas para este comprobante",
        on: { click: () => changeType(type.code) },
      }, type.label);
    }));
  }
  function drawSeries() {
    const list = seriesFor(form.cpeType);
    seriesSelect.replaceChildren(...(list.length ? list.map((series) => h("option", { value: series }, series)) : [h("option", { value: "" }, "Sin series")]));
    seriesSelect.disabled = list.length === 0;
    seriesSelect.value = form.series;
  }
  function changeType(code) {
    if (code === form.cpeType) return;
    form.cpeType = code;
    form.series = seriesFor(code)[0] ?? "";
    const allowed = docTypesFor(code, isExportForm(form));
    if (!allowed.includes(form.client.docType)) form.client.docType = allowed[0];
    if (code === "03") {
      form.paymentMethod = "CONTADO";
      form.installments = [];
      form.items.forEach((item) => { if (item.affectationType === EXPORT) item.affectationType = "10"; });
    }
    drawTypes(); drawSeries(); drawClient(); drawItems(); drawExport(); drawPayment();
    changed();
  }
  seriesSelect.addEventListener("change", () => { form.series = seriesSelect.value; changed(); });
  issueDate.addEventListener("change", () => { form.issueDate = issueDate.value; changed(); });
  currency.addEventListener("change", () => { form.currency = currency.value; rateField.hidden = form.currency !== "USD"; drawItemsHeaderCurrency(); changed(); });
  exchangeRate.addEventListener("input", () => { form.exchangeRate = exchangeRate.value; changed(); });

  const docCard = h("section", { class: "card", "aria-labelledby": "emision-doc" },
    h("h2", { id: "emision-doc" }, "Comprobante"),
    typeButtons,
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", { for: "emision-series" }, "Serie"), seriesSelect, errorNode("series")),
      h("div", { class: "field" }, h("label", { for: "emision-issueDate" }, "Fecha de emisión"), issueDate,
        h("p", { class: "field-help" }, "Hoy, salvo que regularices una venta reciente."), errorNode("issueDate")),
      h("div", { class: "field" }, h("label", { for: "emision-currency" }, "Moneda"), currency),
      rateField));

  // ---------- Cliente ----------
  const docType = register("client.docType", h("select", { name: "docType" }));
  const docNumber = register("client.docNumber", h("input", { name: "docNumber", autocomplete: "off", spellcheck: "false", class: "mono", maxlength: 15 }));
  const clientName = register("client.name", h("input", { name: "name", autocomplete: "off", maxlength: 300 }));
  const address = register("client.address", h("input", { name: "address", autocomplete: "off", maxlength: 300 }));
  const email = register("client.email", h("input", { name: "email", type: "email", autocomplete: "off", maxlength: 200 }));
  const countryCode = register("client.countryCode", h("input", { name: "countryCode", autocomplete: "off", maxlength: 2, class: "mono upper", placeholder: "US" }));
  const docNumberLabel = h("label", { for: "emision-client-docNumber" }, "Número");
  const nameLabel = h("label", { for: "emision-client-name" }, "Nombre o razón social");
  const docHelp = h("p", { class: "field-help", id: "emision-client-docNumber-ayuda" });
  docNumber.setAttribute("aria-describedby", `emision-client-docNumber-ayuda ${docNumber.getAttribute("aria-describedby")}`);
  const countryField = h("div", { class: "field", hidden: true },
    h("label", { for: "emision-client-countryCode" }, "País del cliente", h("span", { class: "muted" }, " (opcional)")), countryCode,
    h("p", { class: "field-help" }, "Código de 2 letras: US, ES, CL…"), errorNode("client.countryCode"));

  function drawClient() {
    const isExport = isExportForm(form);
    const allowed = docTypesFor(form.cpeType, isExport);
    if (!allowed.includes(form.client.docType)) form.client.docType = allowed[0];
    docType.replaceChildren(...allowed.map((code) => h("option", { value: code }, docTypeLabel(code, isExport))));
    docType.value = form.client.docType;
    docType.disabled = allowed.length === 1;
    const unidentified = form.client.docType === "0" && !isExport;
    docNumber.disabled = unidentified;
    if (unidentified) { docNumber.value = ""; form.client.docNumber = ""; }
    docNumberLabel.replaceChildren("Número", unidentified ? h("span", { class: "muted" }, " (no aplica)") : "");
    nameLabel.replaceChildren(form.cpeType === "01" && !isExport ? "Razón social" : "Nombre o razón social", unidentified ? h("span", { class: "muted" }, " (opcional)") : "");
    clientName.placeholder = unidentified ? "CLIENTES VARIOS" : "";
    docHelp.textContent = unidentified
      ? "Boleta a clientes varios: solo hasta S/ 700. Por encima, identifica al cliente."
      : form.client.docType === "6" ? "11 dígitos. El nombre debe ser el registrado en SUNAT." : "";
    docHelp.hidden = !docHelp.textContent;
    countryField.hidden = !isExport;
  }
  docType.addEventListener("change", () => { form.client.docType = docType.value; drawClient(); changed(); });
  docNumber.addEventListener("input", () => { form.client.docNumber = docNumber.value.trim(); changed(); });
  clientName.addEventListener("input", () => { form.client.name = clientName.value; changed(); });
  address.addEventListener("input", () => { form.client.address = address.value; changed(); });
  email.addEventListener("input", () => { form.client.email = email.value; changed(); });
  countryCode.addEventListener("input", () => { countryCode.value = countryCode.value.toUpperCase(); form.client.countryCode = countryCode.value; changed(); });

  const clientCard = h("section", { class: "card", "aria-labelledby": "emision-cliente" },
    h("h2", { id: "emision-cliente" }, "Cliente"),
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", { for: "emision-client-docType" }, "Documento"), docType, errorNode("client.docType")),
      h("div", { class: "field" }, docNumberLabel, docNumber, docHelp, errorNode("client.docNumber")),
      h("div", { class: "field span-2" }, nameLabel, clientName, errorNode("client.name")),
      h("div", { class: "field span-2" }, h("label", { for: "emision-client-address" }, "Dirección", h("span", { class: "muted" }, " (opcional)")), address, errorNode("client.address")),
      h("div", { class: "field" }, h("label", { for: "emision-client-email" }, "Correo", h("span", { class: "muted" }, " (opcional)")), email, errorNode("client.email")),
      countryField));

  // ---------- Detalle ----------
  const includesIgv = h("input", { type: "checkbox", id: "emision-priceIncludesIgv", checked: form.priceIncludesIgv });
  includesIgv.addEventListener("change", () => { form.priceIncludesIgv = includesIgv.checked; drawItemsHeaderCurrency(); changed(); });
  const itemsHolder = h("div", { class: "item-list" });
  const itemsError = errorNode("items");
  itemsError.setAttribute("role", "alert");
  const addItem = h("button", { type: "button", class: "btn ghost", on: { click: () => {
    form.items.push(emptyItem());
    drawItems(); changed();
    controls.get(`items.${form.items.length - 1}.description`)?.focus();
  } } }, "+ Agregar ítem");

  const priceLabel = (item) => isGratuitous(item.affectationType)
    ? `Valor referencial (${currencySymbol(form.currency)})`
    : item.affectationType === "10" ? `Precio unitario ${form.priceIncludesIgv ? "con" : "sin"} IGV (${currencySymbol(form.currency)})` : `Precio unitario (${currencySymbol(form.currency)})`;
  const priceLabels = [];
  function drawItemsHeaderCurrency() {
    priceLabels.forEach(({ node, index }) => { if (form.items[index]) node.textContent = priceLabel(form.items[index]); });
  }

  function drawItems() {
    for (const key of [...controls.keys()]) if (key.startsWith("items.")) controls.delete(key);
    for (const key of [...errorNodes.keys()]) if (key.startsWith("items.")) errorNodes.delete(key);
    priceLabels.length = 0;
    const allowExport = form.cpeType === "01";
    itemsHolder.replaceChildren(...form.items.map((item, index) => {
      const key = (name) => `items.${index}.${name}`;
      const description = register(key("description"), h("input", { autocomplete: "off", maxlength: 500, value: item.description }));
      const code = h("input", { id: domId(key("code")), autocomplete: "off", maxlength: 30, value: item.code, class: "mono" });
      const unit = h("select", { id: domId(key("unitCode")) }, UNITS.map((u) => h("option", { value: u.code }, `${u.label} (${u.code})`)));
      unit.value = item.unitCode;
      const quantity = register(key("quantity"), h("input", { inputmode: "decimal", autocomplete: "off", value: item.quantity, class: "mono" }));
      const price = register(key("unitPrice"), h("input", { inputmode: "decimal", autocomplete: "off", value: item.unitPrice, class: "mono", placeholder: "0.00" }));
      const affectation = h("select", { id: domId(key("affectationType")) },
        AFFECTATION_GROUPS.filter((group) => allowExport || !group.options.some((o) => o.code === EXPORT))
          .map((group) => h("optgroup", { label: group.label }, group.options.map((o) => h("option", { value: o.code }, `${o.label} (${o.code})`)))));
      affectation.value = item.affectationType;
      const priceLabelNode = h("label", { for: domId(key("unitPrice")) }, priceLabel(item));
      priceLabels.push({ node: priceLabelNode, index });
      const note = h("p", { class: "field-help" }, isGratuitous(item.affectationType) ? "No se cobra: se informa a SUNAT como transferencia gratuita." : "");
      note.hidden = !note.textContent;

      description.addEventListener("input", () => { item.description = description.value; changed(); });
      code.addEventListener("input", () => { item.code = code.value; changed(); });
      unit.addEventListener("change", () => { item.unitCode = unit.value; changed(); });
      quantity.addEventListener("input", () => { item.quantity = quantity.value; changed(); });
      price.addEventListener("input", () => { item.unitPrice = price.value; changed(); });
      affectation.addEventListener("change", () => {
        const wasExport = isExportForm(form);
        item.affectationType = affectation.value;
        priceLabelNode.textContent = priceLabel(item);
        note.textContent = isGratuitous(item.affectationType) ? "No se cobra: se informa a SUNAT como transferencia gratuita." : "";
        note.hidden = !note.textContent;
        if (wasExport !== isExportForm(form)) { drawClient(); drawExport(); }
        changed();
      });
      const remove = form.items.length > 1
        ? h("button", { type: "button", class: "btn ghost danger small-btn", "aria-label": `Quitar ítem ${index + 1}`, on: { click: () => {
          form.items.splice(index, 1);
          drawItems(); drawClient(); drawExport();
          changed();
          controls.get(`items.${Math.max(0, index - 1)}.description`)?.focus();
        } } }, "Quitar")
        : null;

      return h("fieldset", { class: "item-row" },
        h("legend", {}, `Ítem ${index + 1}`),
        h("div", { class: "item-grid" },
          h("div", { class: "field item-description" }, h("label", { for: domId(key("description")) }, "Descripción"), description, errorNode(key("description"))),
          h("div", { class: "field" }, h("label", { for: domId(key("code")) }, "Código", h("span", { class: "muted" }, " (opcional)")), code),
          h("div", { class: "field" }, h("label", { for: domId(key("affectationType")) }, "Tipo de venta"), affectation),
          h("div", { class: "field" }, h("label", { for: domId(key("unitCode")) }, "Unidad"), unit),
          h("div", { class: "field" }, h("label", { for: domId(key("quantity")) }, "Cantidad"), quantity, errorNode(key("quantity"))),
          h("div", { class: "field" }, priceLabelNode, price, errorNode(key("unitPrice")))),
        note,
        remove ? h("div", { class: "item-actions" }, remove) : null);
    }));
    showErrors();
  }

  // Exportación: tipo de operación y país del servicio, solo si hay líneas 40 en una factura.
  const operationType = register("operationType", h("select", { name: "operationType" }, EXPORT_OPERATIONS.map((op) => h("option", { value: op.code }, `${op.label} (${op.code})`))));
  const serviceCountry = register("serviceUseCountry", h("input", { name: "serviceUseCountry", maxlength: 2, autocomplete: "off", class: "mono upper", placeholder: "US" }));
  const serviceCountryField = h("div", { class: "field", hidden: true },
    h("label", { for: "emision-serviceUseCountry" }, "País donde se usa el servicio"), serviceCountry,
    h("p", { class: "field-help" }, "Código de 2 letras, distinto de PE."), errorNode("serviceUseCountry"));
  const exportBox = h("div", { class: "subform", hidden: true },
    h("h3", {}, "Exportación"),
    h("p", { class: "muted small" }, "Sin IGV. Todas las líneas deben ser de exportación y el cliente, un no domiciliado."),
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", { for: "emision-operationType" }, "Tipo de exportación"), operationType, errorNode("operationType")),
      serviceCountryField));
  operationType.addEventListener("change", () => { form.operationType = operationType.value; serviceCountryField.hidden = !needsServiceCountry(form.operationType); changed(); });
  serviceCountry.addEventListener("input", () => { serviceCountry.value = serviceCountry.value.toUpperCase(); form.serviceUseCountry = serviceCountry.value; changed(); });
  function drawExport() {
    exportBox.hidden = !isExportForm(form);
    operationType.value = form.operationType;
    serviceCountryField.hidden = !needsServiceCountry(form.operationType);
  }

  const itemsCard = h("section", { class: "card", "aria-labelledby": "emision-detalle" },
    h("h2", { id: "emision-detalle" }, "Detalle"),
    h("label", { class: "check-inline" }, includesIgv, " Los precios gravados incluyen IGV"),
    itemsError,
    itemsHolder,
    h("div", { class: "form-actions inline" }, addItem),
    exportBox);

  // ---------- Pago ----------
  const paymentHolder = h("div");
  const installmentsError = errorNode("installments");
  installmentsError.setAttribute("role", "alert");
  const paymentError = errorNode("paymentMethod");
  function drawPayment() {
    for (const key of [...controls.keys()]) if (key.startsWith("installments.")) controls.delete(key);
    for (const key of [...errorNodes.keys()]) if (key.startsWith("installments.")) errorNodes.delete(key);
    if (form.cpeType !== "01") {
      paymentHolder.replaceChildren(h("p", { class: "muted" }, "La boleta se emite al contado."));
      return;
    }
    const radio = (value, label) => {
      const input = h("input", { type: "radio", name: "paymentMethod", value, checked: form.paymentMethod === value });
      input.addEventListener("change", () => {
        form.paymentMethod = value;
        if (value === "CREDITO" && form.installments.length === 0) {
          const total = preview?.data?.totals?.totalPagar;
          form.installments = total && Number(total) > 0 ? splitInstallments(total, 1, form.issueDate) : [{ amount: "", dueDate: "" }];
        }
        if (value === "CONTADO") form.installments = [];
        drawPayment(); changed();
      });
      return h("label", { class: "check-inline" }, input, ` ${label}`);
    };
    const parts = [h("div", { class: "radio-row", role: "radiogroup", "aria-label": "Forma de pago" }, radio("CONTADO", "Contado"), radio("CREDITO", "Crédito (en cuotas)")), paymentError];
    if (form.paymentMethod === "CREDITO") {
      const count = h("input", { id: "emision-cuotas-n", inputmode: "numeric", value: String(Math.max(1, form.installments.length)), class: "mono narrow" });
      const split = h("button", { type: "button", class: "btn ghost", on: { click: () => {
        const total = preview?.data?.totals?.totalPagar;
        if (!total || Number(total) <= 0) {
          installmentsError.textContent = "Completa el detalle para conocer el total y repartirlo.";
          installmentsError.hidden = false;
          return;
        }
        form.installments = splitInstallments(total, count.value, form.issueDate);
        drawPayment(); changed();
      } } }, "Repartir el total");
      const rows = form.installments.map((cuota, index) => {
        const key = (name) => `installments.${index}.${name}`;
        const amount = register(key("amount"), h("input", { inputmode: "decimal", autocomplete: "off", value: cuota.amount, class: "mono" }));
        const due = register(key("dueDate"), h("input", { type: "date", value: cuota.dueDate }));
        amount.addEventListener("input", () => { cuota.amount = amount.value; changed(); });
        due.addEventListener("change", () => { cuota.dueDate = due.value; changed(); });
        const remove = form.installments.length > 1
          ? h("button", { type: "button", class: "btn ghost danger small-btn", "aria-label": `Quitar cuota ${index + 1}`, on: { click: () => { form.installments.splice(index, 1); drawPayment(); changed(); } } }, "Quitar")
          : null;
        return h("div", { class: "installment-row" },
          h("span", { class: "installment-n" }, `Cuota ${index + 1}`),
          h("div", { class: "field" }, h("label", { for: domId(key("amount")) }, `Importe (${currencySymbol(form.currency)})`), amount, errorNode(key("amount"))),
          h("div", { class: "field" }, h("label", { for: domId(key("dueDate")) }, "Vence"), due, errorNode(key("dueDate"))),
          remove);
      });
      const add = form.installments.length < MAX_INSTALLMENTS
        ? h("button", { type: "button", class: "btn ghost", on: { click: () => { form.installments.push({ amount: "", dueDate: "" }); drawPayment(); changed(); } } }, "+ Agregar cuota")
        : null;
      parts.push(h("div", { class: "subform" },
        h("div", { class: "split-row" }, h("label", { for: "emision-cuotas-n" }, "Número de cuotas mensuales"), count, split),
        installmentsError, ...rows, add,
        h("p", { class: "field-help" }, "SUNAT exige el importe y el vencimiento de cada cuota, que deben sumar el total. El monto pendiente es el total: retenciones y detracciones aún no se descuentan.")));
    }
    paymentHolder.replaceChildren(...parts);
    showErrors();
  }
  const paymentCard = h("section", { class: "card", "aria-labelledby": "emision-pago" }, h("h2", { id: "emision-pago" }, "Forma de pago"), paymentHolder);

  // ---------- Vista previa y emisión ----------
  const previewBody = h("div", { "aria-live": "polite" });
  const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
  const canSend = options.canSendToSunat;
  const sendNow = h("input", { type: "checkbox", id: "emision-enviar", checked: canSend });
  const sendRow = canSend
    ? h("label", { class: "check-inline" }, sendNow, ` Enviar a SUNAT al emitir${options.sunatEnvironment === "beta" ? " (ambiente de pruebas beta)" : ""}`)
    : h("p", { class: "muted small" }, options.sunatSendEnabled
      ? "Tu rol no envía a SUNAT: el comprobante quedará firmado para que el titular, un administrador o un facturador lo envíe."
      : "El envío a SUNAT está desactivado en este servidor: el comprobante quedará firmado, sin enviar.");
  const emit = h("button", { type: "button", class: "btn primary", disabled: true, on: { click: onEmit } }, "Emitir");
  const previewCard = h("section", { class: "card preview-card", "aria-labelledby": "emision-vista" },
    h("h2", { id: "emision-vista" }, "Vista previa"),
    previewBody, summary, sendRow,
    h("div", { class: "form-actions inline" }, emit));

  function values() { return form; }

  function computeErrors() {
    const total = preview?.data && preview.key === bodyKey() ? preview.data.totals.totalPagar : undefined;
    errors = validateEmissionForm(values(), { knownSeries: seriesFor(form.cpeType), totalPagar: total });
    return errors;
  }

  function showErrors() {
    for (const [key, node] of errorNodes) {
      const visible = (showAll || touched.has(key) || key === "items" || key === "installments") ? errors[key] ?? "" : "";
      // Los errores de cuotas vs. total se muestran recién con el total calculado.
      node.textContent = visible;
      node.hidden = !visible;
      controls.get(key)?.setAttribute("aria-invalid", visible ? "true" : "false");
    }
  }

  const bodyKey = () => JSON.stringify(emissionBody(form));

  function changed() {
    const nowDirty = isEmissionFormDirty(form);
    if (nowDirty !== dirty) { dirty = nowDirty; onDirtyChange(dirty); }
    summary.hidden = true;
    computeErrors();
    showErrors();
    updateEmitButton();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(requestPreview, PREVIEW_DELAY_MS);
  }

  function updateEmitButton() {
    const current = preview && preview.key === bodyKey() && preview.data;
    const ok = Boolean(current) && Object.keys(errors).length === 0;
    emit.disabled = !ok;
    emit.textContent = current ? `Emitir ${current.nextFullNumber}` : "Emitir";
  }

  async function requestPreview() {
    const localErrors = computeErrors();
    if (!canPreview(localErrors)) {
      preview = null;
      previewBody.replaceChildren(h("p", { class: "muted" }, "Completa los datos marcados para ver los importes calculados."));
      updateEmitButton();
      return;
    }
    const key = bodyKey();
    if (preview?.key === key) return updateEmitButton();
    const seq = ++previewSeq;
    previewBody.setAttribute("aria-busy", "true");
    try {
      const data = await api(`${base}/cpe/preview`, { method: "POST", body: emissionBody(form) });
      if (!isCurrent() || seq !== previewSeq) return;
      preview = { key, data };
      drawPreview(data);
    } catch (failure) {
      if (!isCurrent() || seq !== previewSeq) return;
      preview = { key, error: failure };
      drawPreviewError(failure);
    } finally {
      if (seq === previewSeq) previewBody.removeAttribute("aria-busy");
    }
    computeErrors();
    showErrors();
    updateEmitButton();
  }

  function drawPreviewError(failure) {
    const { title, items } = splitServerMessage(failure.message);
    previewBody.replaceChildren(h("div", { class: "notice warn", role: "alert" },
      h("strong", {}, failure instanceof ApiClientError && failure.status >= 400 && failure.status < 500 ? "No se puede emitir así:" : "No se pudo calcular:"),
      items.length ? h("ul", {}, items.map((text) => h("li", {}, text))) : h("p", {}, title)));
  }

  function drawPreview(data) {
    const money = (amount) => formatMoney(amount, data.currency);
    const typeLabel = CPE_TYPES.find((type) => type.code === form.cpeType)?.label ?? form.cpeType;
    const name = form.client.name.trim() || (form.client.docType === "0" ? "CLIENTES VARIOS" : "");
    previewBody.replaceChildren(
      h("div", { class: "preview-head" },
        h("div", {}, h("span", { class: "muted small" }, typeLabel), h("p", { class: "preview-number mono" }, data.nextFullNumber)),
        h("div", {}, h("span", { class: "muted small" }, "Cliente"), h("p", {}, name, form.client.docNumber ? h("span", { class: "muted" }, ` · ${docTypeLabel(form.client.docType, isExportForm(form))} ${form.client.docNumber}`) : ""))),
      h("p", { class: "muted small" }, "El número es el que toca ahora; si alguien emite antes con esta serie, recibirás el siguiente."),
      h("div", { class: "table-scroll", role: "region", "aria-label": "Líneas calculadas", tabindex: "0" },
        h("table", { class: "data-table" },
          h("thead", {}, h("tr", {},
            h("th", { scope: "col" }, "Descripción"), h("th", { scope: "col", class: "num" }, "Cant. × valor"),
            h("th", { scope: "col", class: "num" }, "IGV"), h("th", { scope: "col", class: "num" }, "Total"))),
          h("tbody", {}, data.items.map((item) => h("tr", {},
            h("td", {}, item.description, h("span", { class: "cell-sub" }, AFFECTATION_LABELS[item.affectationType] ?? item.affectationType)),
            h("td", { class: "num mono" }, `${trimQuantity(item.quantity)} × ${item.unitValue}`),
            h("td", { class: "num mono" }, item.isGratuitous ? "—" : item.igvAmount),
            h("td", { class: "num mono" }, item.isGratuitous ? h("span", { class: "muted" }, `${item.valueReferenceGratuitous ?? item.totalAmount} (gratuito)`) : item.totalAmount)))))),
      h("dl", { class: "totals" },
        ...totalRows(data.totals).flatMap((row) => [h("dt", {}, row.label), h("dd", { class: "mono" }, money(row.amount))]),
        h("dt", { class: "grand" }, "Total a pagar"), h("dd", { class: "grand mono" }, money(data.totals.totalPagar))),
      h("p", { class: "small" }, data.totals.totalEnLetras),
      data.creditTerms ? h("div", { class: "subform" },
        h("h3", {}, "Crédito"),
        h("p", { class: "small" }, `Monto neto pendiente de pago: ${money(data.creditTerms.pendingAmount)}`),
        h("ul", { class: "plain small" }, data.creditTerms.installments.map((cuota) => h("li", {}, `Cuota ${cuota.number}: ${money(cuota.amount)} · vence ${formatIsoDate(cuota.dueDate)}`)))) : "");
  }

  function showSummary(message, list = []) {
    const items = list.length ? list : Object.entries(errors).map(([key, text]) => ({ key, text }));
    summary.replaceChildren(h("strong", {}, message),
      items.length ? h("ul", {}, items.map((entry) => typeof entry === "string"
        ? h("li", {}, entry)
        : h("li", {}, h("a", { href: `#${domId(entry.key)}`, on: { click: (event) => { event.preventDefault(); controls.get(entry.key)?.focus(); } } }, `${fieldLabel(entry.key)}: ${entry.text}`)))) : null);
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
    const typeLabel = CPE_TYPES.find((type) => type.code === form.cpeType)?.label ?? "";
    const willSend = canSend && sendNow.checked;
    const question = `¿Emitir ${typeLabel} ${current.nextFullNumber} por ${formatMoney(current.totals.totalPagar, current.currency)}?\n\n`
      + (willSend ? "Se firmará y se enviará a SUNAT. " : "Se firmará y quedará sin enviar a SUNAT. ")
      + "Un comprobante emitido no se borra: se corrige con nota de crédito o se comunica su baja.";
    if (!window.confirm(question)) return;

    emit.disabled = true;
    emit.textContent = "Emitiendo…";
    try {
      const body = { ...emissionBody(form), options: willSend ? { queue: true } : { sendToSunat: false } };
      const result = await api(`${base}/cpe`, { method: "POST", body });
      if (!isCurrent()) return;
      dirty = false;
      onDirtyChange(false);
      drawResult(result, { typeLabel, willSend });
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure.code === "NETWORK_ERROR") {
        showSummary("Se perdió la conexión al emitir.", ["Puede que el comprobante sí se haya emitido: revisa la lista de comprobantes antes de volver a intentarlo."]);
      } else {
        const { title, items } = splitServerMessage(failure.message);
        showSummary(items.length ? "No se emitió el comprobante:" : `No se emitió el comprobante: ${title}`, items);
      }
      // El número pudo cambiar (otra persona emitió): se recalcula la vista previa.
      preview = null;
      requestPreview();
    } finally {
      if (isCurrent()) updateEmitButton();
    }
  }

  function drawResult(result, { typeLabel, willSend }) {
    const status = result.status;
    const files = h("div", { class: "form-actions inline" },
      ...[["pdf", "PDF A4"], ["ticket", "Ticket 80 mm"], ["xml", "XML firmado"]].map(([kind, label]) =>
        h("button", { type: "button", class: kind === "pdf" ? "btn primary" : "btn ghost", on: { click: async (event) => {
          const button = event.currentTarget;
          button.disabled = true;
          try {
            const blob = await apiBlob(`${base}/cpe/${encodeURIComponent(result.cpeId)}/files/${kind}${kind === "xml" ? "" : "?inline=true"}`);
            openFile(blob, downloadName(result.fullNumber, kind), kind !== "xml");
          } catch (failure) {
            fileError.textContent = failure.message;
            fileError.hidden = false;
          } finally {
            button.disabled = false;
          }
        } } }, label)));
    const fileError = h("p", { class: "field-error", role: "alert", hidden: true });
    const sunat = result.sunatResponse;
    const lines = [];
    if (result.job) lines.push("El envío a SUNAT quedó en cola: el estado se actualizará solo en unos segundos.");
    else if (!willSend) lines.push(options.sunatSendEnabled ? "Quedó firmado, sin enviar a SUNAT." : "Quedó firmado. El envío a SUNAT está desactivado en este servidor.");
    if (form.cpeType === "03") lines.push("Las boletas también se informan en el resumen diario.");
    if (sunat?.cdrDescription) lines.push(`SUNAT: ${sunat.cdrDescription}`);
    for (const note of sunat?.notes ?? []) lines.push(`Observación: ${note}`);

    const again = h("button", { type: "button", class: "btn ghost", on: { click: () => restart() } }, "Emitir otro comprobante");
    const card = h("section", { class: "card result-card", "aria-labelledby": "emision-resultado", tabindex: "-1" },
      h("h2", { id: "emision-resultado" }, `${typeLabel} ${result.fullNumber} emitida`),
      h("p", {}, h("span", { class: `pill ${statusTone(result.job ? "ENVIADO_SUNAT" : status)}` }, result.job ? "En cola para SUNAT" : STATUS_LABELS[status] ?? status)),
      h("dl", { class: "detail-list" },
        h("div", {}, h("dt", {}, "Total"), h("dd", { class: "mono" }, formatMoney(result.totals.totalPagar, form.currency))),
        h("div", {}, h("dt", {}, "Cliente"), h("dd", {}, form.client.name.trim() || "CLIENTES VARIOS")),
        h("div", {}, h("dt", {}, "Código hash"), h("dd", { class: "mono break" }, result.hashCpe ?? "—"))),
      lines.length ? h("ul", { class: "plain small" }, lines.map((line) => h("li", {}, line))) : null,
      files, fileError,
      h("div", { class: "form-actions inline" }, again));
    holder.replaceChildren(card);
    card.focus();
  }

  function restart() {
    const keep = { cpeType: form.cpeType, series: form.series, currency: form.currency, exchangeRate: form.exchangeRate, priceIncludesIgv: form.priceIncludesIgv };
    form = { ...emptyEmissionForm(todayLima(), keep.cpeType), ...keep };
    preview = null; showAll = false; touched.clear();
    for (const [control, value] of [[docNumber, ""], [clientName, ""], [address, ""], [email, ""], [countryCode, ""], [serviceCountry, ""]]) control.value = value;
    issueDate.value = form.issueDate;
    mount();
    controls.get("client.docNumber")?.focus();
  }

  function mount() {
    currency.value = form.currency;
    exchangeRate.value = form.exchangeRate;
    rateField.hidden = form.currency !== "USD";
    includesIgv.checked = form.priceIncludesIgv;
    drawTypes(); drawSeries(); drawClient(); drawItems(); drawExport(); drawPayment();
    holder.replaceChildren(
      ...(seriesFor("01").length || seriesFor("03").length ? [] : [h("div", { class: "notice warn", role: "alert" },
        "Esta empresa no tiene series activas de factura ni de boleta. Pide al titular o a un administrador que las agregue en Configuración › Series.")]),
      h("div", { class: "emission-layout" },
        h("div", { class: "emission-main" }, docCard, clientCard, itemsCard, paymentCard),
        h("div", { class: "emission-side" }, previewCard)));
    computeErrors();
    showErrors();
    requestPreview();
  }
  mount();
}

function domId(key) {
  return `emision-${key.replace(/\./g, "-")}`;
}

/** "2.0000" → "2"; "1.5000" → "1.5". */
function trimQuantity(value) {
  return String(value).includes(".") ? String(value).replace(/\.?0+$/, "") : String(value);
}

function formatIsoDate(iso) {
  const [year, month, day] = iso.split("-");
  return `${day}/${month}/${year}`;
}

/** PDF en otra pestaña (o descarga si se bloquea); el XML siempre se descarga. */
function openFile(blob, fileName, inline) {
  const url = URL.createObjectURL(blob);
  const opened = inline ? window.open(url, "_blank") : null;
  if (opened) opened.opener = null;
  else {
    const link = h("a", { href: url, download: fileName });
    document.body.append(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
