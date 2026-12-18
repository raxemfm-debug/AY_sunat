import { api, apiBlob, ApiClientError } from "./api.js";
import { h } from "./dom.js";
import {
  ACCOUNT_TYPES, brandingBody, DEFAULT_COLORS, emptyAccount, formFromBranding, LABELS, logoFileError,
  MAX_BANK_ACCOUNTS, sameForm, validateBrandingForm,
} from "./printing-form.js";

const HELP = {
  primaryColor: "Títulos, recuadros y tabla del PDF. Vacío: azul de AYSunat.",
  accentColor: "Detalles secundarios. Vacío: el valor por defecto.",
  commercialAddress: "Local o tienda, si es distinta del domicilio fiscal. El domicilio fiscal se imprime siempre.",
  website: "Ejemplo: www.empresa.pe",
  socialMedia: "Ejemplo: @empresa en Facebook e Instagram",
  commercialFooter: "Aparece al final, antes del texto de representación impresa. Hasta 300 caracteres.",
};

/** Lee el archivo como data URI (lo que espera PUT /branding/logo). */
function readAsDataUri(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("No se pudo leer el archivo."));
    reader.readAsDataURL(file);
  });
}

/** Abre un PDF en otra pestaña; si el navegador lo bloquea, lo descarga. */
function openPdf(blob, fileName) {
  const url = URL.createObjectURL(blob);
  // Sin "noopener" en las opciones: con él window.open devuelve null y no se sabría si se abrió.
  const opened = window.open(url, "_blank");
  if (opened) opened.opener = null;
  else {
    const link = h("a", { href: url, download: fileName });
    document.body.append(link);
    link.click();
    link.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Configuración › Impresión: logo, colores, datos comerciales y cuentas bancarias del PDF A4 y el ticket.
 * Quien no tiene company:update ve los datos en solo lectura y puede abrir la vista previa.
 *
 * @param {{ companyId: string, canEdit: boolean, roleLabel: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export async function renderPrintingSettings(holder, { companyId, canEdit, roleLabel, onDirtyChange, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(companyId)}/branding`;
  let view;
  try {
    view = await api(base);
  } catch (error) {
    if (!isCurrent()) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (!isCurrent()) return;

  let original = formFromBranding(view);
  let accounts = original.bankAccounts.map((account) => ({ ...account }));
  const controls = {};
  const errorNodes = {};
  let dirty = false;
  let busy = false;
  let logoUrl = null;

  const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
  const status = h("span", { class: "form-status", role: "status" });

  function values() {
    const current = { bankAccounts: accounts };
    for (const [name, control] of Object.entries(controls)) current[name] = control.value;
    return current;
  }

  function refresh() {
    const nowDirty = !sameForm(original, values());
    save.disabled = busy || !nowDirty;
    discard.disabled = busy || !nowDirty;
    status.textContent = nowDirty ? "Cambios sin guardar" : "";
    if (nowDirty !== dirty) {
      dirty = nowDirty;
      onDirtyChange(dirty);
    }
  }

  function showErrors(errors) {
    for (const [name, node] of Object.entries(errorNodes)) {
      node.textContent = errors[name] ?? "";
      node.hidden = !errors[name];
      document.getElementById(`impresion-${name.replaceAll(".", "-")}`)?.setAttribute("aria-invalid", errors[name] ? "true" : "false");
    }
  }

  function showSummary(message, errors = {}) {
    const items = Object.entries(errors).map(([name, text]) => {
      const id = `impresion-${name.replaceAll(".", "-")}`;
      const [, index, part] = name.match(/^bankAccounts\.(\d+)\.(\w+)$/) ?? [];
      const label = index !== undefined ? `Cuenta ${Number(index) + 1} (${part === "cci" ? "CCI" : part === "bank" ? "banco" : "número"})` : LABELS[name] ?? "Cuentas";
      return h("li", {}, h("a", { href: `#${id}`, on: { click: (event) => { event.preventDefault(); document.getElementById(id)?.focus(); } } }, `${label}: ${text}`));
    });
    summary.replaceChildren(h("strong", {}, message), ...(items.length ? [h("ul", {}, items)] : []));
    summary.hidden = false;
    summary.focus();
  }

  function errorNode(name) {
    const node = h("p", { class: "field-error", id: `impresion-${name.replaceAll(".", "-")}-error`, hidden: true });
    errorNodes[name] = node;
    return node;
  }

  function textField(name, { type = "text", maxlength, multiline = false, placeholder, autocomplete } = {}) {
    const id = `impresion-${name}`;
    const help = HELP[name] ? h("p", { class: "field-help", id: `${id}-ayuda` }, HELP[name]) : null;
    const describedby = [help ? `${id}-ayuda` : null, `${id}-error`].filter(Boolean).join(" ");
    const attrs = { id, name, maxlength, placeholder, autocomplete, readonly: !canEdit, "aria-describedby": describedby, on: { input: refresh } };
    const input = multiline ? h("textarea", { ...attrs, rows: 3 }) : h("input", { ...attrs, type });
    input.value = original[name] ?? "";
    controls[name] = input;
    return h("div", { class: `field field-${name}` }, h("label", { for: id }, LABELS[name]), input, help, errorNode(name));
  }

  function colorField(name) {
    const id = `impresion-${name}`;
    const text = h("input", { id, name, maxlength: 7, placeholder: DEFAULT_COLORS[name], readonly: !canEdit, class: "color-text", "aria-describedby": `${id}-ayuda ${id}-error` });
    const picker = h("input", { type: "color", class: "color-picker", "aria-label": `${LABELS[name]}: selector`, disabled: !canEdit });
    const sync = () => { picker.value = /^#[0-9A-Fa-f]{6}$/.test(text.value.trim()) ? text.value.trim() : DEFAULT_COLORS[name]; };
    text.value = original[name] ?? "";
    sync();
    text.addEventListener("input", () => { sync(); refresh(); });
    picker.addEventListener("input", () => { text.value = picker.value.toUpperCase(); refresh(); });
    controls[name] = text;
    return h("div", { class: `field field-${name}` },
      h("label", { for: id }, LABELS[name]),
      h("div", { class: "color-row" }, picker, text),
      h("p", { class: "field-help", id: `${id}-ayuda` }, HELP[name]), errorNode(name));
  }

  // ----- Cuentas bancarias -----
  const accountsList = h("div", { class: "account-list" });
  const addAccount = h("button", { type: "button", class: "btn ghost", on: { click: () => { accounts.push(emptyAccount()); drawAccounts(); refresh(); accountsList.querySelector(".account-row:last-child input")?.focus(); } } }, "Agregar cuenta");
  const accountsError = errorNode("bankAccounts");

  function drawAccounts() {
    accountsList.replaceChildren(...(accounts.length
      ? accounts.map((account, index) => accountRow(account, index))
      : [h("p", { class: "muted" }, canEdit ? "Sin cuentas. Agrega las que quieras mostrar en el PDF y el ticket." : "Sin cuentas bancarias.")]));
    addAccount.hidden = !canEdit || accounts.length >= MAX_BANK_ACCOUNTS;
  }

  function accountRow(account, index) {
    const cell = (part, label, control) => {
      const id = `impresion-bankAccounts-${index}-${part}`;
      control.id = id;
      control.setAttribute("aria-describedby", `${id}-error`);
      return h("div", { class: `field account-${part}` }, h("label", { for: id }, label), control, errorNode(`bankAccounts.${index}.${part}`));
    };
    const input = (part, attrs = {}) => {
      const node = h("input", { ...attrs, readonly: !canEdit, on: { input: (event) => { account[part] = event.target.value; refresh(); } } });
      node.value = account[part] ?? "";
      return node;
    };
    const select = (part, options) => h("select", { disabled: !canEdit, on: { change: (event) => { account[part] = event.target.value; refresh(); } } },
      options.map(([value, label]) => h("option", { value, selected: value === (account[part] ?? "") }, label)));
    return h("fieldset", { class: "account-row" },
      h("legend", {}, `Cuenta ${index + 1}`),
      cell("bank", "Banco", input("bank", { maxlength: 60, placeholder: "BCP" })),
      cell("currency", "Moneda", select("currency", [["PEN", "Soles (PEN)"], ["USD", "Dólares (USD)"]])),
      cell("accountType", "Tipo", select("accountType", [["", "—"], ...ACCOUNT_TYPES.map((type) => [type, type])])),
      cell("accountNumber", "Número de cuenta", input("accountNumber", { maxlength: 34, inputmode: "numeric" })),
      cell("cci", "CCI (opcional)", input("cci", { maxlength: 26, inputmode: "numeric", placeholder: "20 dígitos" })),
      canEdit
        ? h("button", { type: "button", class: "btn ghost danger account-remove", "aria-label": `Quitar cuenta ${index + 1}`, on: { click: () => { accounts.splice(index, 1); drawAccounts(); refresh(); } } }, "Quitar")
        : null);
  }

  // ----- Logo -----
  const logoBox = h("div", { class: "logo-box" });
  const logoNote = h("p", { class: "field-help", id: "impresion-logo-ayuda" }, "PNG o JPG de hasta 300 KB, entre 32 y 2000 píxeles por lado. Se guarda al elegirlo.");
  const logoError = h("p", { class: "field-error", role: "alert", hidden: true });
  const fileInput = h("input", { type: "file", id: "impresion-logo", accept: "image/png,image/jpeg", class: "visually-hidden", "aria-describedby": "impresion-logo-ayuda", on: { change: () => uploadLogo(fileInput.files?.[0]) } });
  const chooseLogo = h("label", { for: "impresion-logo", class: "btn ghost" }, "Elegir imagen…");
  const removeLogo = h("button", { type: "button", class: "btn ghost danger", on: { click: deleteLogo } }, "Quitar logo");

  async function drawLogo() {
    if (logoUrl) URL.revokeObjectURL(logoUrl);
    logoUrl = null;
    if (view.logo) {
      try {
        logoUrl = URL.createObjectURL(await apiBlob(`${base}/logo`));
      } catch {
        logoUrl = null;
      }
    }
    if (!isCurrent()) return;
    logoBox.replaceChildren(
      logoUrl
        ? h("img", { src: logoUrl, alt: "Logo actual de la empresa", class: "logo-preview" })
        : h("div", { class: "logo-empty" }, "Sin logo"),
      view.logo ? h("p", { class: "muted" }, `${view.logo.width} × ${view.logo.height} px · ${Math.ceil(view.logo.sizeBytes / 1024)} KB`) : null);
    removeLogo.hidden = !canEdit || !view.logo;
    chooseLogo.textContent = view.logo ? "Cambiar imagen…" : "Elegir imagen…";
  }

  async function uploadLogo(file) {
    fileInput.value = "";
    const problem = logoFileError(file);
    logoError.hidden = !problem;
    logoError.textContent = problem ?? "";
    if (problem) return;
    chooseLogo.classList.add("busy");
    logoNote.textContent = "Subiendo logo…";
    try {
      view = await api(`${base}/logo`, { method: "PUT", body: { image: await readAsDataUri(file) } });
      await drawLogo();
      logoNote.textContent = "Logo guardado. Se usará en los próximos PDF y tickets, y al volver a descargar los anteriores.";
    } catch (error) {
      logoError.textContent = error instanceof ApiClientError ? error.message : "No se pudo subir el logo.";
      logoError.hidden = false;
      logoNote.textContent = "PNG o JPG de hasta 300 KB, entre 32 y 2000 píxeles por lado.";
    } finally {
      chooseLogo.classList.remove("busy");
    }
  }

  async function deleteLogo() {
    if (!window.confirm("¿Quitar el logo? Los PDF y tickets se imprimirán sin logo.")) return;
    try {
      view = await api(`${base}/logo`, { method: "DELETE" });
      await drawLogo();
      logoNote.textContent = "Logo quitado.";
    } catch (error) {
      logoError.textContent = error.message;
      logoError.hidden = false;
    }
  }

  // ----- Vista previa -----
  async function preview(format) {
    const current = values();
    const errors = validateBrandingForm(current);
    showErrors(errors);
    if (Object.keys(errors).length) return showSummary("Corrige estos datos para ver la vista previa:", errors);
    summary.hidden = true;
    const button = format === "a4" ? previewA4 : previewTicket;
    button.disabled = true;
    try {
      // Con cambios sin guardar se muestran los del formulario; la vista previa no guarda nada.
      const body = canEdit && dirty ? { branding: brandingBody(current) } : undefined;
      const pdf = await apiBlob(`${base}/preview?format=${format}`, { method: "POST", body });
      openPdf(pdf, format === "a4" ? "muestra-a4.pdf" : "muestra-ticket.pdf");
    } catch (error) {
      showSummary(error.message, error.details?.fields ? Object.fromEntries(error.details.fields.map((f) => [f.field, f.message])) : {});
    } finally {
      button.disabled = false;
    }
  }
  const previewA4 = h("button", { type: "button", class: "btn ghost", on: { click: () => preview("a4") } }, "Vista previa A4");
  const previewTicket = h("button", { type: "button", class: "btn ghost", on: { click: () => preview("ticket") } }, "Vista previa ticket");

  // ----- Guardar -----
  const save = h("button", { type: "submit", class: "btn primary", disabled: true }, "Guardar cambios");
  const discard = h("button", { type: "button", class: "btn ghost", disabled: true, on: { click: resetForm } }, "Descartar cambios");

  function resetForm() {
    for (const [name, control] of Object.entries(controls)) {
      control.value = original[name] ?? "";
      control.dispatchEvent(new Event("input"));
    }
    accounts = original.bankAccounts.map((account) => ({ ...account }));
    drawAccounts();
    showErrors({});
    summary.hidden = true;
    refresh();
  }

  async function submit(event) {
    event.preventDefault();
    if (!canEdit || busy) return;
    const current = values();
    const errors = validateBrandingForm(current);
    showErrors(errors);
    if (Object.keys(errors).length) return showSummary("Revisa los datos marcados:", errors);
    summary.hidden = true;
    busy = true;
    save.textContent = "Guardando…";
    refresh();
    try {
      view = await api(base, { method: "PUT", body: brandingBody(current) });
      original = formFromBranding(view);
      accounts = original.bankAccounts.map((account) => ({ ...account }));
      drawAccounts();
      status.textContent = "";
      notice.hidden = false;
    } catch (error) {
      const fields = error.details?.fields ? Object.fromEntries(error.details.fields.map((f) => [f.field, f.message.replace(/^[^:]+:\s*/, "")])) : {};
      showErrors(fields);
      showSummary(error instanceof ApiClientError ? error.message : "No se pudo guardar. Intenta otra vez.", fields);
    } finally {
      busy = false;
      save.textContent = "Guardar cambios";
      refresh();
    }
  }

  const notice = h("div", { class: "notice info", role: "status", hidden: true }, "Datos de impresión guardados. Se usarán en los próximos PDF y tickets, y al volver a descargar los anteriores.");

  const form = h("form", { class: "printing-form", novalidate: true, on: { submit, input: () => { notice.hidden = true; } } },
    summary,
    notice,
    h("fieldset", { class: "card" },
      h("legend", {}, "Logo"),
      h("div", { class: "logo-row" }, logoBox,
        h("div", {}, canEdit ? h("div", { class: "logo-actions" }, fileInput, chooseLogo, removeLogo) : null, logoNote, logoError))),
    h("fieldset", { class: "card" },
      h("legend", {}, "Colores"),
      h("div", { class: "field-grid" }, colorField("primaryColor"), colorField("accentColor"))),
    h("fieldset", { class: "card" },
      h("legend", {}, "Datos comerciales"),
      h("p", { class: "muted" }, "La razón social, el RUC y el domicilio fiscal salen de Configuración › Empresa y se imprimen siempre."),
      h("div", { class: "field-grid" },
        h("div", { class: "span-2" }, textField("slogan", { maxlength: 120 })),
        h("div", { class: "span-2" }, textField("commercialAddress", { maxlength: 250, autocomplete: "street-address" })),
        textField("phone", { type: "tel", maxlength: 30, autocomplete: "tel", placeholder: "(01) 456-7890" }),
        textField("whatsapp", { type: "tel", maxlength: 30, placeholder: "+51 987 654 321" }),
        textField("email", { type: "email", maxlength: 120, autocomplete: "email" }),
        textField("website", { maxlength: 150, autocomplete: "url" }),
        h("div", { class: "span-2" }, textField("socialMedia", { maxlength: 150 })),
        h("div", { class: "span-2" }, textField("commercialFooter", { maxlength: 300, multiline: true })))),
    h("fieldset", { class: "card" },
      h("legend", {}, "Cuentas bancarias"),
      h("p", { class: "muted" }, `Hasta ${MAX_BANK_ACCOUNTS}. Se muestran en el PDF y el ticket para que tus clientes te paguen.`),
      accountsList, accountsError, addAccount),
    h("div", { class: "form-actions" },
      canEdit ? [save, discard] : null,
      previewA4, previewTicket,
      status));

  drawAccounts();
  holder.removeAttribute("aria-busy");
  holder.className = "settings-page";
  holder.replaceChildren(...[
    canEdit ? null : h("div", { class: "notice info", role: "status" }, `Tu rol (${roleLabel}) puede ver estos datos y la vista previa. Solo el titular o un administrador pueden cambiarlos.`),
    form,
  ].filter(Boolean));
  await drawLogo();
  refresh();
}
