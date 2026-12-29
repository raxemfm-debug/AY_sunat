/**
 * Reglas de Compras › SIRE (RVIE / RCE): qué libros ve cada rol, la consulta a la API,
 * cuándo se puede descargar y cómo se muestra cada campo de una línea del TXT.
 */

export const SIRE_BOOKS = [
  {
    code: "rvie",
    label: "RVIE · Ventas",
    name: "Registro de Ventas e Ingresos Electrónico",
    permission: "cpe:read",
    download: "sales",
    downloadFormat: "rvie",
    counterpart: "Cliente",
  },
  {
    code: "rce",
    label: "RCE · Compras",
    name: "Registro de Compras Electrónico",
    permission: "purchases:read",
    download: "purchases",
    downloadFormat: "rce",
    counterpart: "Proveedor",
  },
];

/** Libros que el rol puede revisar, en orden. */
export function availableBooks(permissions = []) {
  return SIRE_BOOKS.filter((book) => permissions.includes(book.permission));
}

/** Libro pedido en la ruta, o el primero disponible. */
export function pickBook(requested, permissions = []) {
  const books = availableBooks(permissions);
  return books.find((book) => book.code === requested) ?? books[0] ?? null;
}

/**
 * Ajustes del TXT para la consulta: solo se envían si difieren de lo que usa el servidor,
 * para que la vista y la descarga respondan con el mismo formato.
 */
export function txtQuery(book, options = {}, defaults = null) {
  const params = new URLSearchParams();
  if (typeof options.trailingSeparator === "boolean" && (!defaults || options.trailingSeparator !== defaults.trailingSeparator)) {
    params.set("trailingSeparator", String(options.trailingSeparator));
  }
  if (book === "rce" && (options.rceFieldCount === 37 || options.rceFieldCount === 41) && (!defaults || options.rceFieldCount !== defaults.rceFieldCount)) {
    params.set("rceFields", String(options.rceFieldCount));
  }
  return params;
}

export function previewPath(base, book, period, options, defaults) {
  const params = new URLSearchParams({ book, period });
  for (const [key, value] of txtQuery(book, options, defaults)) params.set(key, value);
  return `${base}/reports/sire?${params}`;
}

export function downloadPath(base, book, period, options, defaults) {
  const meta = SIRE_BOOKS.find((b) => b.code === book);
  const params = new URLSearchParams({ period, format: meta.downloadFormat });
  for (const [key, value] of txtQuery(book, options, defaults)) params.set(key, value);
  return `${base}/reports/${meta.download}?${params}`;
}

/**
 * Qué falta para descargar: bloqueado si hay repetidos; con advertencias pide confirmar
 * que se revisaron. Un período sin comprobantes se puede descargar (archivo con indicador 0).
 */
export function downloadState(preview, acknowledged = false) {
  if (!preview) return { canDownload: false, needsAck: false, reason: "Cargando la revisión…" };
  if (preview.blocked) return { canDownload: false, needsAck: false, reason: preview.blocked };
  const needsAck = preview.warnings.length > 0;
  if (needsAck && !acknowledged) return { canDownload: false, needsAck, reason: "Marca que revisaste las advertencias para descargar." };
  return { canDownload: true, needsAck, reason: "" };
}

/** Pares número · nombre · valor de una línea; los vacíos se muestran como tales. */
export function fieldRows(labels, fields) {
  return fields.map((value, index) => ({
    number: index + 1,
    label: labels[index] ?? `Campo ${index + 1}`,
    value,
    empty: value === "",
  }));
}

/** Estado de una línea en la vista: RVIE por respuesta de SUNAT, RCE por estado en SIRE. */
export const LINE_STATES = {
  VALIDO: { label: "Válido", tone: "ok" },
  PENDIENTE_SUNAT: { label: "Sin respuesta de SUNAT", tone: "pending" },
  ANULADO: { label: "De baja (importes en 0)", tone: "neutral" },
  PROPUESTA_PENDIENTE: { label: "Por revisar en SIRE", tone: "pending" },
  ACEPTADO: { label: "Aceptado en SIRE", tone: "ok" },
  COMPLEMENTADO: { label: "Complementado", tone: "ok" },
};
export const lineState = (state) => LINE_STATES[state] ?? { label: state, tone: "neutral" };

export const CPE_LABELS = { "01": "Factura", "03": "Boleta", "07": "Nota de crédito", "08": "Nota de débito", "50": "DUA" };

/** Filtra las líneas por número, documento o nombre de la contraparte. */
export function filterLines(lines, search = "") {
  const term = search.trim().toLowerCase();
  if (!term) return lines;
  return lines.filter((line) =>
    line.ref.toLowerCase().includes(term) ||
    line.counterpartDocNumber.toLowerCase().includes(term) ||
    line.counterpartName.toLowerCase().includes(term));
}

/** Explicación corta de las opciones del TXT que aún no están confirmadas en SIRE. */
export function optionsNote(preview) {
  const parts = [];
  parts.push(preview.txtOptions.trailingSeparator ? "cada línea termina en «|»" : "sin «|» al final de la línea");
  if (preview.book === "rce") parts.push(`${preview.txtOptions.rceFieldCount} campos por línea`);
  const custom = preview.txtOptions.trailingSeparator !== preview.serverDefaults.trailingSeparator ||
    (preview.book === "rce" && preview.txtOptions.rceFieldCount !== preview.serverDefaults.rceFieldCount);
  return { text: parts.join(", "), custom };
}
