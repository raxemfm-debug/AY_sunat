import { api, ApiClientError } from "./api.js";
import { h } from "./dom.js";
import {
  emptySeriesForm, isSeriesFormDirty, LABELS, lastNumber, MAX_DESCRIPTION, nextNumber, seriesBody, seriesHint,
  SERIES_TYPES, sortSeries, TYPE_LABELS, validateSeriesForm,
} from "./series-form.js";

/**
 * Configuración › Series: lista de series con su último número emitido y el siguiente,
 * y alta de series nuevas para quien tiene series:create (titular y administrador).
 *
 * @param {{ companyId: string, canCreate: boolean, roleLabel: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export async function renderSeriesSettings(holder, { companyId, canCreate, roleLabel, onDirtyChange, isCurrent }) {
  const base = `/api/companies/${encodeURIComponent(companyId)}/series`;
  let series;
  try {
    series = sortSeries((await api(base)).data);
  } catch (error) {
    if (!isCurrent()) return;
    holder.replaceChildren(h("section", { class: "card warning", role: "alert" }, h("p", {}, error.message)));
    return;
  }
  if (!isCurrent()) return;

  const notice = h("div", { class: "notice info", role: "status", tabindex: "-1", hidden: true });
  const tableHolder = h("div");

  function drawTable() {
    if (series.length === 0) {
      tableHolder.replaceChildren(h("p", { class: "muted" }, canCreate
        ? "Esta empresa aún no tiene series. Agrega al menos una de factura o boleta para empezar a emitir."
        : "Esta empresa aún no tiene series. Pide al titular o a un administrador que las agregue."));
      return;
    }
    tableHolder.replaceChildren(h("div", { class: "table-scroll", role: "region", "aria-labelledby": "series-lista", tabindex: "0" },
      h("table", { class: "data-table" },
        h("caption", { class: "visually-hidden" }, "Series de la empresa con su último número emitido y el siguiente"),
        h("thead", {}, h("tr", {},
          h("th", { scope: "col" }, "Tipo"),
          h("th", { scope: "col" }, "Serie"),
          h("th", { scope: "col" }, "Descripción"),
          h("th", { scope: "col" }, "Último emitido"),
          h("th", { scope: "col" }, "Siguiente número"),
          h("th", { scope: "col" }, "Estado"))),
        h("tbody", {}, series.map((row) => h("tr", {},
          h("td", {}, TYPE_LABELS[row.cpeType] ?? row.cpeType),
          h("th", { scope: "row", class: "mono" }, row.series),
          h("td", {}, row.description || h("span", { class: "muted" }, "—")),
          h("td", { class: "mono" }, lastNumber(row)),
          h("td", { class: "mono" }, row.isActive ? nextNumber(row) : h("span", { class: "muted" }, "—")),
          h("td", {}, h("span", { class: row.isActive ? "pill ok" : "pill pending" }, row.isActive ? "Activa" : "Inactiva"))))))));
  }
  drawTable();

  const listCard = h("section", { class: "card" },
    h("h2", { id: "series-lista" }, "Series registradas"),
    h("p", { class: "muted" }, "AYSunat asigna el número de cada comprobante al emitirlo, en orden y sin saltos. El siguiente número es el que recibirá el próximo comprobante de esa serie."),
    tableHolder);

  holder.removeAttribute("aria-busy");
  holder.className = "settings-page";

  if (!canCreate) {
    holder.replaceChildren(
      h("div", { class: "notice info", role: "status" }, `Tu rol (${roleLabel}) puede ver las series. Solo el titular o un administrador pueden agregarlas.`),
      listCard);
    return;
  }

  // ---------- Alta de serie ----------
  const errorNodes = {};
  const summary = h("div", { class: "form-error", role: "alert", tabindex: "-1", hidden: true });
  let dirty = false;

  const errorNode = (name) => (errorNodes[name] = h("p", { class: "field-error", id: `serie-${name}-error`, hidden: true }));

  const cpeType = h("select", { id: "serie-cpeType", name: "cpeType", "aria-describedby": "serie-cpeType-error" },
    SERIES_TYPES.map((type) => h("option", { value: type.code }, `${type.label} (${type.code})`)));
  const seriesHelp = h("p", { class: "field-help", id: "serie-series-ayuda" });
  const seriesInput = h("input", {
    id: "serie-series", name: "series", maxlength: 4, autocomplete: "off", spellcheck: "false", class: "mono upper",
    "aria-describedby": "serie-series-ayuda serie-series-error", required: true,
  });
  const description = h("input", { id: "serie-description", name: "description", maxlength: MAX_DESCRIPTION, autocomplete: "off", "aria-describedby": "serie-description-error" });
  const initial = h("input", {
    id: "serie-initialCorrelative", name: "initialCorrelative", inputmode: "numeric", autocomplete: "off", placeholder: "0", class: "mono",
    "aria-describedby": "serie-initialCorrelative-ayuda serie-initialCorrelative-error",
  });
  const firstNumber = h("p", { class: "field-note info", role: "status" });
  const controls = { cpeType, series: seriesInput, description, initialCorrelative: initial };

  const values = () => ({ cpeType: cpeType.value, series: seriesInput.value, description: description.value, initialCorrelative: initial.value });

  function refresh() {
    seriesHelp.textContent = seriesHint(cpeType.value);
    const current = values();
    const preview = seriesBody(current);
    const valid = /^[A-Z0-9]{4}$/.test(preview.series) && !validateSeriesForm({ ...current, description: "" }, []).initialCorrelative;
    firstNumber.textContent = valid
      ? `El primer comprobante con esta serie será ${nextNumber({ series: preview.series, currentCorrelative: preview.initialCorrelative ?? 0 })}.`
      : "Escribe la serie para ver el primer número que se emitirá.";
    const nowDirty = isSeriesFormDirty(current);
    if (nowDirty !== dirty) {
      dirty = nowDirty;
      onDirtyChange(dirty);
    }
  }

  function showErrors(errors) {
    for (const [name, node] of Object.entries(errorNodes)) {
      node.textContent = errors[name] ?? "";
      node.hidden = !errors[name];
      controls[name].setAttribute("aria-invalid", errors[name] ? "true" : "false");
    }
  }

  function showSummary(message, errors = {}) {
    const items = Object.entries(errors).map(([name, text]) => h("li", {},
      h("a", { href: `#serie-${name}`, on: { click: (event) => { event.preventDefault(); controls[name]?.focus(); } } }, `${LABELS[name] ?? name}: ${text}`)));
    summary.replaceChildren(h("strong", {}, message), ...(items.length ? [h("ul", {}, items)] : []));
    summary.hidden = false;
    summary.focus();
  }

  const submit = h("button", { type: "submit", class: "btn primary" }, "Agregar serie");
  const clearButton = h("button", { type: "button", class: "btn ghost", on: { click: () => resetForm() } }, "Limpiar");

  function resetForm() {
    const empty = emptySeriesForm();
    for (const [name, control] of Object.entries(controls)) control.value = empty[name];
    summary.hidden = true;
    showErrors({});
    refresh();
  }

  async function onSubmit(event) {
    event.preventDefault();
    notice.hidden = true;
    summary.hidden = true;
    const current = values();
    const errors = validateSeriesForm(current, series);
    showErrors(errors);
    if (Object.keys(errors).length) return showSummary("Revisa estos campos:", errors);

    const body = seriesBody(current);
    submit.disabled = true;
    submit.textContent = "Agregando…";
    try {
      const created = await api(base, { method: "POST", body });
      if (!isCurrent()) return;
      series = sortSeries([...series.filter((row) => row.id !== created.id), created]);
      drawTable();
      resetForm();
      notice.textContent = `Serie ${created.series} agregada. El próximo comprobante será ${nextNumber(created)}.`;
      notice.hidden = false;
      notice.focus();
    } catch (failure) {
      if (!isCurrent()) return;
      if (failure instanceof ApiClientError && failure.status === 409) {
        const fieldErrors = { series: failure.message };
        showErrors(fieldErrors);
        showSummary("No se agregó la serie:", fieldErrors);
        // Otra persona pudo agregarla: se vuelve a leer la lista.
        try {
          series = sortSeries((await api(base)).data);
          drawTable();
        } catch {
          // la lista se actualiza al volver a abrir la pantalla
        }
      } else {
        showSummary(failure.message);
      }
    } finally {
      submit.disabled = false;
      submit.textContent = "Agregar serie";
    }
  }

  const form = h("form", { class: "card series-form", novalidate: true, "aria-labelledby": "serie-titulo", on: { submit: onSubmit, input: refresh, change: refresh } },
    h("h2", { id: "serie-titulo" }, "Agregar serie"),
    h("p", { class: "muted" }, "Úsalo para abrir una caja o local nuevo, o para continuar la numeración de otro sistema. Una vez creada, la serie no se puede renombrar ni borrar."),
    summary,
    h("div", { class: "field-grid" },
      h("div", { class: "field" }, h("label", { for: "serie-cpeType" }, LABELS.cpeType), cpeType, errorNode("cpeType")),
      h("div", { class: "field field-series" }, h("label", { for: "serie-series" }, LABELS.series), seriesInput, seriesHelp, errorNode("series")),
      h("div", { class: "field" },
        h("label", { for: "serie-initialCorrelative" }, LABELS.initialCorrelative, h("span", { class: "muted" }, " (opcional)")),
        initial,
        h("p", { class: "field-help", id: "serie-initialCorrelative-ayuda" }, "Déjalo vacío si la serie es nueva. Si ya emitiste con ella en otro sistema, escribe el último número usado."),
        errorNode("initialCorrelative")),
      h("div", { class: "field" },
        h("label", { for: "serie-description" }, LABELS.description, h("span", { class: "muted" }, " (opcional)")),
        description,
        h("p", { class: "field-help" }, "Por ejemplo: Caja 2 o Tienda Miraflores."),
        errorNode("description"))),
    firstNumber,
    h("div", { class: "form-actions inline" }, submit, clearButton));

  // Al escribir, la serie se muestra en mayúsculas sin mover el cursor.
  seriesInput.addEventListener("input", () => {
    const { selectionStart, selectionEnd } = seriesInput;
    seriesInput.value = seriesInput.value.toUpperCase();
    seriesInput.setSelectionRange(selectionStart, selectionEnd);
  });

  refresh();
  holder.replaceChildren(notice, listCard, form);
}
