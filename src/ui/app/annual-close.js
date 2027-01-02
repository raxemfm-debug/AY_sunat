import { api } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { todayLima } from "./emission-form.js";
import { formatDate } from "./documents-form.js";
import { entryStatus, formatAmount } from "./accounting-form.js";
import { rememberBooksPeriod } from "./accounting-books.js";
import { formatDateTime, monthName, validateNotes, yearOptions, NOTES_MAX } from "./monthly-close-form.js";
import { absAmount, annualChecklist, confirmBody, entryHeading, parseRoute, recordEntries, resultLabel } from "./annual-close-form.js";

/**
 * Contabilidad › Cierre anual: estado del ejercicio, revisión previa (meses abiertos, borradores,
 * descuadres), resultado, los asientos de cierre que se generarán con cuentas, glosas, Debe y Haber,
 * la apertura opcional del siguiente ejercicio y la confirmación. Un ejercicio cerrado muestra lo
 * que se registró. Rutas: contabilidad/cierre-anual[/AAAA].
 *
 * @param {{ company: { companyId: string, permissions: string[] }, rest: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export function renderAnnualClose(holder, { company, rest, onDirtyChange, isCurrent }) {
  holder.className = "settings-page close-page";
  holder.removeAttribute("aria-busy");
  const href = (year) => companyHref(company.companyId, `contabilidad/cierre-anual${year ? `/${year}` : ""}`);
  const monthHref = (period) => companyHref(company.companyId, `contabilidad/cierre-mensual/${period}`);
  const route = parseRoute(rest);
  if (!route) {
    put(holder, h("section", { class: "card warning", role: "alert" },
      h("p", {}, "Ese ejercicio no existe."),
      h("a", { href: href() }, "Ir al ejercicio actual")));
    return;
  }
  const canConfirmRole = company.permissions.includes("accounting:annual_close");
  const canWrite = company.permissions.includes("accounting:write");
  const currentYear = Number(todayLima().slice(0, 4));
  const year = route.year ?? String(currentYear);
  const nextYear = String(Number(year) + 1);
  const state = { status: null, preview: null, opening: memory.opening, notes: "", confirming: false, notice: null };
  let seq = 0;

  const yearSelect = h("select", { id: "annual-year" },
    yearOptions(currentYear, Number(year)).map((y) => h("option", { value: String(y), selected: String(y) === year }, String(y))));
  yearSelect.addEventListener("change", () => {
    if (!guardLeave()) { yearSelect.value = year; return; }
    location.hash = href(yearSelect.value);
  });
  const stats = h("div", { class: "close-stats", "aria-live": "polite" });
  const flash = memory.flash ? h("div", { class: "notice ok", role: "status" }, memory.flash) : null;
  memory.flash = null;
  const detail = h("section", { class: "card", "aria-labelledby": "annual-title", "aria-busy": "true" },
    h("h2", { id: "annual-title" }, `Ejercicio ${year}`), h("p", { class: "muted" }, "Cargando el ejercicio…"));

  put(holder,
    h("section", { class: "card" },
      h("div", { class: "books-head close-head" },
        h("div", { class: "field" }, h("label", { for: "annual-year" }, "Ejercicio"), yearSelect),
        stats),
      h("p", { class: "muted" }, "El cierre anual salda las cuentas de gestión, determina el resultado y cierra las cuentas de balance al 31 de diciembre. Después, el ejercicio queda bloqueado."),
    ),
    flash,
    detail);

  load();

  async function load() {
    const mySeq = ++seq;
    detail.setAttribute("aria-busy", "true");
    try {
      const status = await api(`/api/accounting/annual-close?companyId=${encodeURIComponent(company.companyId)}&fiscalYear=${year}`);
      const preview = status.status === "OPEN"
        ? await api("/api/accounting/annual-close/preview", { method: "POST", body: { companyId: company.companyId, fiscalYear: year, generateNextYearOpening: state.opening } })
        : null;
      if (!isCurrent() || mySeq !== seq) return;
      state.status = status;
      state.preview = preview;
      draw();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      put(stats);
      put(detail, h("h2", { id: "annual-title" }, `Ejercicio ${year}`), h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) detail.removeAttribute("aria-busy");
    }
  }

  function draw() {
    const closed = state.status.status === "CLOSED";
    const source = closed ? state.status.record : state.preview;
    const result = resultLabel(source?.resultType);
    put(stats,
      stat(formatAmount(source?.netIncome ?? "0"), "ingresos"),
      stat(formatAmount(source?.netExpense ?? "0"), "gastos"),
      stat(formatAmount(absAmount(source?.accountingResult ?? "0")), result.label.toLowerCase(), result.tone === "error" ? "pending" : result.tone === "ok" ? "ok" : ""));
    put(detail,
      h("div", { class: "close-title" },
        h("h2", { id: "annual-title" }, `Ejercicio ${year}`),
        h("span", { class: `pill ${closed ? "ok" : "neutral"}` }, closed ? "Cerrado" : "Abierto")),
      closed ? closedView(state.status.record) : openView(state.preview));
  }

  // ---- Ejercicio abierto
  function openView(preview) {
    const items = annualChecklist(preview);
    const pending = preview.validation.pendingEntries ?? [];
    return [
      state.notice ? h("div", { class: "notice warn", role: "alert" }, state.notice) : null,
      h("h3", { class: "section-label" }, "Revisión antes del cierre"),
      h("ul", { class: "close-checks" }, items.map((item) => h("li", { class: item.ok ? "ok" : "fail" },
        h("span", { class: "check-mark", "aria-hidden": "true" }, item.ok ? "✓" : "✗"),
        h("div", {},
          h("strong", {}, item.label), " ",
          h("span", { class: `pill ${item.ok ? "ok" : "error"}` }, item.ok ? "Listo" : "Falta"),
          item.detail ? h("p", { class: "small muted" }, item.detail) : null,
          item.periods?.length ? h("p", { class: "small month-links" }, item.periods.map((period) =>
            h("a", { href: monthHref(period), on: { click: (event) => { if (!guardLeave()) event.preventDefault(); } } }, `Cerrar ${monthName(period).toLowerCase()}`))) : null)))),
      pending.length ? pendingTable(pending) : null,
      (preview.validation.warnings ?? []).map((w) => h("div", { class: "notice warn" }, w)),
      h("h3", { class: "section-label" }, "Asientos que se generarán"),
      h("label", { class: "check-row", for: "annual-opening" },
        h("input", { type: "checkbox", id: "annual-opening", checked: state.opening,
          on: { change: (event) => { state.opening = memory.opening = event.target.checked; state.confirming = false; state.notice = null; load(); } } }),
        ` Generar también el asiento de apertura de ${nextYear} (enero)`),
      preview.entries.length
        ? h("div", { class: "annual-entries" }, preview.entries.map((entry, index) => entryCard(entry, index, true)))
        : h("p", { class: "empty-state" }, "No hay saldos que cerrar en este ejercicio."),
      preview.entries.length ? h("p", { class: "small muted" },
        `${preview.summary.totalPlannedEntries} ${preview.summary.totalPlannedEntries === 1 ? "asiento" : "asientos"} · Debe ${formatAmount(preview.summary.totalDebitSum)} · Haber ${formatAmount(preview.summary.totalCreditSum)} · `,
        preview.summary.isDoubleEntryBalanced ? "cuadran" : "no cuadran") : null,
      canConfirmRole ? confirmForm(preview) : h("p", { class: "muted small" }, "Tu rol puede revisar el ejercicio, pero no cerrarlo."),
    ];
  }

  function pendingTable(pending) {
    return h("div", {},
      h("div", { class: "table-scroll" },
        h("table", { class: "data-table books-table" },
          h("caption", { class: "visually-hidden" }, `Asientos por contabilizar de ${year}`),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Mes"), h("th", { scope: "col" }, "N.º"), h("th", { scope: "col" }, "Glosa"),
            h("th", { scope: "col" }, "Estado"), h("th", { scope: "col", class: "num" }, "Importe"))),
          h("tbody", {}, pending.map((e) => {
            const st = entryStatus(e.status);
            return h("tr", {},
              h("td", {}, h("a", { href: companyHref(company.companyId, "contabilidad/libros/diario"), on: { click: (event) => { if (!guardLeave()) { event.preventDefault(); return; } rememberBooksPeriod(e.period); } } },
                monthName(e.period, { withYear: false }))),
              h("td", { class: "mono" }, e.entryNumber ? String(e.entryNumber) : "—"), h("td", {}, e.glosa),
              h("td", {}, h("span", { class: `pill ${st.tone}` }, st.label)), h("td", { class: "num mono" }, e.amount ? formatAmount(e.amount) : "—"));
          })))),
      h("p", { class: "small muted" }, canWrite ? "Ábrelos en el Libro Diario de su mes para contabilizarlos." : "Puedes verlos en el Libro Diario de su mes.",
        " Mientras sigan pendientes, los importes de arriba y los asientos de abajo los incluyen."));
  }

  function entryCard(entry, index, isPreview) {
    const heading = entryHeading(entry.title, index);
    const label = isPreview ? `Asiento ${heading.number}` : `N.º ${entry.entryNumber}`;
    return h("details", { class: "annual-entry", open: true },
      h("summary", {},
        h("span", { class: "annual-entry-title" }, h("strong", {}, label), ` · ${entry.isOpening ? `Apertura de ${nextYear}` : heading.text}`),
        h("span", { class: "small muted" }, ` ${formatDate(entry.entryDate)} · `),
        h("span", { class: `pill ${entry.isBalanced ? "ok" : "error"}` }, entry.isBalanced ? "Cuadra" : "No cuadra")),
      isPreview && entry.glosa && entry.glosa !== heading.text ? h("p", { class: "small muted" }, `Glosa: ${entry.glosa}`) : null,
      h("div", { class: "table-scroll" },
        h("table", { class: "data-table books-table" },
          h("caption", { class: "visually-hidden" }, `${label}: ${entry.glosa}`),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Cuenta"), h("th", { scope: "col" }, "Glosa"),
            h("th", { scope: "col", class: "num" }, "Debe"), h("th", { scope: "col", class: "num" }, "Haber"))),
          h("tbody", {}, entry.lines.map((line) => h("tr", {},
            h("td", {}, h("span", { class: "mono" }, line.accountCode), ` ${line.accountName ?? ""}`),
            h("td", {}, line.glosa ?? ""),
            h("td", { class: "num mono" }, formatAmount(line.debit, { blankZero: true })),
            h("td", { class: "num mono" }, formatAmount(line.credit, { blankZero: true }))))),
          h("tfoot", {}, h("tr", {}, h("th", { scope: "row", colspan: "2" }, "Totales"),
            h("td", { class: "num mono strong" }, formatAmount(entry.totalDebit)), h("td", { class: "num mono strong" }, formatAmount(entry.totalCredit)))))));
  }

  function confirmForm(preview) {
    const ready = preview.canClose;
    const notes = h("textarea", { id: "annual-notes", rows: "2", maxlength: String(NOTES_MAX), placeholder: "Ej.: revisado con el contador externo" });
    notes.value = state.notes;
    const notesError = h("p", { class: "field-error", role: "alert", hidden: true });
    const error = h("p", { class: "field-error", role: "alert", hidden: true });
    const actions = h("div", { class: "close-actions" });
    notes.addEventListener("input", () => { state.notes = notes.value; notesError.hidden = true; onDirtyChange(Boolean(state.notes.trim())); });

    const drawActions = () => {
      if (!state.confirming) {
        const button = h("button", { type: "button", class: "btn primary", disabled: !ready }, `Cerrar el ejercicio ${year}`);
        button.addEventListener("click", () => {
          const problem = validateNotes(notes.value);
          if (problem) { notesError.textContent = problem; notesError.hidden = false; notes.focus(); return; }
          state.confirming = true;
          drawActions();
        });
        put(actions, h("div", { class: "split-row" }, button, ready ? null : h("span", { class: "small muted" }, "Resuelve lo que falta para poder cerrar.")));
        return;
      }
      const count = preview.summary.totalPlannedEntries;
      const confirm = h("button", { type: "button", class: "btn danger-solid" }, "Confirmar el cierre anual");
      const cancel = h("button", { type: "button", class: "btn ghost" }, "Cancelar");
      cancel.addEventListener("click", () => { state.confirming = false; drawActions(); });
      confirm.addEventListener("click", async () => {
        confirm.disabled = true; cancel.disabled = true; error.hidden = true;
        try {
          await api("/api/accounting/annual-close/confirm", { method: "POST",
            body: confirmBody({ companyId: company.companyId, fiscalYear: year, revision: preview.revision, notes: state.notes, opening: state.opening }) });
          if (!isCurrent()) return;
          state.notes = ""; state.confirming = false;
          onDirtyChange(false);
          memory.flash = `El ejercicio ${year} quedó cerrado con ${count} ${count === 1 ? "asiento" : "asientos"} de cierre${state.opening ? ` y la apertura de ${nextYear}` : ""}.`;
          renderAnnualClose(holder, { company, rest: year, onDirtyChange, isCurrent });
        } catch (failure) {
          if (!isCurrent()) return;
          if (failure.code === "STALE_PREVIEW") {
            state.confirming = false;
            state.notice = "El libro cambió desde la vista previa (otro usuario registró, contabilizó o cerró algo). Revisa los asientos actualizados antes de confirmar.";
            load();
            return;
          }
          error.textContent = failure.message; error.hidden = false;
          confirm.disabled = false; cancel.disabled = false;
        }
      });
      put(actions, h("div", { class: "notice warn close-confirm", role: "region", "aria-label": "Confirmar el cierre anual" },
        h("p", {}, h("strong", {}, `Vas a cerrar el ejercicio ${year}.`),
          ` Se registrarán ${count} ${count === 1 ? "asiento" : "asientos"} al ${formatDate(preview.closingDate)}${state.opening ? ` y la apertura de ${nextYear}` : ""}. `,
          "Después no se podrán registrar, contabilizar, cerrar ni reabrir asientos o meses de este ejercicio, y esta pantalla no permite deshacerlo."),
        h("div", { class: "form-actions inline" }, confirm, cancel)));
      setTimeout(() => confirm.focus(), 0);
    };
    drawActions();

    return h("div", { class: "close-form" },
      h("div", { class: "field" }, h("label", { for: "annual-notes" }, "Notas del cierre (opcional)"), notes, notesError),
      actions, error);
  }

  // ---- Ejercicio cerrado
  function closedView(record) {
    if (!record) return h("p", { class: "muted" }, "El ejercicio está cerrado, pero no se encontró el registro del cierre.");
    const result = resultLabel(record.resultType);
    const facts = [
      ["Cerrado", `${formatDateTime(record.closedAt)}${record.closedBy ? ` por ${record.closedBy}` : ""}`],
      ["Resultado", `${result.label} de ${formatAmount(absAmount(record.accountingResult))}`],
      ["Ingresos / Gastos", `${formatAmount(record.netIncome)} / ${formatAmount(record.netExpense)}`],
      ["Asientos de cierre", `${record.closingEntries.length}${record.nextYearOpeningEntry ? ` y la apertura de ${nextYear}` : ""}`],
      record.closingNotes ? ["Notas", record.closingNotes] : null,
    ].filter(Boolean);
    const entries = recordEntries(record);
    const tb = record.preClosingTrialBalance;
    return [
      h("dl", { class: "detail-list" }, facts.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
      h("h3", { class: "section-label" }, "Asientos registrados"),
      h("div", { class: "annual-entries" }, entries.map((entry, index) => entryCard(entry, index, false))),
      tb ? h("details", { class: "close-balance" },
        h("summary", {}, `Balance de Comprobación anual antes del cierre (${tb.rows.length} ${tb.rows.length === 1 ? "cuenta" : "cuentas"})`),
        h("div", { class: "table-scroll" },
          h("table", { class: "data-table books-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Cuenta"), h("th", { scope: "col", class: "num" }, "Deudor"), h("th", { scope: "col", class: "num" }, "Acreedor"))),
            h("tbody", {}, tb.rows.map((r) => h("tr", {},
              h("td", {}, h("span", { class: "mono" }, r.accountCode), ` ${r.accountName ?? ""}`),
              h("td", { class: "num mono" }, formatAmount(r.debtorBalance, { blankZero: true })),
              h("td", { class: "num mono" }, formatAmount(r.creditorBalance, { blankZero: true }))))),
            h("tfoot", {}, h("tr", {}, h("th", { scope: "row" }, "Totales"),
              h("td", { class: "num mono strong" }, formatAmount(tb.totalDebtorBalance)), h("td", { class: "num mono strong" }, formatAmount(tb.totalCreditorBalance))))))) : null,
      h("p", { class: "small muted" }, "El ejercicio está bloqueado: no se registran, contabilizan, cierran ni reabren asientos o meses de este año."),
    ];
  }

  function guardLeave() {
    if (!state.notes.trim()) return true;
    if (!window.confirm("Tienes un texto sin guardar. ¿Salir de todos modos?")) return false;
    onDirtyChange(false);
    return true;
  }
}

const memory = { flash: null, opening: false };

function stat(value, label, tone = "") {
  return h("div", { class: `purchase-stat ${tone}` }, h("strong", { class: "mono" }, value), h("span", {}, label));
}

function put(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}
