import { api } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { todayLima } from "./emission-form.js";
import { periodOf } from "./purchases-form.js";
import { formatDate } from "./documents-form.js";
import { entryStatus, formatAmount } from "./accounting-form.js";
import { rememberBooksPeriod } from "./accounting-books.js";
import {
  canClose, closeBody, closingChecklist, formatDateTime, monthDetail, monthName, monthPhrase, monthState, parseRoute,
  validateNotes, validateReason, yearOptions, yearSummary, NOTES_MAX, REASON_MAX,
} from "./monthly-close-form.js";

/**
 * Contabilidad › Cierre mensual: los doce meses del ejercicio, la revisión previa de cada mes
 * (borradores, descuadres, mes vacío, avisos), el Balance que se guardará, el cierre con
 * confirmación y la reapertura con motivo. Rutas: contabilidad/cierre-mensual[/AAAA-MM].
 *
 * @param {{ company: { companyId: string, permissions: string[] }, rest: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export function renderMonthlyClose(holder, { company, rest, onDirtyChange, isCurrent }) {
  holder.className = "settings-page close-page";
  holder.removeAttribute("aria-busy");
  const href = (period) => companyHref(company.companyId, `contabilidad/cierre-mensual${period ? `/${period}` : ""}`);
  const route = parseRoute(rest);
  if (!route) {
    put(holder, h("section", { class: "card warning", role: "alert" },
      h("p", {}, "Ese mes no existe."),
      h("a", { href: href() }, "Ir al mes actual")));
    return;
  }
  const canCloseRole = company.permissions.includes("accounting:close_period");
  const canReopenRole = company.permissions.includes("accounting:reopen_period");
  const canWrite = company.permissions.includes("accounting:write");
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const today = periodOf(todayLima());
  const period = route.period ?? today;
  const year = Number(period.slice(0, 4));
  const state = { months: null, check: null, allowEmpty: false, confirming: null, notes: "", reason: "" };
  let seq = 0;

  const yearSelect = h("select", { id: "close-year", "aria-describedby": "close-year-help" },
    yearOptions(Number(today.slice(0, 4)), year).map((y) => h("option", { value: String(y), selected: y === year }, String(y))));
  yearSelect.addEventListener("change", () => {
    if (!guardLeave()) { yearSelect.value = String(year); return; }
    location.hash = href(`${yearSelect.value}-${period.slice(5)}`);
  });
  const stats = h("div", { class: "close-stats", "aria-live": "polite" });
  const grid = h("ol", { class: "month-grid", "aria-label": `Meses de ${year}` });
  const flash = memory.flash ? h("div", { class: "notice ok", role: "status" }, memory.flash) : null;
  memory.flash = null;
  const detail = h("section", { class: "card", "aria-labelledby": "close-month", "aria-busy": "true" },
    h("h2", { id: "close-month" }, monthName(period)), h("p", { class: "muted" }, "Cargando la revisión…"));

  put(holder,
    h("section", { class: "card" },
      h("div", { class: "books-head close-head" },
        h("div", { class: "field" }, h("label", { for: "close-year" }, "Ejercicio"), yearSelect),
        stats),
      h("p", { class: "muted", id: "close-year-help" }, "Elige un mes para revisarlo. Cerrarlo guarda el Balance de Comprobación y bloquea registrar o contabilizar asientos de ese mes."),
      grid),
    flash,
    detail);

  load();

  async function load() {
    const mySeq = ++seq;
    detail.setAttribute("aria-busy", "true");
    try {
      const [months, check] = await Promise.all([
        api(`${base}/periods?year=${year}`),
        api(`${base}/periods/${period}/closing-check${state.allowEmpty ? "?allowEmptyPeriod=true" : ""}`),
      ]);
      if (!isCurrent() || mySeq !== seq) return;
      state.months = months.data;
      state.check = check;
      drawYear();
      drawDetail();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      put(detail, h("h2", { id: "close-month" }, monthName(period)), h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) detail.removeAttribute("aria-busy");
    }
  }

  function drawYear() {
    const s = yearSummary(state.months);
    put(stats,
      stat(`${s.closed}/${s.total}`, "meses cerrados", s.closed === s.total ? "ok" : ""),
      stat(String(s.openWithEntries), "abiertos con asientos", s.openWithEntries ? "pending" : ""),
      stat(String(s.pending), "asientos por contabilizar", s.pending ? "pending" : ""));
    put(grid, state.months.map((m) => {
      const st = monthState(m);
      const selected = m.period === period;
      return h("li", {},
        h("a", { class: `month-tile${selected ? " selected" : ""}`, href: href(m.period), "aria-current": selected ? "page" : null,
          on: { click: (event) => { if (!guardLeave()) event.preventDefault(); } } },
          h("strong", {}, monthName(m.period, { withYear: false })),
          h("span", { class: `pill ${st.tone === "muted" ? "neutral" : st.tone}` }, st.label),
          h("span", { class: "small muted" }, monthDetail(m))));
    }));
  }

  function drawDetail() {
    const check = state.check;
    const record = check.period;
    const closed = record.status === "CLOSED";
    put(detail,
      h("div", { class: "close-title" },
        h("h2", { id: "close-month" }, monthName(period)),
        h("span", { class: `pill ${closed ? "ok" : "neutral"}` }, closed ? "Cerrado" : "Abierto")),
      closed ? closedView(record) : openView(check));
  }

  // ---- Mes abierto: revisión previa y cierre
  function openView(check) {
    const items = closingChecklist(check, { allowEmpty: state.allowEmpty });
    const pending = check.validation.pendingEntries ?? [];
    const ready = canClose(check);
    const reopened = check.period.reopenedAt
      ? h("div", { class: "notice info" }, `Reabierto el ${formatDateTime(check.period.reopenedAt)} por ${check.period.reopenedBy}. Motivo: ${check.period.reopenReason}`)
      : null;
    const emptyToggle = check.validation.totalEntries === 0 && !check.fiscalYearClosed && canCloseRole
      ? h("label", { class: "check-row", for: "close-empty" },
        h("input", { type: "checkbox", id: "close-empty", checked: state.allowEmpty,
          on: { change: (event) => { state.allowEmpty = event.target.checked; state.confirming = null; load(); } } }),
        " El mes no tuvo movimiento: cerrarlo vacío")
      : null;

    return [
      reopened,
      h("h3", { class: "section-label" }, "Revisión antes del cierre"),
      h("ul", { class: "close-checks" }, items.map((item) => h("li", { class: item.ok ? "ok" : "fail" },
        h("span", { class: "check-mark", "aria-hidden": "true" }, item.ok ? "✓" : "✗"),
        h("div", {},
          h("strong", {}, item.label), " ",
          h("span", { class: `pill ${item.ok ? "ok" : "error"}` }, item.ok ? "Listo" : "Falta"),
          item.detail ? h("p", { class: "small muted" }, item.detail) : null)))),
      pending.length ? pendingTable(pending) : null,
      emptyToggle,
      (check.validation.warnings ?? []).map((w) => h("div", { class: "notice warn" }, w)),
      balanceDetails(check.trialBalance, "que se guardará"),
      canCloseRole ? closeForm(check, ready) : h("p", { class: "muted small" }, "Tu rol puede revisar el mes, pero no cerrarlo."),
    ];
  }

  function pendingTable(pending) {
    return h("div", {},
      h("div", { class: "table-scroll" },
        h("table", { class: "data-table books-table" },
          h("caption", { class: "visually-hidden" }, `Asientos por contabilizar de ${monthPhrase(period)}`),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "N.º"), h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Glosa"),
            h("th", { scope: "col" }, "Estado"), h("th", { scope: "col", class: "num" }, "Importe"))),
          h("tbody", {}, pending.map((e) => {
            const st = entryStatus(e.status);
            return h("tr", {}, h("td", { class: "mono" }, String(e.entryNumber)), h("td", {}, formatDate(e.entryDate)), h("td", {}, e.glosa),
              h("td", {}, h("span", { class: `pill ${st.tone}` }, st.label)), h("td", { class: "num mono" }, formatAmount(e.totalDebit)));
          })))),
      h("p", { class: "small" }, h("a", {
        href: companyHref(company.companyId, "contabilidad/libros/diario"),
        on: { click: () => rememberBooksPeriod(period) },
      }, canWrite ? `Contabilizarlos en el Libro Diario de ${monthPhrase(period)}` : `Verlos en el Libro Diario de ${monthPhrase(period)}`)));
  }

  function closeForm(check, ready) {
    const notes = h("textarea", { id: "close-notes", rows: "2", maxlength: String(NOTES_MAX), placeholder: "Ej.: conciliado con el extracto bancario", disabled: !ready && !state.notes });
    notes.value = state.notes;
    const notesError = h("p", { class: "field-error", role: "alert", hidden: true });
    const error = h("p", { class: "field-error", role: "alert", hidden: true });
    const actions = h("div", { class: "close-actions" });
    notes.addEventListener("input", () => { state.notes = notes.value; notesError.hidden = true; onDirtyChange(Boolean(state.notes.trim())); });

    const drawActions = () => {
      if (state.confirming !== "close") {
        const button = h("button", { type: "button", class: "btn primary", disabled: !ready }, `Cerrar ${monthPhrase(period)}`);
        button.addEventListener("click", () => {
          const problem = validateNotes(notes.value);
          if (problem) { notesError.textContent = problem; notesError.hidden = false; notes.focus(); return; }
          state.confirming = "close";
          drawActions();
        });
        put(actions, h("div", { class: "split-row" }, button,
          ready ? null : h("span", { class: "small muted" }, check.period.status === "CLOSED" ? "" : "Resuelve lo que falta para poder cerrar.")));
        return;
      }
      const rows = check.trialBalance?.rows?.length ?? 0;
      const confirm = h("button", { type: "button", class: "btn primary" }, "Confirmar el cierre");
      const cancel = h("button", { type: "button", class: "btn ghost" }, "Cancelar");
      cancel.addEventListener("click", () => { state.confirming = null; drawActions(); });
      confirm.addEventListener("click", async () => {
        confirm.disabled = true; cancel.disabled = true; error.hidden = true;
        try {
          const result = await api(`${base}/periods/${period}/close`, { method: "POST", body: closeBody({ notes: state.notes, allowEmpty: state.allowEmpty }) });
          if (!isCurrent()) return;
          state.notes = ""; state.confirming = null; state.allowEmpty = false;
          onDirtyChange(false);
          showFlash(`${monthName(period)} quedó cerrado (${result.totalEntries} ${result.totalEntries === 1 ? "asiento" : "asientos"}).`);
        } catch (failure) {
          if (!isCurrent()) return;
          error.textContent = failure.message; error.hidden = false;
          confirm.disabled = false; cancel.disabled = false;
        }
      });
      put(actions, h("div", { class: "notice warn close-confirm", role: "region", "aria-label": "Confirmar el cierre" },
        h("p", {}, h("strong", {}, `Vas a cerrar ${monthPhrase(period)}.`),
          ` Se guardará el Balance de Comprobación con ${rows} ${rows === 1 ? "cuenta" : "cuentas"} y no se podrán registrar ni contabilizar asientos de este mes hasta reabrirlo.`),
        h("div", { class: "form-actions inline" }, confirm, cancel)));
      setTimeout(() => confirm.focus(), 0);
    };
    drawActions();

    return h("div", { class: "close-form" },
      h("div", { class: "field" }, h("label", { for: "close-notes" }, "Notas del cierre (opcional)"), notes, notesError),
      actions, error);
  }

  // ---- Mes cerrado: lo guardado y la reapertura
  function closedView(record) {
    const facts = [
      ["Cerrado", `${formatDateTime(record.closedAt)}${record.closedBy ? ` por ${record.closedBy}` : ""}`],
      ["Asientos", String(record.totalEntries)],
      ["Debe / Haber", `${formatAmount(record.totalDebit)} / ${formatAmount(record.totalCredit)}`],
      record.closingNotes ? ["Notas", record.closingNotes] : null,
      record.reopenedAt ? ["Última reapertura", `${formatDateTime(record.reopenedAt)} por ${record.reopenedBy}. Motivo: ${record.reopenReason}`] : null,
    ].filter(Boolean);
    return [
      h("dl", { class: "detail-list" }, facts.map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v)))),
      record.trialBalanceSnapshot ? balanceDetails(record.trialBalanceSnapshot, "guardado al cierre") : null,
      state.check.fiscalYearClosed ? h("p", { class: "muted small" }, "El ejercicio está cerrado: para reabrir este mes, reabre primero el ejercicio en Cierre anual.")
        : canReopenRole ? reopenForm() : h("p", { class: "muted small" }, "Tu rol no puede reabrir meses."),
    ];
  }

  function reopenForm() {
    const reason = h("textarea", { id: "reopen-reason", rows: "2", maxlength: String(REASON_MAX), placeholder: `Ej.: falta registrar la factura de luz de ${monthName(period, { withYear: false }).toLowerCase()}` });
    reason.value = state.reason;
    const reasonError = h("p", { class: "field-error", role: "alert", hidden: true });
    const error = h("p", { class: "field-error", role: "alert", hidden: true });
    const actions = h("div", { class: "close-actions" });
    reason.addEventListener("input", () => {
      state.reason = reason.value; reasonError.hidden = true;
      onDirtyChange(Boolean(state.reason.trim()));
      if (state.confirming === "reopen") { state.confirming = null; drawActions(); }
    });

    const drawActions = () => {
      if (state.confirming !== "reopen") {
        const button = h("button", { type: "button", class: "btn danger" }, `Reabrir ${monthPhrase(period)}`);
        button.addEventListener("click", () => {
          const problem = validateReason(reason.value);
          if (problem) { reasonError.textContent = problem; reasonError.hidden = false; reason.focus(); return; }
          state.confirming = "reopen";
          drawActions();
        });
        put(actions, button);
        return;
      }
      const confirm = h("button", { type: "button", class: "btn danger-solid" }, "Confirmar la reapertura");
      const cancel = h("button", { type: "button", class: "btn ghost" }, "Cancelar");
      cancel.addEventListener("click", () => { state.confirming = null; drawActions(); });
      confirm.addEventListener("click", async () => {
        confirm.disabled = true; cancel.disabled = true; error.hidden = true;
        try {
          await api(`${base}/periods/${period}/reopen`, { method: "POST", body: { reason: state.reason.trim() } });
          if (!isCurrent()) return;
          state.reason = ""; state.confirming = null;
          onDirtyChange(false);
          showFlash(`${monthName(period)} quedó abierto otra vez.`);
        } catch (failure) {
          if (!isCurrent()) return;
          error.textContent = failure.message; error.hidden = false;
          confirm.disabled = false; cancel.disabled = false;
        }
      });
      put(actions, h("div", { class: "notice warn close-confirm", role: "region", "aria-label": "Confirmar la reapertura" },
        h("p", {}, h("strong", {}, `Vas a reabrir ${monthPhrase(period)}.`),
          " Se podrán registrar y contabilizar asientos del mes. Quedará registrado quién lo reabrió y por qué; después tendrás que volver a cerrarlo."),
        h("div", { class: "form-actions inline" }, confirm, cancel)));
      setTimeout(() => confirm.focus(), 0);
    };
    drawActions();

    return h("div", { class: "close-form" },
      h("h3", {}, "Reabrir el mes"),
      h("p", { class: "small muted" }, "Solo para corregir. El motivo queda registrado junto con quién lo reabrió; después tendrás que volver a cerrarlo."),
      h("div", { class: "field" }, h("label", { for: "reopen-reason" }, "Motivo"), reason, reasonError),
      actions, error);
  }

  function balanceDetails(tb, when) {
    if (!tb) return null;
    const rows = tb.rows ?? [];
    return h("details", { class: "close-balance" },
      h("summary", {}, `Balance de Comprobación ${when} (${rows.length} ${rows.length === 1 ? "cuenta" : "cuentas"}, ${tb.isBalanced ? "cuadra" : "no cuadra"})`),
      rows.length ? h("div", { class: "table-scroll" },
        h("table", { class: "data-table books-table" },
          h("caption", { class: "visually-hidden" }, `Balance de Comprobación de ${monthPhrase(period)}`),
          h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Cuenta"), h("th", { scope: "col", class: "num" }, "Debe"),
            h("th", { scope: "col", class: "num" }, "Haber"), h("th", { scope: "col", class: "num" }, "Deudor"), h("th", { scope: "col", class: "num" }, "Acreedor"))),
          h("tbody", {}, rows.map((r) => h("tr", {},
            h("td", {}, h("span", { class: "mono" }, r.accountCode), ` ${r.accountName ?? ""}`),
            h("td", { class: "num mono" }, formatAmount(r.debitSum, { blankZero: true })), h("td", { class: "num mono" }, formatAmount(r.creditSum, { blankZero: true })),
            h("td", { class: "num mono" }, formatAmount(r.debtorBalance, { blankZero: true })), h("td", { class: "num mono" }, formatAmount(r.creditorBalance, { blankZero: true }))))),
          h("tfoot", {}, h("tr", {}, h("th", { scope: "row" }, "Totales"),
            h("td", { class: "num mono strong" }, formatAmount(tb.totalDebitSum)), h("td", { class: "num mono strong" }, formatAmount(tb.totalCreditSum)),
            h("td", { class: "num mono strong" }, formatAmount(tb.totalDebtorBalance)), h("td", { class: "num mono strong" }, formatAmount(tb.totalCreditorBalance))))))
        : h("p", { class: "small muted" }, "Sin asientos contabilizados."));
  }

  function showFlash(text) {
    memory.flash = text;
    renderMonthlyClose(holder, { company, rest: period, onDirtyChange, isCurrent });
  }

  function guardLeave() {
    const dirty = Boolean(state.notes.trim() || state.reason.trim());
    if (!dirty) return true;
    if (!window.confirm("Tienes un texto sin guardar. ¿Salir de todos modos?")) return false;
    onDirtyChange(false);
    return true;
  }
}

const memory = { flash: null };

function stat(value, label, tone = "") {
  return h("div", { class: `purchase-stat ${tone}` }, h("strong", { class: "mono" }, value), h("span", {}, label));
}

function put(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false));
}
