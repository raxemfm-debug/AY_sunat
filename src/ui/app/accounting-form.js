/**
 * Reglas de Contabilidad › Libros contables: vistas, estado de cada asiento, búsqueda, importes
 * en céntimos (sin errores de coma flotante), validación del asiento manual y cuerpo para la API.
 * Las mismas reglas que la API: partida doble, fecha dentro del período y cuentas PCGE numéricas.
 */

export const VIEWS = [
  { code: "diario", label: "Libro Diario", csv: "journal", file: "libro-diario" },
  { code: "mayor", label: "Libro Mayor", csv: "general-ledger", file: "libro-mayor" },
  { code: "balance", label: "Balance de Comprobación", csv: "trial-balance", file: "balance-comprobacion" },
];

/** Subrutas: "" o diario, diario/nuevo, mayor, balance. Devuelve null si no existe. */
export function parseRoute(rest) {
  const parts = rest ? rest.toLowerCase().split("/").filter(Boolean) : [];
  if (parts.length === 0) return { view: "diario", isNew: false };
  const view = VIEWS.find((v) => v.code === parts[0]);
  if (!view) return null;
  if (parts.length === 1) return { view: view.code, isNew: false };
  if (parts.length === 2 && view.code === "diario" && parts[1] === "nuevo") return { view: "diario", isNew: true };
  return null;
}

const STATUS = {
  POSTED: { label: "Contabilizado", tone: "ok" },
  PENDING: { label: "Pendiente", tone: "pending" },
  DRAFT: { label: "Borrador", tone: "neutral" },
};
export const entryStatus = (status) => STATUS[status ?? "POSTED"] ?? { label: status, tone: "neutral" };
export const isPosted = (entry) => (entry.status ?? "POSTED") === "POSTED";

// ---- Importes

const AMOUNT = /^\d{1,13}(\.\d{1,2})?$/;

/** "1180.5" → 118050. Vacío → 0. Texto inválido → NaN. Acepta separador de miles con coma. */
export function toCents(value) {
  const text = String(value ?? "").trim().replace(/,/g, "");
  if (!text) return 0;
  if (!AMOUNT.test(text)) return Number.NaN;
  const [units, decimals = ""] = text.split(".");
  return Number(units) * 100 + Number(decimals.padEnd(2, "0"));
}

/** 118050 → "1180.50"; negativos con signo. */
export function fromCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

const NUMBER = new Intl.NumberFormat("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Importe contable sin símbolo: 1,180.00. Cero se muestra vacío si blankZero. */
export function formatAmount(value, { blankZero = false } = {}) {
  const n = Number(value ?? 0);
  if (blankZero && n === 0) return "";
  return NUMBER.format(n);
}

/** Saldo acumulado del Mayor: positivo es deudor (D), negativo acreedor (A). */
export function balanceLabel(value) {
  const n = Number(value ?? 0);
  if (n === 0) return "0.00";
  return `${NUMBER.format(Math.abs(n))} ${n > 0 ? "D" : "A"}`;
}

// ---- Diario

/** Totales del período: cuántos asientos hay y cuánto suman los contabilizados. */
export function journalSummary(entries) {
  let debit = 0;
  let credit = 0;
  let posted = 0;
  for (const entry of entries) {
    if (!isPosted(entry)) continue;
    posted += 1;
    debit += toCents(entry.totalDebit);
    credit += toCents(entry.totalCredit);
  }
  return { count: entries.length, posted, unposted: entries.length - posted, debit: fromCents(debit), credit: fromCents(credit) };
}

/** Busca por número de asiento, glosa, cuenta, denominación o documento; filtra por estado. */
export function filterEntries(entries, { search = "", status = "" } = {}) {
  const q = search.trim().toLowerCase();
  return entries.filter((entry) => {
    if (status === "POSTED" && !isPosted(entry)) return false;
    if (status === "UNPOSTED" && isPosted(entry)) return false;
    if (!q) return true;
    const haystack = [
      String(entry.entryNumber), entry.glosa, entry.originDocument?.fullNumber, entry.originDocument?.entityName,
      ...entry.lines.flatMap((l) => [l.accountCode, l.accountName, l.glosa, l.referenceDoc]),
    ].filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(q);
  });
}

/** Busca cuentas del Mayor o del Balance por código o denominación. Un código busca por prefijo. */
export function filterAccounts(accounts, search = "") {
  const q = search.trim().toLowerCase();
  if (!q) return accounts;
  const code = (a) => a.accountCode ?? a.code;
  const name = (a) => a.accountName ?? a.name;
  if (/^\d+$/.test(q)) return accounts.filter((a) => code(a).startsWith(q));
  return accounts.filter((a) => name(a).toLowerCase().includes(q));
}

// ---- Asiento manual

export const emptyLine = () => ({ accountCode: "", accountName: "", glosa: "", referenceDoc: "", debit: "", credit: "" });

/** Fecha por defecto: hoy si cae en el período; si no, el último día del período. */
export function defaultEntryDate(period, today) {
  if (today.startsWith(`${period}-`)) return today;
  const [year, month] = period.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, "0")}`;
}

export function emptyEntry(period, today) {
  return { accountingPeriod: period, entryDate: defaultEntryDate(period, today), glosa: "", post: true, lines: [emptyLine(), emptyLine()] };
}

const lineIsBlank = (l) => !l.accountCode.trim() && !l.accountName.trim() && !l.glosa.trim() && !l.referenceDoc.trim() && !String(l.debit).trim() && !String(l.credit).trim();

/** Debe, Haber y diferencia en céntimos de las líneas con importes válidos. */
export function entryTotals(lines) {
  let debit = 0;
  let credit = 0;
  for (const line of lines) {
    const d = toCents(line.debit);
    const c = toCents(line.credit);
    if (Number.isFinite(d)) debit += d;
    if (Number.isFinite(c)) credit += c;
  }
  return { debit, credit, difference: debit - credit };
}

/** Busca una cuenta del catálogo por código exacto. */
export const findAccount = (catalog, code) => catalog.find((a) => a.code === String(code ?? "").trim());

/**
 * Revisa el asiento antes de enviarlo.
 * @returns {{ errors: Record<string,string>, lineErrors: Array<Record<string,string>>, notes: string[], ok: boolean }}
 */
export function validateEntry(form, catalog) {
  const errors = {};
  const notes = [];
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(form.accountingPeriod)) errors.accountingPeriod = "Elige el período.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.entryDate)) errors.entryDate = "Indica la fecha del asiento.";
  else if (!errors.accountingPeriod && form.entryDate.slice(0, 7) !== form.accountingPeriod) errors.entryDate = "La fecha debe estar dentro del período del asiento.";
  const glosa = form.glosa.trim();
  if (!glosa) errors.glosa = "Explica la operación (glosa).";
  else if (glosa.length > 500) errors.glosa = "Máximo 500 caracteres.";

  const lineErrors = form.lines.map((line) => {
    if (lineIsBlank(line)) return {};
    const e = {};
    const code = line.accountCode.trim();
    if (!code) e.accountCode = "Indica la cuenta.";
    else if (!/^\d{2,12}$/.test(code)) e.accountCode = "Solo números (2 a 12 dígitos).";
    else {
      const account = findAccount(catalog, code);
      if (account && !account.isMoveable) e.accountCode = `${code} agrupa cuentas y no admite movimiento: usa una subcuenta o divisionaria.`;
      if (!account && !line.accountName.trim()) e.accountName = "No está en el catálogo inicial: escribe su denominación.";
    }
    const d = toCents(line.debit);
    const c = toCents(line.credit);
    if (Number.isNaN(d)) e.debit = "Importe inválido (hasta 2 decimales).";
    if (Number.isNaN(c)) e.credit = "Importe inválido (hasta 2 decimales).";
    if (!e.debit && !e.credit) {
      if (d > 0 && c > 0) e.credit = "Una línea va al Debe o al Haber, no a ambos.";
      else if (d === 0 && c === 0) e.debit = "Indica un importe al Debe o al Haber.";
    }
    return e;
  });

  const used = form.lines.filter((l) => !lineIsBlank(l));
  if (used.length < 2) errors.lines = "Un asiento necesita al menos dos líneas.";
  const totals = entryTotals(used);
  const lineProblems = lineErrors.some((e) => Object.keys(e).length > 0);
  if (!errors.lines && !lineProblems) {
    if (totals.difference !== 0) errors.lines = `El asiento no cuadra: diferencia de ${formatAmount(fromCents(Math.abs(totals.difference)) )} al ${totals.difference > 0 ? "Haber" : "Debe"}.`;
    else if (totals.debit === 0) errors.lines = "El asiento no tiene importes.";
  }
  if (used.some((l) => /^\d{2,12}$/.test(l.accountCode.trim()) && !findAccount(catalog, l.accountCode))) {
    notes.push("Hay cuentas que no están en el catálogo inicial: revisa que el código exista en tu plan de cuentas.");
  }
  const ok = Object.keys(errors).length === 0 && !lineProblems;
  return { errors, lineErrors, notes, ok, totals };
}

/** Cuerpo de POST /journal-entries. Las líneas vacías no viajan; la denominación solo si no está en el catálogo. */
export function entryBody(form, catalog) {
  return {
    accountingPeriod: form.accountingPeriod,
    entryDate: form.entryDate,
    glosa: form.glosa.trim(),
    currency: "PEN",
    status: form.post ? "POSTED" : "DRAFT",
    originDocument: undefined,
    lines: form.lines.filter((l) => !lineIsBlank(l)).map((l) => {
      const code = l.accountCode.trim();
      const d = toCents(l.debit);
      const c = toCents(l.credit);
      const body = { accountCode: code };
      if (!findAccount(catalog, code) && l.accountName.trim()) body.accountName = l.accountName.trim();
      if (d > 0) body.debit = fromCents(d);
      if (c > 0) body.credit = fromCents(c);
      if (l.glosa.trim()) body.glosa = l.glosa.trim();
      if (l.referenceDoc.trim()) body.referenceDoc = l.referenceDoc.trim();
      return body;
    }),
  };
}

/** ¿El formulario tiene algo escrito? (para avisar antes de salir). */
export const isEntryDirty = (form) => Boolean(form.glosa.trim()) || form.lines.some((l) => !lineIsBlank(l));
