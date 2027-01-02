/**
 * Reglas de Contabilidad › Cierre anual, sin DOM: ruta con el año, resultado del ejercicio,
 * revisión previa a partir de la validación del servidor y cuerpo de la confirmación.
 */
import { monthName } from "./monthly-close-form.js";

/** "" → año actual (year null); "2026" → ese año; cualquier otra cosa → null (no existe). */
export function parseRoute(rest) {
  const value = String(rest ?? "").replace(/^\/+|\/+$/g, "");
  if (!value) return { year: null };
  if (!/^\d{4}$/.test(value) || Number(value) < 2000 || Number(value) > 2100) return null;
  return { year: value };
}

/** Utilidad, pérdida o sin resultado, con el tono de la etiqueta. */
export function resultLabel(resultType) {
  if (resultType === "PROFIT") return { label: "Utilidad", tone: "ok" };
  if (resultType === "LOSS") return { label: "Pérdida", tone: "error" };
  return { label: "Sin resultado", tone: "neutral" };
}

/** Importe sin signo para mostrar junto a «Utilidad» o «Pérdida». */
export const absAmount = (value) => String(value ?? "0").replace(/^-/, "");

// Errores del servidor que la revisión ya explica con su propio punto.
const KNOWN_ERRORS = [/períodos mensuales/i, /pendiente\(s\) de contabilizar/i, /desbalanceado/i, /balance de comprobación anual/i, /no contiene asientos/i, /apertura del ejercicio/i];

/** Lista de la revisión previa: cada punto dice si está listo y, si no, por qué. */
export function annualChecklist(preview) {
  const v = preview.validation;
  const unclosed = v.unclosedPeriods ?? [];
  const pending = v.pendingEntries ?? [];
  const unbalanced = v.unbalancedEntries ?? [];
  const items = [
    {
      id: "months",
      label: "Los meses con asientos están cerrados",
      ok: unclosed.length === 0,
      detail: unclosed.length ? `Faltan cerrar: ${unclosed.map((p) => monthName(p, { withYear: false })).join(", ")}.` : "",
      periods: unclosed,
    },
    {
      id: "posted",
      label: "Todos los asientos están contabilizados",
      ok: pending.length === 0,
      detail: pending.length ? `${pending.length} ${pending.length === 1 ? "asiento en borrador o pendiente" : "asientos en borrador o pendientes"}.` : "",
    },
    {
      id: "entries",
      label: "Cada asiento cuadra (Debe = Haber)",
      ok: unbalanced.length === 0,
      detail: unbalanced.length ? `Descuadrados: ${unbalanced.map((e) => `N.º ${e.entryNumber} (diferencia ${e.difference})`).join(", ")}.` : "",
    },
    {
      id: "balance",
      label: "El Balance de Comprobación anual cuadra",
      ok: Boolean(v.trialBalanceBalanced),
      detail: v.trialBalanceBalanced ? "" : "Las sumas del Debe y el Haber del ejercicio no coinciden.",
    },
    {
      id: "notEmpty",
      label: "El ejercicio tiene asientos",
      ok: v.totalEntries > 0,
      detail: v.totalEntries > 0 ? "" : "No hay asientos registrados en el ejercicio.",
    },
  ];
  const opening = (v.errors ?? []).find((error) => /apertura del ejercicio/i.test(error));
  if (opening) {
    const period = /período (\d{4}-\d{2})/.exec(opening)?.[1];
    items.push({ id: "opening", label: "El mes de la apertura está abierto", ok: false,
      detail: `${period ? monthName(period) : "Enero"} ya está cerrado: reábrelo en Cierre mensual o cierra el ejercicio sin la apertura.`, periods: [] });
  }
  const others = (v.errors ?? []).filter((error) => !KNOWN_ERRORS.some((re) => re.test(error)));
  if (others.length) items.push({ id: "other", label: "Otras validaciones", ok: false, detail: others.join(" ") });
  return items;
}

/** Cuerpo de POST /api/accounting/annual-close/confirm. */
export function confirmBody({ companyId, fiscalYear, revision, notes = "", opening = false }) {
  const body = { companyId, fiscalYear: String(fiscalYear), expectedRevision: revision, generateNextYearOpening: Boolean(opening) };
  const text = String(notes ?? "").trim();
  if (text) body.notes = text;
  return body;
}

/** Título de un asiento sin el prefijo «Asiento N:», que ya se muestra aparte. */
export function entryHeading(title, index) {
  const text = String(title ?? "").replace(/^Asiento\s+\d+\s*:\s*/i, "");
  return { number: index + 1, text };
}

/** Los asientos guardados de un cierre, en el mismo formato que la vista previa. */
export function recordEntries(record) {
  const toView = (entry, isOpening = false) => ({
    title: entry.glosa,
    glosa: entry.glosa,
    entryDate: entry.entryDate,
    accountingPeriod: entry.accountingPeriod,
    entryNumber: entry.entryNumber,
    isOpening,
    lines: entry.lines,
    totalDebit: entry.totalDebit,
    totalCredit: entry.totalCredit,
    isBalanced: entry.isBalanced ?? true,
  });
  return [
    ...(record.closingEntries ?? []).map((entry) => toView(entry)),
    ...(record.nextYearOpeningEntry ? [toView(record.nextYearOpeningEntry, true)] : []),
  ];
}
