/**
 * Lógica pura de Configuración › Series (sin DOM, probada con Vitest).
 * Las reglas replican las de la API para avisar antes de enviar; la API vuelve a validar todo.
 */

/** Tipos que AYSunat emite hoy (perfil: facturas, boletas y notas de crédito). */
export const SERIES_TYPES = [
  { code: "01", label: "Factura", prefixes: ["F"], example: "F001" },
  { code: "03", label: "Boleta de venta", prefixes: ["B"], example: "B001" },
  { code: "07", label: "Nota de crédito", prefixes: ["F", "B"], example: "FC01" },
];

/** Nombres de todos los tipos que la API puede devolver (incluye los que aún no se emiten). */
export const TYPE_LABELS = {
  "01": "Factura",
  "03": "Boleta de venta",
  "07": "Nota de crédito",
  "08": "Nota de débito",
  "09": "Guía de remisión",
};

export const MAX_CORRELATIVE = 99_999_999;
export const MAX_DESCRIPTION = 200;

export const LABELS = {
  cpeType: "Tipo de comprobante",
  series: "Serie",
  description: "Descripción",
  initialCorrelative: "Último número emitido",
};

export const emptySeriesForm = () => ({ cpeType: "01", series: "", description: "", initialCorrelative: "" });

const typeInfo = (code) => SERIES_TYPES.find((type) => type.code === code);

/** Texto de ayuda de la serie según el tipo elegido. */
export function seriesHint(cpeType) {
  if (cpeType === "07") {
    return "4 caracteres. Empieza con F si anula o corrige facturas (FC01) y con B si es de boletas (BC01).";
  }
  const info = typeInfo(cpeType);
  return info ? `4 caracteres que empiezan con ${info.prefixes[0]}, por ejemplo ${info.example}.` : "4 caracteres.";
}

/** Siguiente número que se emitirá con la serie, por ejemplo F001-00000124. */
export function nextNumber(series) {
  const next = Number(series.currentCorrelative ?? 0) + 1;
  return `${series.series}-${String(next).padStart(8, "0")}`;
}

/** Último número emitido o "Ninguno" si la serie aún no se usó. */
export function lastNumber(series) {
  const current = Number(series.currentCorrelative ?? 0);
  return current > 0 ? `${series.series}-${String(current).padStart(8, "0")}` : "Ninguno";
}

/** Orden de la tabla: por tipo y luego por serie. */
export function sortSeries(list) {
  return [...(list ?? [])].sort((a, b) => a.cpeType.localeCompare(b.cpeType) || a.series.localeCompare(b.series));
}

const normalizeSeries = (value) => String(value ?? "").trim().toUpperCase();

/** Errores por campo ({ campo: mensaje }); `existing` evita repetir una serie del mismo tipo. */
export function validateSeriesForm(form, existing = []) {
  const errors = {};
  const info = typeInfo(form.cpeType);
  if (!info) errors.cpeType = "Elige factura, boleta o nota de crédito.";

  const series = normalizeSeries(form.series);
  if (!series) errors.series = "Escribe la serie.";
  else if (!/^[A-Z0-9]{4}$/.test(series)) errors.series = "Usa exactamente 4 letras o números, sin espacios ni guiones.";
  else if (info && !info.prefixes.includes(series[0])) {
    errors.series = form.cpeType === "07"
      ? "La serie de una nota de crédito empieza con F (de facturas) o B (de boletas)."
      : `La serie de ${info.label.toLowerCase()} empieza con ${info.prefixes[0]}, como ${info.example}.`;
  } else if (existing.some((row) => row.cpeType === form.cpeType && row.series === series)) {
    errors.series = `La serie ${series} ya existe para ${(TYPE_LABELS[form.cpeType] ?? "este tipo").toLowerCase()}.`;
  }

  const description = String(form.description ?? "").trim();
  if (description.length > MAX_DESCRIPTION) errors.description = `Máximo ${MAX_DESCRIPTION} caracteres.`;
  else if (/[\r\n]/.test(description)) errors.description = "Debe ir en una sola línea.";

  const initial = String(form.initialCorrelative ?? "").trim();
  if (initial && (!/^\d+$/.test(initial) || Number(initial) > MAX_CORRELATIVE)) {
    errors.initialCorrelative = `Usa un número entero entre 0 y ${MAX_CORRELATIVE.toLocaleString("es-PE")}.`;
  }
  return errors;
}

/** Cuerpo para POST /series: serie en mayúsculas, sin campos vacíos. */
export function seriesBody(form) {
  const body = { cpeType: form.cpeType, series: normalizeSeries(form.series) };
  const description = String(form.description ?? "").trim();
  if (description) body.description = description;
  const initial = String(form.initialCorrelative ?? "").trim();
  if (initial) body.initialCorrelative = Number(initial);
  return body;
}

/** El formulario tiene algo escrito (para pedir confirmación antes de salir). */
export function isSeriesFormDirty(form) {
  const empty = emptySeriesForm();
  return normalizeSeries(form.series) !== "" || String(form.description ?? "").trim() !== ""
    || String(form.initialCorrelative ?? "").trim() !== "" || form.cpeType !== empty.cpeType;
}
