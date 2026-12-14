import { ApiClientError } from "./api.js";
import { changedFields, createBody, formFromCompany, TAX_REGIMES, validateCompanyForm } from "./company-form.js";
import { h } from "./dom.js";

/** Mensajes de la API que corresponden a un campo concreto (p. ej. "ruc debe tener 11 dígitos"). */
const API_FIELD_HINTS = [
  [/ruc/i, "ruc"], [/ubigeo/i, "ubigeo"], [/establishment/i, "establishmentCode"],
  [/legalName|raz[oó]n social/i, "legalName"], [/taxRegime|r[eé]gimen/i, "taxRegime"],
];

const LABELS = {
  ruc: "RUC",
  legalName: "Razón social",
  tradeName: "Nombre comercial",
  taxRegime: "Régimen tributario",
  addressLine: "Dirección",
  ubigeo: "Ubigeo",
  department: "Departamento",
  province: "Provincia",
  district: "Distrito",
  establishmentCode: "Código de establecimiento",
};

const HELP = {
  ruc: "No se puede cambiar después de registrar la empresa.",
  legalName: "Tal como figura en la Ficha RUC. Aparece en el XML, el PDF y el ticket.",
  tradeName: "Opcional. Se muestra en el PDF y el ticket junto a la razón social.",
  taxRegime: "Define los pagos a cuenta de la preliquidación 621.",
  ubigeo: "Código INEI de 6 dígitos del distrito del domicilio fiscal.",
  establishmentCode: "0000 es el domicilio fiscal. Si emites desde un local anexo, usa su código de la Ficha RUC.",
};

/**
 * Formulario de empresa para registrar (mode "create") o editar (mode "update").
 * Si canEdit es false se muestra en solo lectura.
 *
 * @param {{
 *   mode: "create" | "update",
 *   company?: any,
 *   canEdit: boolean,
 *   onSubmit: (payload: object) => Promise<void>,
 *   onCancel?: () => void,
 *   onDirtyChange?: (dirty: boolean) => void,
 * }} options
 */
export function createCompanyForm({ mode, company, canEdit, onSubmit, onCancel, onDirtyChange }) {
  const original = formFromCompany(company);
  const controls = {};
  const errorNodes = {};
  let dirty = false;
  let busy = false;

  const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
  const regimeNote = h("p", { class: "field-note warn", hidden: true },
    "Cambia el régimen solo cuando SUNAT ya haya registrado el cambio. Afecta los cálculos de la preliquidación 621 desde ahora; lo ya emitido no se recalcula.");
  const inactiveNote = h("p", { class: "field-note warn", hidden: true },
    "Una empresa inactiva sigue visible para sus miembros, pero no debe emitir comprobantes.");

  function values() {
    const current = { ...original };
    for (const [field, control] of Object.entries(controls)) {
      current[field] = control.type === "checkbox" ? control.checked : control.value;
    }
    return current;
  }

  function showErrors(errors) {
    for (const [field, node] of Object.entries(errorNodes)) {
      const message = errors[field];
      node.textContent = message ?? "";
      node.hidden = !message;
      controls[field]?.setAttribute("aria-invalid", message ? "true" : "false");
    }
  }

  function refresh() {
    const current = values();
    const changes = mode === "update" ? changedFields(original, current) : null;
    const nowDirty = mode === "update" ? Object.keys(changes).length > 0 : Object.entries(current).some(([key, value]) => typeof value === "string" && value.trim() && value !== original[key]);
    regimeNote.hidden = !(mode === "update" && "taxRegime" in changes);
    inactiveNote.hidden = !(mode === "update" && changes.isActive === false);
    if (mode === "update") {
      save.disabled = busy || !nowDirty;
      discard.disabled = busy || !nowDirty;
      status.textContent = nowDirty ? `${Object.keys(changes).length} cambio(s) sin guardar` : "";
    }
    if (nowDirty !== dirty) {
      dirty = nowDirty;
      onDirtyChange?.(dirty);
    }
  }

  function field(name, { type = "text", inputmode, maxlength, autocomplete, readonly = false, placeholder } = {}) {
    const id = `empresa-${name}`;
    const help = HELP[name] ? h("p", { class: "field-help", id: `${id}-ayuda` }, HELP[name]) : null;
    const error = h("p", { class: "field-error", id: `${id}-error`, hidden: true });
    errorNodes[name] = error;
    const input = h("input", {
      id, name, type, inputmode, maxlength, autocomplete, placeholder,
      value: original[name] ?? "",
      readonly: readonly || !canEdit,
      "aria-describedby": [help ? `${id}-ayuda` : null, `${id}-error`].filter(Boolean).join(" "),
      on: { input: refresh },
    });
    if (!readonly) controls[name] = input;
    return h("div", { class: `field field-${name}` }, h("label", { for: id }, LABELS[name]), input, help, error);
  }

  function regimeField() {
    const id = "empresa-taxRegime";
    const error = h("p", { class: "field-error", id: `${id}-error`, hidden: true });
    errorNodes.taxRegime = error;
    const select = h("select", {
      id, name: "taxRegime", disabled: !canEdit,
      "aria-describedby": `${id}-ayuda ${id}-error`,
      on: { change: refresh },
    },
      h("option", { value: "", disabled: true, selected: !original.taxRegime }, "Elige el régimen…"),
      TAX_REGIMES.map((regime) => h("option", { value: regime.code, selected: regime.code === original.taxRegime }, `${regime.label} (${regime.code})`)));
    controls.taxRegime = select;
    return h("div", { class: "field field-taxRegime" },
      h("label", { for: id }, LABELS.taxRegime), select,
      h("p", { class: "field-help", id: `${id}-ayuda` }, HELP.taxRegime), error, regimeNote);
  }

  function checkbox(name, label, help) {
    const id = `empresa-${name}`;
    const input = h("input", { id, name, type: "checkbox", checked: original[name], disabled: !canEdit, "aria-describedby": `${id}-ayuda`, on: { change: refresh } });
    controls[name] = input;
    return h("div", { class: "check-field" },
      input, h("div", {}, h("label", { for: id }, label), h("p", { class: "field-help", id: `${id}-ayuda` }, help)));
  }

  const status = h("span", { class: "form-status", role: "status" });
  const save = h("button", { type: "submit", class: "btn primary", disabled: mode === "update" }, mode === "create" ? "Registrar empresa" : "Guardar cambios");
  const discard = mode === "update"
    ? h("button", { type: "button", class: "btn ghost", disabled: true, on: { click: () => resetTo(original) } }, "Descartar cambios")
    : h("button", { type: "button", class: "btn ghost", on: { click: () => onCancel?.() } }, "Cancelar");

  function resetTo(source) {
    for (const [name, control] of Object.entries(controls)) {
      if (control.type === "checkbox") control.checked = Boolean(source[name]);
      else control.value = source[name] ?? "";
    }
    showErrors({});
    summary.hidden = true;
    refresh();
  }

  function setBusy(next) {
    busy = next;
    save.textContent = next ? "Guardando…" : mode === "create" ? "Registrar empresa" : "Guardar cambios";
    if (mode === "create") save.disabled = next;
    refresh();
  }

  function showSummary(message, errors = {}) {
    const fields = Object.keys(errors);
    const list = fields.length
      ? [h("ul", {}, fields.map((name) => h("li", {}, h("a", { href: `#empresa-${name}`, on: { click: (event) => { event.preventDefault(); controls[name]?.focus(); } } }, `${LABELS[name] ?? name}: ${errors[name]}`))))]
      : [];
    summary.replaceChildren(h("strong", {}, message), ...list);
    summary.hidden = false;
    summary.focus();
  }

  async function submit(event) {
    event.preventDefault();
    if (!canEdit || busy) return;
    const current = values();
    const errors = validateCompanyForm(current, mode);
    showErrors(errors);
    if (Object.keys(errors).length) return showSummary("Revisa los datos marcados:", errors);
    summary.hidden = true;

    const payload = mode === "create" ? createBody(current) : changedFields(original, current);
    if (mode === "update" && !Object.keys(payload).length) return;
    setBusy(true);
    try {
      await onSubmit(payload);
      if (mode === "update") {
        Object.assign(original, current);
        refresh();
      }
    } catch (failure) {
      const message = failure instanceof ApiClientError ? failure.message : "No se pudo guardar. Intenta otra vez.";
      const hinted = API_FIELD_HINTS.find(([pattern]) => pattern.test(message));
      if (hinted && failure.status === 400) {
        showErrors({ [hinted[1]]: message });
        showSummary("La API rechazó un dato:", { [hinted[1]]: message });
      } else {
        showSummary(failure.status === 409 && mode === "create" ? "Esa empresa ya está registrada en AYSunat. Pide a su titular que te agregue como miembro." : message);
      }
    } finally {
      setBusy(false);
    }
  }

  const rucField = field("ruc", { inputmode: "numeric", maxlength: 11, autocomplete: "off", readonly: mode === "update", placeholder: "20123456789" });
  if (mode === "create") controls.ruc = rucField.querySelector("input");

  const form = h("form", { class: "company-form", novalidate: true, on: { submit } },
    summary,
    h("fieldset", { class: "card" },
      h("legend", {}, "Identificación"),
      h("div", { class: "field-grid" },
        rucField,
        field("legalName", { maxlength: 300, autocomplete: "organization" }),
        field("tradeName", { maxlength: 300 }),
        regimeField())),
    h("fieldset", { class: "card" },
      h("legend", {}, "Domicilio fiscal"),
      h("div", { class: "field-grid" },
        h("div", { class: "span-2" }, field("addressLine", { maxlength: 300, autocomplete: "street-address" })),
        field("ubigeo", { inputmode: "numeric", maxlength: 6, placeholder: "150101" }),
        field("department", { maxlength: 100 }),
        field("province", { maxlength: 100 }),
        field("district", { maxlength: 100 }))),
    h("fieldset", { class: "card" },
      h("legend", {}, "Establecimiento emisor"),
      h("div", { class: "field-grid" }, field("establishmentCode", { inputmode: "numeric", maxlength: 4 }))),
    mode === "update"
      ? h("fieldset", { class: "card" },
          h("legend", {}, "Estado"),
          checkbox("isActive", "Empresa activa en AYSunat", "Desmárcala si la empresa dejó de operar."),
          inactiveNote,
          checkbox("isHabido", "Domicilio fiscal habido", "Según la consulta RUC de SUNAT. Un contribuyente no habido tiene restricciones para emitir y para que sus clientes usen el crédito fiscal."))
      : null,
    canEdit ? h("div", { class: "form-actions" }, save, discard, status) : null,
  );

  refresh();
  return { form, isDirty: () => dirty };
}
