import { api, apiBlob } from "./api.js";
import { h } from "./dom.js";
import { companyHref } from "./router.js";
import { todayLima } from "./emission-form.js";
import { formatDate } from "./documents-form.js";
import { periodOf } from "./purchases-form.js";
import {
  VIEWS, balanceLabel, emptyEntry, emptyLine, entryBody, entryStatus, filterAccounts, filterEntries, findAccount, formatAmount,
  fromCents, isEntryDirty, isPosted, journalSummary, parseRoute, validateEntry,
} from "./accounting-form.js";

/**
 * Contabilidad › Libros contables: Libro Diario, Libro Mayor y Balance de Comprobación del período.
 * Subrutas: contabilidad/libros/diario (por defecto), diario/nuevo, mayor y balance.
 * El Diario muestra también borradores y pendientes; el Mayor y el Balance, solo lo contabilizado.
 *
 * @param {{ company: { companyId: string, ruc?: string, permissions: string[] }, rest: string, onDirtyChange: (dirty: boolean) => void, isCurrent: () => boolean }} options
 */
export function renderAccountingBooks(holder, { company, rest, onDirtyChange, isCurrent }) {
  holder.className = "settings-page books-page";
  holder.removeAttribute("aria-busy");
  const route = parseRoute(rest);
  const href = (path) => companyHref(company.companyId, `contabilidad/libros${path ? `/${path}` : ""}`);
  const canWrite = company.permissions.includes("accounting:write");
  if (!route || (route.isNew && !canWrite)) {
    put(holder, h("section", { class: "card warning", role: "alert" },
      h("p", {}, route ? "Tu rol puede consultar los libros, pero no registrar asientos. " : "Pantalla no encontrada. "),
      h("a", { href: href("diario") }, "Ir al Libro Diario")));
    return;
  }
  const base = `/api/companies/${encodeURIComponent(company.companyId)}`;
  const state = { period: memory.period ?? periodOf(todayLima()), search: "", status: "", data: null, periodStatus: null };
  let seq = 0;

  if (route.isNew) return renderNewEntry();

  const view = VIEWS.find((v) => v.code === route.view);
  const tabs = h("nav", { class: "segmented", "aria-label": "Libro" },
    VIEWS.map((v) => h("a", { class: `segment${v.code === view.code ? " selected" : ""}`, href: href(v.code), "aria-current": v.code === view.code ? "page" : null }, v.label)));
  const period = h("input", { type: "month", id: "books-period", value: state.period, required: true });
  const search = h("input", { type: "search", id: "books-search", autocomplete: "off", spellcheck: "false",
    placeholder: view.code === "diario" ? "Glosa, cuenta, N.º o documento" : "Código (prefijo) o denominación" });
  const statusFilter = h("select", { id: "books-status" },
    h("option", { value: "" }, "Todos"), h("option", { value: "POSTED" }, "Contabilizados"), h("option", { value: "UNPOSTED" }, "Por contabilizar"));
  const csv = h("button", { type: "button", class: "btn ghost" }, "Descargar CSV");
  const csvError = h("p", { class: "field-error", role: "alert", hidden: true });
  const newEntry = canWrite && view.code === "diario" ? h("a", { class: "btn primary", href: href("diario/nuevo") }, "Registrar asiento") : null;
  const periodPill = h("span", { class: "pill neutral", "aria-live": "polite" }, "…");
  const summary = h("div", { "aria-live": "polite" });
  const flash = memory.flash ? h("div", { class: "notice ok", role: "status" }, memory.flash) : null;
  memory.flash = null;
  const body = h("div", {});
  const status = h("p", { class: "muted small", "aria-live": "polite" });

  period.addEventListener("change", () => { if (period.value) { state.period = period.value; memory.period = period.value; load(); } });
  search.addEventListener("input", () => { state.search = search.value; draw(); });
  statusFilter.addEventListener("change", () => { state.status = statusFilter.value; draw(); });
  csv.addEventListener("click", async () => {
    csv.disabled = true;
    csvError.hidden = true;
    try {
      const blob = await apiBlob(`${base}/reports/${view.csv}?period=${state.period}`);
      saveBlob(blob, `${company.ruc || "empresa"}-${view.file}-${state.period}.csv`);
    } catch (failure) {
      csvError.textContent = failure.message;
      csvError.hidden = false;
    } finally { csv.disabled = false; }
  });

  put(holder,
    h("section", { class: "card" },
      h("div", { class: "books-head" }, tabs, newEntry),
      h("p", { class: "muted" }, VIEW_NOTES[view.code]),
      h("form", { class: "filters", role: "search", "aria-label": "Período y búsqueda", on: { submit: (event) => event.preventDefault() } },
        h("div", { class: "field" }, h("label", { for: "books-period" }, "Período"), h("div", { class: "split-row" }, period, periodPill)),
        h("div", { class: "field" }, h("label", { for: "books-search" }, view.code === "diario" ? "Buscar asientos" : "Buscar cuentas"), search),
        view.code === "diario" ? h("div", { class: "field" }, h("label", { for: "books-status" }, "Estado"), statusFilter) : null,
        h("div", { class: "field" }, h("span", { class: "label-spacer", "aria-hidden": "true" }, " "), csv)),
      csvError,
      flash,
      summary),
    h("section", { class: "card", "aria-labelledby": "books-body" },
      h("h2", { id: "books-body" }, view.label),
      status, body));

  load();

  async function load() {
    const mySeq = ++seq;
    body.setAttribute("aria-busy", "true");
    status.textContent = "Cargando…";
    try {
      const path = { diario: "journal-entries", mayor: "general-ledger", balance: "trial-balance" }[view.code];
      const [data, periodRecord] = await Promise.all([
        api(`${base}/${path}?period=${state.period}`),
        api(`${base}/periods/${state.period}`).catch(() => null),
      ]);
      if (!isCurrent() || mySeq !== seq) return;
      state.data = data;
      state.periodStatus = periodRecord?.status ?? null;
      drawPeriod();
      draw();
    } catch (failure) {
      if (!isCurrent() || mySeq !== seq) return;
      state.data = null;
      status.textContent = "";
      put(summary);
      put(body, h("div", { class: "notice warn", role: "alert" }, failure.message));
    } finally {
      if (mySeq === seq) body.removeAttribute("aria-busy");
    }
  }

  function drawPeriod() {
    const closed = state.periodStatus === "CLOSED";
    periodPill.className = `pill ${closed ? "error" : state.periodStatus ? "ok" : "neutral"}`;
    periodPill.textContent = closed ? "Cerrado" : state.periodStatus ? "Abierto" : "Sin estado";
    if (newEntry) newEntry.hidden = closed;
  }

  function draw() {
    if (!state.data) return;
    if (view.code === "diario") drawJournal();
    else if (view.code === "mayor") drawLedger();
    else drawBalance();
  }

  // ---- Libro Diario
  function drawJournal() {
    const entries = state.data.data ?? [];
    const s = journalSummary(entries);
    const closed = state.periodStatus === "CLOSED";
    put(summary,
      h("div", { class: "purchase-stats", role: "group", "aria-label": `Resumen de ${monthLabel(state.period)}` },
        stat(String(s.count), s.count === 1 ? "asiento" : "asientos"),
        stat(String(s.posted), "contabilizados", "ok"),
        stat(String(s.unposted), "por contabilizar", s.unposted ? "pending" : ""),
        stat(formatAmount(s.debit), "Debe contabilizado"),
        stat(formatAmount(s.credit), "Haber contabilizado")),
      s.unposted ? h("div", { class: "notice warn" },
        `${s.unposted} asiento${s.unposted === 1 ? "" : "s"} sin contabilizar: no se suma${s.unposted === 1 ? "" : "n"} en el Mayor ni en el Balance, y el ejercicio no puede cerrarse mientras existan.`) : null,
      closed ? h("div", { class: "notice info" }, `El período ${monthLabel(state.period)} está cerrado: no admite asientos nuevos ni contabilizar borradores. Para corregirlo hay que reabrirlo en Cierre mensual.`) : null);

    if (!entries.length) {
      status.textContent = "";
      put(body, h("div", { class: "empty-state" },
        h("p", {}, `No hay asientos en ${monthLabel(state.period)}.`),
        canWrite && !closed ? h("p", {}, h("a", { href: href("diario/nuevo") }, "Registrar el primero")) : null));
      return;
    }
    const shown = filterEntries(entries, { search: state.search, status: state.status });
    status.textContent = shown.length === entries.length
      ? `${entries.length} asiento${entries.length === 1 ? "" : "s"}. Abre uno para ver sus cuentas.`
      : `${shown.length} de ${entries.length} asientos con ese filtro.`;
    if (!shown.length) { put(body, h("div", { class: "empty-state" }, h("p", {}, "Ningún asiento coincide."))); return; }

    put(body,
      h("div", { class: "books-entries-head", "aria-hidden": "true" },
        h("span", {}, "N.º"), h("span", {}, "Fecha"), h("span", {}, "Glosa"), h("span", {}, "Estado"), h("span", { class: "num" }, "Importe")),
      h("ul", { class: "books-entries", "aria-label": "Asientos del período" }, shown.map((entry) => h("li", {}, entryItem(entry, closed)))));
  }

  function entryItem(entry, closed) {
    const st = entryStatus(entry.status);
    const actionError = h("p", { class: "field-error", role: "alert", hidden: true });
    let action = null;
    if (!isPosted(entry) && canWrite && !closed) {
      action = h("button", { type: "button", class: "btn primary small-btn" }, "Contabilizar");
      action.addEventListener("click", async () => {
        if (!window.confirm(`¿Contabilizar el asiento N.º ${entry.entryNumber}?\n\nPasará al Mayor y al Balance del período. Un asiento contabilizado no se edita ni se borra: se corrige con otro asiento.`)) return;
        action.disabled = true;
        actionError.hidden = true;
        try {
          await api(`${base}/journal-entries/${encodeURIComponent(entry.id)}/post`, { method: "POST" });
          if (isCurrent()) load();
        } catch (failure) {
          actionError.textContent = failure.message;
          actionError.hidden = false;
          action.disabled = false;
        }
      });
    }
    return h("details", { class: "books-entry" },
      h("summary", {},
        h("span", { class: "mono strong" }, String(entry.entryNumber)),
        h("span", { class: "nowrap" }, formatDate(entry.entryDate)),
        h("span", { class: "books-entry-glosa" }, entry.glosa),
        h("span", {}, h("span", { class: `pill ${st.tone}` }, st.label)),
        h("span", { class: "num mono" }, formatAmount(entry.totalDebit))),
      h("div", { class: "books-entry-body" },
        entry.originDocument ? h("p", { class: "small" }, "Documento: ", h("span", { class: "mono" }, entry.originDocument.fullNumber),
          entry.originDocument.entityName ? ` · ${entry.originDocument.entityName}` : "") : null,
        entry.currency && entry.currency !== "PEN" ? h("p", { class: "small muted" }, `Moneda ${entry.currency}, tipo de cambio ${entry.exchangeRate ?? "—"}.`) : null,
        linesTable(entry),
        action || !actionError.hidden ? h("div", { class: "form-actions" }, action) : null,
        actionError));
  }

  function linesTable(entry) {
    return h("div", { class: "table-scroll" },
      h("table", { class: "data-table books-table" },
        h("caption", { class: "visually-hidden" }, `Cuentas del asiento ${entry.entryNumber}`),
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Cuenta"), h("th", { scope: "col" }, "Denominación"), h("th", { scope: "col" }, "Glosa / documento"),
          h("th", { scope: "col", class: "num" }, "Debe"), h("th", { scope: "col", class: "num" }, "Haber"))),
        h("tbody", {}, entry.lines.map((line) => h("tr", {},
          h("td", { class: "mono" }, line.accountCode),
          h("td", {}, line.accountName),
          h("td", { class: "small" }, [line.glosa, line.referenceDoc].filter(Boolean).join(" · ") || "—"),
          h("td", { class: "num mono" }, formatAmount(line.debit, { blankZero: true })),
          h("td", { class: "num mono" }, formatAmount(line.credit, { blankZero: true }))))),
        h("tfoot", {}, h("tr", {}, h("th", { scope: "row", colspan: "3" }, "Totales"),
          h("td", { class: "num mono strong" }, formatAmount(entry.totalDebit)), h("td", { class: "num mono strong" }, formatAmount(entry.totalCredit))))));
  }

  // ---- Libro Mayor
  function drawLedger() {
    const ledger = state.data;
    put(summary, h("div", { class: "purchase-stats", role: "group", "aria-label": `Resumen de ${monthLabel(state.period)}` },
      stat(String(ledger.accounts.length), ledger.accounts.length === 1 ? "cuenta con movimiento" : "cuentas con movimiento"),
      stat(formatAmount(ledger.totalDebit), "Debe"),
      stat(formatAmount(ledger.totalCredit), "Haber")));
    if (!ledger.accounts.length) {
      status.textContent = "";
      put(body, emptyBooks());
      return;
    }
    const accounts = filterAccounts(ledger.accounts, state.search);
    status.textContent = accounts.length === ledger.accounts.length
      ? "Abre una cuenta para ver sus movimientos y el saldo acumulado (D deudor, A acreedor)."
      : `${accounts.length} de ${ledger.accounts.length} cuentas con esa búsqueda.`;
    if (!accounts.length) { put(body, h("div", { class: "empty-state" }, h("p", {}, "Ninguna cuenta coincide."))); return; }
    put(body, h("ul", { class: "books-accounts", "aria-label": "Cuentas del Mayor" }, accounts.map((account) => h("li", {},
      h("details", { class: "books-account" },
        h("summary", {},
          h("span", { class: "mono strong" }, account.accountCode),
          h("span", {}, account.accountName),
          h("span", { class: "num mono", title: "Debe" }, formatAmount(account.totalDebit)),
          h("span", { class: "num mono", title: "Haber" }, formatAmount(account.totalCredit)),
          h("span", { class: "num mono strong", title: "Saldo" }, account.debtorBalance !== "0.00" ? `${formatAmount(account.debtorBalance)} D` : account.creditorBalance !== "0.00" ? `${formatAmount(account.creditorBalance)} A` : "0.00")),
        h("div", { class: "table-scroll" },
          h("table", { class: "data-table books-table" },
            h("caption", { class: "visually-hidden" }, `Movimientos de la cuenta ${account.accountCode}`),
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Asiento"), h("th", { scope: "col" }, "Fecha"), h("th", { scope: "col" }, "Glosa"),
              h("th", { scope: "col", class: "num" }, "Debe"), h("th", { scope: "col", class: "num" }, "Haber"), h("th", { scope: "col", class: "num" }, "Saldo"))),
            h("tbody", {}, account.movements.map((m) => h("tr", {},
              h("td", { class: "mono" }, String(m.entryNumber)),
              h("td", { class: "nowrap" }, formatDate(m.entryDate)),
              h("td", {}, m.glosa),
              h("td", { class: "num mono" }, formatAmount(m.debit, { blankZero: true })),
              h("td", { class: "num mono" }, formatAmount(m.credit, { blankZero: true })),
              h("td", { class: "num mono" }, balanceLabel(m.runningBalance))))))))))));
  }

  // ---- Balance de Comprobación
  function drawBalance() {
    const tb = state.data;
    put(summary,
      h("div", { class: "purchase-stats", role: "group", "aria-label": `Resumen de ${monthLabel(state.period)}` },
        stat(String(tb.rows.length), tb.rows.length === 1 ? "cuenta" : "cuentas"),
        stat(formatAmount(tb.totalDebitSum), "Sumas Debe"),
        stat(formatAmount(tb.totalCreditSum), "Sumas Haber"),
        stat(tb.isBalanced ? "Cuadra" : "No cuadra", "partida doble", tb.isBalanced ? "ok" : "error")),
      tb.rows.length && !tb.isBalanced ? h("div", { class: "notice error", role: "alert" }, "Las sumas del Debe y el Haber no coinciden: revisa los asientos del período antes de cerrarlo.") : null);
    if (!tb.rows.length) { status.textContent = ""; put(body, emptyBooks()); return; }
    const rows = filterAccounts(tb.rows, state.search);
    const filtered = rows.length !== tb.rows.length;
    status.textContent = filtered ? `${rows.length} de ${tb.rows.length} cuentas; los totales son del balance completo.` : "Solo asientos contabilizados del período.";
    put(body, h("div", { class: "table-scroll" },
      h("table", { class: "data-table books-table books-balance" },
        h("caption", { class: "visually-hidden" }, `Balance de Comprobación de ${monthLabel(state.period)}`),
        h("thead", {},
          h("tr", {}, h("th", { scope: "col", rowspan: "2" }, "Cuenta"), h("th", { scope: "col", rowspan: "2" }, "Denominación"),
            h("th", { scope: "colgroup", colspan: "2", class: "num" }, "Sumas"), h("th", { scope: "colgroup", colspan: "2", class: "num" }, "Saldos")),
          h("tr", {}, h("th", { scope: "col", class: "num" }, "Debe"), h("th", { scope: "col", class: "num" }, "Haber"),
            h("th", { scope: "col", class: "num" }, "Deudor"), h("th", { scope: "col", class: "num" }, "Acreedor"))),
        h("tbody", {}, rows.map((r) => h("tr", {},
          h("td", { class: "mono" }, r.accountCode), h("td", {}, r.accountName),
          h("td", { class: "num mono" }, formatAmount(r.debitSum, { blankZero: true })), h("td", { class: "num mono" }, formatAmount(r.creditSum, { blankZero: true })),
          h("td", { class: "num mono" }, formatAmount(r.debtorBalance, { blankZero: true })), h("td", { class: "num mono" }, formatAmount(r.creditorBalance, { blankZero: true }))))),
        h("tfoot", {}, h("tr", {}, h("th", { scope: "row", colspan: "2" }, "Totales"),
          h("td", { class: "num mono strong" }, formatAmount(tb.totalDebitSum)), h("td", { class: "num mono strong" }, formatAmount(tb.totalCreditSum)),
          h("td", { class: "num mono strong" }, formatAmount(tb.totalDebtorBalance)), h("td", { class: "num mono strong" }, formatAmount(tb.totalCreditorBalance)))))));
  }

  function emptyBooks() {
    return h("div", { class: "empty-state" },
      h("p", {}, `No hay asientos contabilizados en ${monthLabel(state.period)}.`),
      h("p", { class: "small" }, h("a", { href: href("diario") }, "Revisa el Libro Diario"), ": los borradores y pendientes no se suman aquí."));
  }

  // ---- Registrar asiento manual
  function renderNewEntry() {
    let catalog = [];
    const form = emptyEntry(state.period, todayLima());
    let touched = false;
    let dirty = false;
    let confirming = false;
    let periodSeq = 0;
    const setDirty = () => {
      const now = isEntryDirty(form);
      if (now !== dirty) { dirty = now; onDirtyChange(dirty); }
    };

    const periodInput = h("input", { type: "month", id: "entry-period", value: form.accountingPeriod, required: true });
    const dateInput = h("input", { type: "date", id: "entry-date", value: form.entryDate, required: true });
    const glosaInput = h("textarea", { id: "entry-glosa", rows: "2", maxlength: "500", placeholder: "Ej.: Provisión de alquiler de local de marzo" });
    const postInput = h("input", { type: "radio", name: "entry-mode", id: "entry-post", value: "POSTED", checked: true });
    const draftInput = h("input", { type: "radio", name: "entry-mode", id: "entry-draft", value: "DRAFT" });
    const periodStatus = h("p", { class: "small", "aria-live": "polite" });
    const datalist = h("datalist", { id: "pcge-accounts" });
    const lines = h("div", { class: "books-lines" });
    const totals = h("div", { class: "books-totals", "aria-live": "polite" });
    const formError = h("div", { role: "alert" });
    const submit = h("button", { type: "submit", class: "btn primary" }, "Revisar y registrar");
    const confirmBox = h("div", { "aria-live": "polite" });
    const fieldError = (id) => h("p", { class: "field-error", id, hidden: true });
    const errs = { accountingPeriod: fieldError("err-period"), entryDate: fieldError("err-date"), glosa: fieldError("err-glosa") };

    periodInput.addEventListener("change", () => {
      if (!periodInput.value) return;
      form.accountingPeriod = periodInput.value;
      if (!form.entryDate.startsWith(`${form.accountingPeriod}-`)) { form.entryDate = emptyEntry(form.accountingPeriod, todayLima()).entryDate; dateInput.value = form.entryDate; }
      dateInput.min = `${form.accountingPeriod}-01`;
      dateInput.max = emptyEntry(form.accountingPeriod, `${form.accountingPeriod}-31`).entryDate;
      memory.period = form.accountingPeriod;
      checkPeriod();
      refresh();
    });
    dateInput.addEventListener("input", () => { form.entryDate = dateInput.value; refresh(); });
    glosaInput.addEventListener("input", () => { form.glosa = glosaInput.value; setDirty(); refresh(); });
    for (const radio of [postInput, draftInput]) radio.addEventListener("change", () => { form.post = postInput.checked; refresh(); });
    const addLine = h("button", { type: "button", class: "btn ghost small-btn" }, "Agregar línea");
    addLine.addEventListener("click", () => { form.lines.push(emptyLine()); drawLines(); lines.querySelector(".books-line:last-child input")?.focus(); });

    const formNode = h("form", { class: "books-entry-form", novalidate: true, on: { submit: (event) => { event.preventDefault(); review(); } } },
      h("div", { class: "field-grid" },
        h("div", { class: "field" }, h("label", { for: "entry-period" }, "Período"), periodInput, errs.accountingPeriod, periodStatus),
        h("div", { class: "field" }, h("label", { for: "entry-date" }, "Fecha"), dateInput, errs.entryDate)),
      h("div", { class: "field" }, h("label", { for: "entry-glosa" }, "Glosa del asiento"), glosaInput, errs.glosa),
      h("fieldset", { class: "books-lines-set" },
        h("legend", {}, "Cuentas (importes en soles)"),
        h("p", { class: "muted small" }, "Escribe el código PCGE o busca por nombre. Cada línea va al Debe o al Haber."),
        lines, datalist,
        h("div", { class: "form-actions" }, addLine)),
      totals,
      h("fieldset", { class: "radio-row" },
        h("legend", {}, "Al registrar"),
        h("label", { for: "entry-post" }, postInput, " Contabilizar (entra al Mayor y al Balance)"),
        h("label", { for: "entry-draft" }, draftInput, " Guardar como borrador (se contabiliza después)")),
      formError,
      h("div", { class: "form-actions" }, submit, h("a", { class: "btn ghost", href: href("diario") }, "Cancelar")),
      confirmBox);

    put(holder,
      h("section", { class: "card" },
        h("p", { class: "breadcrumb small" }, h("a", { href: href("diario") }, "Libro Diario"), " › Registrar asiento"),
        h("h2", {}, "Registrar asiento manual"),
        h("p", { class: "muted" }, "El número de asiento lo asigna el sistema. Un asiento contabilizado no se edita ni se borra: se corrige con otro asiento."),
        formNode));

    drawLines();
    checkPeriod();
    api(`${base}/accounting/accounts`).then((res) => {
      if (!isCurrent()) return;
      catalog = res.data ?? [];
      put(datalist, catalog.filter((a) => a.isMoveable).map((a) => h("option", { value: a.code }, `${a.code} ${a.name}`)));
      drawLines();
    }).catch(() => {
      put(formError, h("div", { class: "notice warn" }, "No se pudo cargar el catálogo PCGE: escribe el código y la denominación de cada cuenta."));
    });

    async function checkPeriod() {
      const mine = ++periodSeq;
      periodStatus.textContent = "";
      try {
        const record = await api(`${base}/periods/${form.accountingPeriod}`);
        if (!isCurrent() || mine !== periodSeq) return;
        const closed = record.status === "CLOSED";
        periodStatus.className = closed ? "small error-text" : "small muted";
        periodStatus.textContent = closed ? "Período cerrado: no admite asientos." : "Período abierto.";
        submit.disabled = closed;
      } catch { /* el servidor lo validará al registrar */ }
    }

    function drawLines() {
      put(lines, form.lines.map((line, index) => lineRow(line, index)));
      refresh();
    }

    function lineRow(line, index) {
      const n = index + 1;
      const id = (name) => `line-${index}-${name}`;
      const account = h("input", { id: id("account"), class: "mono", inputmode: "numeric", list: "pcge-accounts", autocomplete: "off", value: line.accountCode, "aria-describedby": id("account-help") });
      const name = h("input", { id: id("name"), value: line.accountName, maxlength: "200" });
      const help = h("p", { class: "field-help small", id: id("account-help") });
      const glosa = h("input", { id: id("glosa"), value: line.glosa, maxlength: "200", placeholder: "Opcional" });
      const ref = h("input", { id: id("ref"), value: line.referenceDoc, maxlength: "60", placeholder: "Opcional, ej. F001-77" });
      const debit = h("input", { id: id("debit"), class: "mono num", inputmode: "decimal", value: line.debit, placeholder: "0.00" });
      const credit = h("input", { id: id("credit"), class: "mono num", inputmode: "decimal", value: line.credit, placeholder: "0.00" });
      const remove = h("button", { type: "button", class: "btn ghost small-btn danger", "aria-label": `Quitar línea ${n}`, disabled: form.lines.length <= 2 }, "Quitar");
      const error = h("p", { class: "field-error", id: id("error"), hidden: true });
      const showName = () => {
        const found = findAccount(catalog, account.value);
        name.readOnly = Boolean(found);
        if (found) name.value = found.name;
        help.textContent = !account.value.trim() ? "" : found
          ? (found.isMoveable ? "" : "Agrupa cuentas: usa una subcuenta o divisionaria.")
          : catalog.length ? "No está en el catálogo inicial: escribe la denominación." : "";
      };
      account.addEventListener("input", () => { line.accountCode = account.value.trim(); showName(); if (name.readOnly) line.accountName = ""; setDirty(); refresh(); });
      name.addEventListener("input", () => { line.accountName = name.value; setDirty(); refresh(); });
      glosa.addEventListener("input", () => { line.glosa = glosa.value; setDirty(); });
      ref.addEventListener("input", () => { line.referenceDoc = ref.value; setDirty(); });
      debit.addEventListener("input", () => { line.debit = debit.value; if (debit.value.trim()) { line.credit = ""; credit.value = ""; } setDirty(); refresh(); });
      credit.addEventListener("input", () => { line.credit = credit.value; if (credit.value.trim()) { line.debit = ""; debit.value = ""; } setDirty(); refresh(); });
      remove.addEventListener("click", () => { form.lines.splice(index, 1); setDirty(); drawLines(); });
      showName();
      return h("div", { class: "books-line", role: "group", "aria-label": `Línea ${n}`, dataset: { index: String(index) } },
        h("span", { class: "books-line-n", "aria-hidden": "true" }, String(n)),
        h("div", { class: "field books-line-account" }, h("label", { for: id("account") }, "Cuenta"), account),
        h("div", { class: "field books-line-name" }, h("label", { for: id("name") }, "Denominación"), name, help),
        h("div", { class: "field books-line-glosa" }, h("label", { for: id("glosa") }, "Glosa de la línea"), glosa),
        h("div", { class: "field books-line-ref" }, h("label", { for: id("ref") }, "Documento"), ref),
        h("div", { class: "field books-line-debit" }, h("label", { for: id("debit") }, "Debe"), debit),
        h("div", { class: "field books-line-credit" }, h("label", { for: id("credit") }, "Haber"), credit),
        h("div", { class: "books-line-remove" }, remove),
        error);
    }

    function refresh() {
      const result = validateEntry(form, catalog);
      const t = result.totals;
      const diff = t.difference;
      put(totals,
        h("dl", { class: "books-totals-list" },
          h("div", {}, h("dt", {}, "Debe"), h("dd", { class: "mono" }, formatAmount(fromCents(t.debit)))),
          h("div", {}, h("dt", {}, "Haber"), h("dd", { class: "mono" }, formatAmount(fromCents(t.credit)))),
          h("div", { class: diff === 0 && t.debit > 0 ? "ok-text" : "warn-text" }, h("dt", {}, "Diferencia"),
            h("dd", { class: "mono" }, diff === 0 ? (t.debit > 0 ? "Cuadra" : "0.00") : `${formatAmount(fromCents(Math.abs(diff)))} ${diff > 0 ? "falta al Haber" : "falta al Debe"}`))));
      submit.textContent = form.post ? "Revisar y contabilizar" : "Revisar y guardar borrador";
      if (confirming) { confirming = false; put(confirmBox); }
      if (touched) showErrors(result);
      return result;
    }

    function showErrors(result) {
      for (const [key, node] of Object.entries(errs)) {
        node.textContent = result.errors[key] ?? "";
        node.hidden = !result.errors[key];
      }
      lines.querySelectorAll(".books-line").forEach((row, index) => {
        const e = result.lineErrors[index] ?? {};
        const messages = [e.accountCode, e.accountName, e.debit, e.credit].filter(Boolean);
        const node = row.querySelector(".field-error");
        node.textContent = messages.join(" ");
        node.hidden = messages.length === 0;
        for (const [key, suffix] of [["accountCode", "account"], ["accountName", "name"], ["debit", "debit"], ["credit", "credit"]]) {
          const input = row.querySelector(`#line-${index}-${suffix}`);
          if (e[key]) { input.setAttribute("aria-invalid", "true"); input.setAttribute("aria-errormessage", `line-${index}-error`); }
          else { input.removeAttribute("aria-invalid"); input.removeAttribute("aria-errormessage"); }
        }
      });
      put(formError,
        result.errors.lines ? h("div", { class: "notice error" }, result.errors.lines) : null,
        result.notes.length ? h("div", { class: "notice info" }, result.notes.join(" ")) : null);
    }

    function review() {
      touched = true;
      const result = refresh();
      if (!result.ok) {
        formNode.querySelector("[aria-invalid='true'], .field-error:not([hidden])")?.closest(".field, .books-line")?.querySelector("input, textarea")?.focus();
        return;
      }
      const payload = entryBody(form, catalog);
      const confirm = h("button", { type: "button", class: "btn primary" }, form.post ? "Contabilizar asiento" : "Guardar borrador");
      const back = h("button", { type: "button", class: "btn ghost" }, "Volver a editar");
      const error = h("p", { class: "field-error", role: "alert", hidden: true });
      back.addEventListener("click", () => { confirming = false; put(confirmBox); submit.focus(); });
      confirm.addEventListener("click", async () => {
        confirm.disabled = true;
        back.disabled = true;
        error.hidden = true;
        try {
          const saved = await api(`${base}/journal-entries`, { method: "POST", body: payload });
          if (!isCurrent()) return;
          onDirtyChange(false);
          dirty = false;
          memory.period = saved.accountingPeriod;
          memory.flash = `Asiento N.º ${saved.entryNumber} ${isPosted(saved) ? "contabilizado" : "guardado como borrador"}.`;
          location.hash = href("diario");
        } catch (failure) {
          error.textContent = failure.message;
          error.hidden = false;
          confirm.disabled = false;
          back.disabled = false;
        }
      });
      confirming = true;
      put(confirmBox, h("div", { class: "preview-card books-confirm", role: "region", "aria-label": "Confirmar asiento" },
        h("h3", {}, form.post ? "¿Contabilizar este asiento?" : "¿Guardar como borrador?"),
        h("p", {}, `${formatDate(payload.entryDate)} · ${monthLabel(payload.accountingPeriod)} · ${payload.lines.length} líneas · ${formatAmount(fromCents(result.totals.debit))} al Debe y al Haber.`),
        h("p", { class: "small muted" }, form.post
          ? "Entrará al Mayor y al Balance. No podrás editarlo ni borrarlo; si te equivocas, registra un asiento de ajuste."
          : "No se sumará en el Mayor ni en el Balance hasta contabilizarlo. Mientras exista, no se podrá cerrar el ejercicio."),
        h("div", { class: "form-actions" }, confirm, back),
        error));
      confirm.focus();
    }
  }
}

const VIEW_NOTES = {
  diario: "Asientos del período en orden, con su estado. Los borradores y pendientes se ven aquí pero no suman en el Mayor ni en el Balance.",
  mayor: "Movimientos contabilizados por cuenta, con su saldo acumulado.",
  balance: "Sumas y saldos de cada cuenta con lo contabilizado del período.",
};

const memory = { period: null, flash: null };

/** Abre los libros en ese período (p. ej. desde Cierre mensual para contabilizar borradores). */
export function rememberBooksPeriod(period) {
  memory.period = period;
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
