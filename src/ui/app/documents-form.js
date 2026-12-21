/**
 * Reglas puras de Ventas › Comprobantes: filtros de la lista, archivos disponibles y
 * el formulario de nota de crédito. Sin DOM, para poder probarlas con Vitest.
 */
import { normalizeAmount, todayLima } from "./emission-form.js";

export const CPE_TYPE_LABELS = { "01": "Factura", "03": "Boleta", "07": "Nota de crédito" };
export const TYPE_FILTERS = [
  { code: "", label: "Todos" },
  { code: "01", label: "Facturas" },
  { code: "03", label: "Boletas" },
  { code: "07", label: "Notas de crédito" },
];

/** Estados guardados (cpe_documents.status). */
export const DOC_STATUS_LABELS = {
  BORRADOR: "Borrador",
  CALCULADO: "Calculado, sin firmar",
  FIRMADO_XML: "Firmado, sin enviar",
  ENVIADO_SUNAT: "Enviado, esperando respuesta",
  ACEPTADO: "Aceptado",
  ACEPTADO_CON_OBSERVACIONES: "Aceptado con observaciones",
  RECHAZADO: "Rechazado",
  DE_BAJA: "De baja",
};
export const STATUS_FILTERS = [
  { code: "", label: "Todos los estados" },
  ...["FIRMADO_XML", "ENVIADO_SUNAT", "ACEPTADO", "ACEPTADO_CON_OBSERVACIONES", "RECHAZADO", "DE_BAJA"].map((code) => ({ code, label: DOC_STATUS_LABELS[code] })),
];
export function docStatusTone(status) {
  if (status === "ACEPTADO") return "ok";
  if (status === "ACEPTADO_CON_OBSERVACIONES") return "ok";
  if (status === "RECHAZADO") return "error";
  if (status === "DE_BAJA") return "neutral";
  return "pending";
}

export const PAGE_SIZE = 25;

export const emptyFilters = (today = todayLima()) => ({ period: today.slice(0, 7), cpeType: "", status: "", search: "" });

/** "2026-02" → del 01 al 28 de febrero. */
export function monthRange(period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period ?? "")) return null;
  const [year, month] = period.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { startDate: `${period}-01`, endDate: `${period}-${String(last).padStart(2, "0")}` };
}

/**
 * Qué busca el texto: un número de comprobante (F001-25) o el documento del cliente (DNI, RUC…).
 * @returns {{ fullNumber?: string, clientDocNumber?: string, error?: string }}
 */
export function parseSearch(text) {
  const value = String(text ?? "").trim();
  if (!value) return {};
  const number = /^([A-Za-z0-9]{4})\s*-\s*(\d{1,8})$/.exec(value);
  if (number) return { fullNumber: `${number[1].toUpperCase()}-${number[2].padStart(8, "0")}` };
  if (/^[A-Za-z0-9]{1,15}$/.test(value) && /\d/.test(value)) return { clientDocNumber: value.toUpperCase() };
  return { error: "Busca por número (F001-25) o por documento del cliente (RUC, DNI…)." };
}

/** Query de GET /cpe. Con número de comprobante no se limita por mes: se busca en todos. */
export function listQuery(filters, offset = 0, limit = PAGE_SIZE) {
  const params = new URLSearchParams();
  const search = parseSearch(filters.search);
  if (search.fullNumber) params.set("fullNumber", search.fullNumber);
  else {
    const range = monthRange(filters.period);
    if (range) { params.set("startDate", range.startDate); params.set("endDate", range.endDate); }
    if (search.clientDocNumber) params.set("clientDocNumber", search.clientDocNumber);
  }
  if (filters.cpeType) params.set("cpeType", filters.cpeType);
  if (filters.status) params.set("status", filters.status);
  params.set("limit", String(limit));
  if (offset) params.set("offset", String(offset));
  return params.toString();
}

/** Referencia guardada de una nota de crédito: { fullNumber, code, reason } del comprobante que modifica. */
export function modifiedReference(doc) {
  const info = doc?.rawPayload?.creditNoteInfo;
  if (!info || !info.modifiedDocSeries || !info.modifiedDocCorrelative) return null;
  return {
    cpeType: info.modifiedDocType,
    fullNumber: `${String(info.modifiedDocSeries).toUpperCase()}-${String(info.modifiedDocCorrelative).padStart(8, "0")}`,
    code: info.discrepancyCode,
    reason: info.discrepancyReason,
  };
}

/** Archivos que tiene sentido ofrecer según el estado. La API vuelve a comprobarlo al descargar. */
export function availableFiles(doc) {
  if (!doc?.xmlHash) return [];
  const files = [
    { kind: "pdf", label: "PDF A4", inline: true },
    { kind: "ticket", label: "Ticket 80 mm", inline: true },
    { kind: "xml", label: "XML firmado" },
    { kind: "zip", label: "ZIP para SUNAT" },
  ];
  if (doc.cdrReceivedAt) files.push({ kind: "cdr", label: "CDR de SUNAT" });
  return files;
}

export function fileName(fullNumber, kind) {
  if (kind === "ticket") return `${fullNumber}-ticket.pdf`;
  if (kind === "xml") return `${fullNumber}.xml`;
  if (kind === "zip") return `${fullNumber}.zip`;
  if (kind === "cdr") return `R-${fullNumber}.xml`;
  return `${fullNumber}.pdf`;
}

export const canHaveCreditNote = (doc) => doc?.cpeType === "01" || doc?.cpeType === "03";

// ---------------------------------------------------------------- Nota de crédito

/**
 * Motivos del Catálogo 09 que ofrece la pantalla.
 * full: repite todas las líneas · quantity: devuelve cantidades · value: rebaja el valor de líneas.
 */
export const CREDIT_NOTE_REASONS = [
  { code: "01", label: "Anulación de la operación", mode: "full", text: "ANULACION DE LA OPERACION" },
  { code: "02", label: "Anulación por error en el RUC", mode: "full", text: "ANULACION POR ERROR EN EL RUC", onlyInvoice: true },
  { code: "06", label: "Devolución total", mode: "full", text: "DEVOLUCION TOTAL" },
  { code: "07", label: "Devolución por ítem", mode: "quantity", text: "DEVOLUCION POR ITEM" },
  { code: "09", label: "Disminución en el valor", mode: "value", text: "DISMINUCION EN EL VALOR" },
];
export const reasonFor = (code) => CREDIT_NOTE_REASONS.find((reason) => reason.code === code);

/** Motivos que admite este comprobante. Con saldo parcial ya no cabe una anulación o devolución total. */
export function reasonsFor(source) {
  const partial = Number(source.creditedTotal) > 0;
  return CREDIT_NOTE_REASONS.filter((reason) => (!reason.onlyInvoice || source.document.cpeType === "01") && !(partial && reason.mode === "full"));
}

export const MAX_REASON_LENGTH = 250;

export function emptyCreditNoteForm(source, { series = "", today = todayLima() } = {}) {
  const first = reasonsFor(source)[0] ?? CREDIT_NOTE_REASONS[0];
  return {
    code: first.code,
    reason: first.text,
    series,
    issueDate: today < source.document.issueDate ? source.document.issueDate : today,
    lines: source.lines.map((line) => ({ selected: false, quantity: trimNumber(line.quantity), amount: "" })),
  };
}

export const isCreditNoteDirty = (form, initial) => JSON.stringify(form) !== JSON.stringify(initial);

/** "2.0000" → "2". */
export function trimNumber(value) {
  const text = String(value ?? "");
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

const SCALE = 10n ** 10n;
/** Decimal en texto a entero escalado (10 decimales), o null si no es un número positivo válido. */
function scaled(value) {
  const match = /^(\d{1,12})(?:\.(\d{1,10}))?$/.exec(String(value ?? "").trim());
  if (!match) return null;
  return BigInt(match[1]) * SCALE + BigInt((match[2] ?? "").padEnd(10, "0"));
}
function unscale(value) {
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(10, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

/** Series activas de nota de crédito con la letra que corresponde (F para factura, B para boleta). */
export function creditNoteSeries(allSeries, prefix) {
  return allSeries.filter((row) => row.cpeType === "07" && row.isActive && row.series.startsWith(prefix)).map((row) => row.series).sort();
}

/** Errores por campo: series, reason, issueDate, lines y lines.N.quantity / lines.N.amount. */
export function validateCreditNoteForm(form, source, { knownSeries = [] } = {}) {
  const errors = {};
  const reason = reasonFor(form.code);
  if (!reason || !reasonsFor(source).some((r) => r.code === form.code)) errors.code = "Elige un motivo válido para este comprobante.";
  if (!form.series) {
    errors.series = knownSeries.length ? "Elige la serie." : `No hay series de nota de crédito que empiecen con ${source.seriesPrefix}. Agrégala en Configuración › Series (p. ej. ${source.seriesPrefix}C01).`;
  } else if (!knownSeries.includes(form.series)) errors.series = "Esa serie no está activa para notas de crédito de este comprobante.";
  const text = form.reason.trim();
  if (!text) errors.reason = "Describe el motivo: aparece en el XML y en el PDF.";
  else if (text.length > MAX_REASON_LENGTH) errors.reason = `Máximo ${MAX_REASON_LENGTH} caracteres.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.issueDate)) errors.issueDate = "Elige la fecha de emisión.";
  else if (form.issueDate < source.document.issueDate) errors.issueDate = `No puede ser anterior al comprobante (${formatDate(source.document.issueDate)}).`;
  else if (form.issueDate > todayLima()) errors.issueDate = "No puede ser una fecha futura.";

  if (reason && reason.mode !== "full") {
    let selected = 0;
    form.lines.forEach((line, index) => {
      if (!line.selected) return;
      selected += 1;
      const original = source.lines[index];
      if (reason.mode === "quantity") {
        const quantity = scaled(normalizeAmount(line.quantity));
        if (quantity === null || quantity === 0n) errors[`lines.${index}.quantity`] = "Indica una cantidad mayor a cero.";
        else if (quantity > scaled(original.quantity)) errors[`lines.${index}.quantity`] = `Máximo ${trimNumber(original.quantity)}, lo vendido.`;
      } else {
        const amount = scaled(normalizeAmount(line.amount));
        const base = scaled(original.original.baseAmount);
        if (amount === null || amount === 0n) errors[`lines.${index}.amount`] = "Indica el importe a rebajar (sin IGV).";
        else if (!/^\d+(\.\d{1,2})?$/.test(normalizeAmount(line.amount))) errors[`lines.${index}.amount`] = "Usa como máximo 2 decimales.";
        else if (amount > base) errors[`lines.${index}.amount`] = `Máximo ${original.original.baseAmount}, el valor de la línea.`;
      }
    });
    if (selected === 0) errors.lines = reason.mode === "quantity" ? "Marca al menos una línea a devolver." : "Marca al menos una línea a rebajar.";
  }
  return errors;
}

/** Líneas que se pueden marcar en cada modo: en una rebaja de valor no entran las gratuitas. */
export const lineSelectable = (mode, sourceLine) => mode !== "value" || !sourceLine.original.isGratuitous;

const lineInput = ({ lineNumber, original, ...line }) => {
  const out = { ...line };
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out;
};

/** Cuerpo de POST /cpe y /cpe/preview para la nota de crédito. */
export function creditNoteBody(form, source) {
  const reason = reasonFor(form.code);
  const [series, number] = source.document.fullNumber.split("-");
  const client = Object.fromEntries(Object.entries(source.client).filter(([, value]) => value !== undefined && value !== null && value !== ""));
  let items;
  if (!reason || reason.mode === "full") items = source.lines.map(lineInput);
  else if (reason.mode === "quantity") {
    items = source.lines.flatMap((line, index) => {
      const row = form.lines[index];
      if (!row?.selected) return [];
      const quantity = normalizeAmount(row.quantity);
      const out = lineInput(line);
      out.quantity = quantity;
      // El descuento de la línea se prorratea a la cantidad devuelta.
      if (line.discountAmount && scaled(quantity) !== null && scaled(line.quantity)) {
        const ratio = (scaled(line.discountAmount) * scaled(quantity)) / scaled(line.quantity);
        out.discountAmount = roundCents(ratio);
      }
      return [out];
    });
  } else {
    items = source.lines.flatMap((line, index) => {
      const row = form.lines[index];
      if (!row?.selected || !lineSelectable("value", line)) return [];
      const amount = scaled(normalizeAmount(row.amount));
      const quantity = scaled(line.quantity);
      const out = lineInput(line);
      delete out.discountAmount;
      // Misma cantidad vendida; el valor unitario es la rebaja repartida (base = rebaja exacta).
      out.unitPrice = amount === null || !quantity ? "0" : unscale((amount * SCALE) / quantity);
      return [out];
    });
  }
  const body = {
    cpeType: "07",
    series: form.series,
    issueDate: form.issueDate,
    currency: source.document.currency,
    client,
    paymentMethod: "CONTADO",
    items,
    creditNoteInfo: {
      discrepancyCode: form.code,
      discrepancyReason: form.reason.trim().replace(/\s+/g, " "),
      modifiedDocType: source.document.cpeType,
      modifiedDocSeries: series,
      modifiedDocCorrelative: Number(number),
    },
  };
  if (source.document.currency === "USD" && source.document.exchangeRate) body.exchangeRate = String(source.document.exchangeRate);
  if (reason?.mode === "full" && source.globalDiscountAmount) body.globalDiscountAmount = source.globalDiscountAmount;
  return body;
}

function roundCents(value) {
  const cents = (value + SCALE / 200n) / (SCALE / 100n);
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

export const CREDIT_NOTE_LABELS = {
  code: "Motivo",
  series: "Serie",
  reason: "Descripción del motivo",
  issueDate: "Fecha de emisión",
  lines: "Líneas",
};
export function creditNoteFieldLabel(key) {
  if (CREDIT_NOTE_LABELS[key]) return CREDIT_NOTE_LABELS[key];
  const line = /^lines\.(\d+)\.(\w+)$/.exec(key);
  if (line) return `Línea ${Number(line[1]) + 1}: ${line[2] === "quantity" ? "Cantidad" : "Rebaja"}`;
  return key;
}

export function formatDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}/.test(iso ?? "")) return iso ?? "";
  const [year, month, day] = iso.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}
