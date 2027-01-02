/**
 * Reglas de Contabilidad › Cierre mensual, sin DOM: ruta con el mes, años del selector,
 * estado de cada mes, revisión previa, si se puede cerrar, notas, motivo y cuerpo del cierre.
 */

const MONTHS = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Setiembre", "Octubre", "Noviembre", "Diciembre"];
const PERIOD = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const NOTES_MAX = 1000;
export const REASON_MIN = 5;
export const REASON_MAX = 1000;

/** "" → mes actual (period null); "2026-03" → ese mes; cualquier otra cosa → null (no existe). */
export function parseRoute(rest) {
  const value = String(rest ?? "").replace(/^\/+|\/+$/g, "");
  if (!value) return { period: null };
  const match = PERIOD.exec(value);
  if (!match || Number(match[1]) < 2000 || Number(match[1]) > 2100) return null;
  return { period: value };
}

export const isPeriod = (value) => PERIOD.test(String(value ?? ""));

/** "Marzo de 2026" o, sin año, "Marzo". */
export function monthName(period, { withYear = true } = {}) {
  const match = PERIOD.exec(String(period ?? ""));
  if (!match) return String(period ?? "");
  const name = MONTHS[Number(match[2]) - 1];
  return withYear ? `${name} de ${match[1]}` : name;
}

/** Igual que monthName pero en minúscula, para usar dentro de una frase: «cerrar marzo de 2026». */
export const monthPhrase = (period) => monthName(period).toLowerCase();

/** Años del selector: de tres atrás a uno adelante del actual, más el elegido si queda fuera. Recientes primero. */
export function yearOptions(currentYear, selectedYear) {
  const years = new Set();
  for (let y = currentYear + 1; y >= currentYear - 3; y--) years.add(y);
  if (Number.isInteger(selectedYear)) years.add(selectedYear);
  return [...years].sort((a, b) => b - a);
}

/** Estado de un mes en la cuadrícula. */
export function monthState(summary) {
  if (summary.status === "CLOSED") return { label: "Cerrado", tone: "ok" };
  if (summary.pendingEntries > 0) return { label: "Por contabilizar", tone: "pending" };
  if (summary.totalEntries > 0) return { label: "Abierto", tone: "neutral" };
  return { label: "Sin asientos", tone: "muted" };
}

/** Texto corto bajo el estado: «3 asientos · 1 por contabilizar». */
export function monthDetail(summary) {
  if (!summary.totalEntries) return "—";
  const entries = `${summary.totalEntries} ${summary.totalEntries === 1 ? "asiento" : "asientos"}`;
  return summary.status !== "CLOSED" && summary.pendingEntries > 0 ? `${entries} · ${summary.pendingEntries} por contabilizar` : entries;
}

/** Totales del ejercicio para las cifras de cabecera. */
export function yearSummary(months) {
  return months.reduce((acc, m) => {
    if (m.status === "CLOSED") acc.closed += 1;
    else if (m.totalEntries > 0) acc.openWithEntries += 1;
    if (m.status !== "CLOSED") acc.pending += m.pendingEntries ?? 0;
    return acc;
  }, { closed: 0, openWithEntries: 0, pending: 0, total: months.length });
}

/** Lista de la revisión previa: cada punto dice si está listo y, si no, por qué. */
export function closingChecklist(check, { allowEmpty = false } = {}) {
  const v = check.validation;
  const pending = v.pendingEntries?.length ?? 0;
  const unbalanced = v.unbalancedEntries?.length ?? 0;
  const items = [
    {
      id: "posted",
      label: "Todos los asientos están contabilizados",
      ok: pending === 0,
      detail: pending === 0 ? "" : `${pending} ${pending === 1 ? "asiento en borrador o pendiente" : "asientos en borrador o pendientes"}: no entran al Mayor ni al Balance y, con el mes cerrado, ya no se podrían contabilizar.`,
    },
    {
      id: "entries",
      label: "Cada asiento cuadra (Debe = Haber)",
      ok: unbalanced === 0,
      detail: unbalanced === 0 ? "" : `Descuadrados: ${v.unbalancedEntries.map((e) => `N.º ${e.entryNumber} (diferencia ${e.difference})`).join(", ")}.`,
    },
    {
      id: "balance",
      label: "El Balance de Comprobación cuadra",
      ok: Boolean(check.trialBalance?.isBalanced),
      detail: check.trialBalance?.isBalanced ? "" : "Las sumas o los saldos del Debe y el Haber no coinciden.",
    },
    {
      id: "notEmpty",
      label: "El mes tiene asientos",
      ok: v.totalEntries > 0 || allowEmpty,
      detail: v.totalEntries > 0 ? "" : allowEmpty ? "Se cerrará vacío, como lo elegiste." : "No hay asientos. Si el mes no tuvo movimiento, marca que quieres cerrarlo vacío.",
    },
  ];
  if (check.fiscalYearClosed) {
    items.push({ id: "year", label: "El ejercicio está abierto", ok: false, detail: "El ejercicio ya está cerrado en Cierre anual: sus meses ya no se cierran ni se reabren." });
  }
  return items;
}

/** Se puede cerrar si el mes está abierto, el ejercicio también y la revisión no tiene errores. */
export function canClose(check) {
  if (!check) return false;
  return check.period?.status !== "CLOSED" && !check.fiscalYearClosed && Boolean(check.validation?.isValid);
}

export function validateNotes(notes) {
  return String(notes ?? "").trim().length > NOTES_MAX ? `Las notas admiten hasta ${NOTES_MAX} caracteres.` : null;
}

export function validateReason(reason) {
  const text = String(reason ?? "").trim();
  if (text.length < REASON_MIN) return `Explica por qué reabres el mes (al menos ${REASON_MIN} caracteres).`;
  if (text.length > REASON_MAX) return `El motivo admite hasta ${REASON_MAX} caracteres.`;
  return null;
}

/** Cuerpo de POST /periods/:period/close. */
export function closeBody({ notes = "", allowEmpty = false } = {}) {
  const body = {};
  const text = String(notes ?? "").trim();
  if (text) body.notes = text;
  if (allowEmpty) body.allowEmptyPeriod = true;
  return body;
}

const DATE_TIME = new Intl.DateTimeFormat("es-PE", { dateStyle: "short", timeStyle: "short", timeZone: "America/Lima" });
/** Fecha y hora de Lima para la auditoría: «30/12/26, 9:31 p. m.». */
export function formatDateTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? String(iso) : DATE_TIME.format(date);
}
