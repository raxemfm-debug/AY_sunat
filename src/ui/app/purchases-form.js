/**
 * Lógica pura de Compras › Registro de compras (sin DOM, probada con Vitest).
 * Revisa en el navegador lo que se puede avisar junto a cada campo; la API vuelve a validar,
 * calcula importes y crédito fiscal (la vista previa usa el mismo cálculo que el registro).
 */
import { docNumberError, normalizeAmount, todayLima } from "./emission-form.js";

export const PURCHASE_DOC_TYPES = [
  { code: "01", label: "Factura" },
  { code: "03", label: "Boleta de venta" },
  { code: "07", label: "Nota de crédito" },
  { code: "08", label: "Nota de débito" },
];
export const PURCHASE_DOC_LABELS = { "01": "Factura", "03": "Boleta de venta", "07": "Nota de crédito", "08": "Nota de débito", "50": "DUA" };
export const isNote = (docType) => docType === "07" || docType === "08";

/** Documentos del proveedor: la factura y sus notas solo se emiten a RUC. */
export function supplierDocTypesFor(docType) {
  return docType === "03" ? ["6", "1", "4", "7"] : ["6"];
}

export const TAX_DESTINATIONS = [
  { code: "GRAVADO_EXCLUSIVO", label: "Gravada, para ventas gravadas", help: "Da crédito fiscal completo." },
  { code: "GRAVADO_COMUN", label: "Gravada, para ventas gravadas y no gravadas", help: "El crédito fiscal se prorratea en la declaración." },
  { code: "GRAVADO_SIN_CREDITO", label: "Gravada, para ventas no gravadas", help: "El IGV es costo: no da crédito fiscal." },
  { code: "NO_GRAVADO", label: "No gravada (exonerada o inafecta)", help: "Sin IGV." },
];
export const DESTINATION_LABELS = Object.fromEntries(TAX_DESTINATIONS.map((d) => [d.code, d.label]));

export const CLASSIFICATIONS = [
  { code: "1", label: "Mercaderías, materia prima e insumos" },
  { code: "2", label: "Activo fijo" },
  { code: "3", label: "Otros costos o gastos" },
  { code: "4", label: "Gastos no deducibles" },
  { code: "5", label: "Contratos de construcción" },
];

export const SIRE_STATUSES = [
  { code: "PROPUESTA_PENDIENTE", label: "Por revisar en SIRE", tone: "pending" },
  { code: "ACEPTADO", label: "Aceptado en SIRE", tone: "ok" },
  { code: "COMPLEMENTADO", label: "Complementado en SIRE", tone: "ok" },
  { code: "EXCLUIDO", label: "Excluido de SIRE", tone: "neutral" },
];
export const SIRE_LABELS = Object.fromEntries(SIRE_STATUSES.map((s) => [s.code, s.label]));
export const sireTone = (status) => SIRE_STATUSES.find((s) => s.code === status)?.tone ?? "neutral";

/** Umbral de bancarización (Ley 28194): S/ 2,000 o US$ 500. El cálculo final lo hace la API. */
export const bancarizationThreshold = (currency) => (currency === "USD" ? 500 : 2000);
export const needsBancarization = (total, currency) => Number(total ?? 0) >= bancarizationThreshold(currency);

export const periodOf = (date) => (/^\d{4}-\d{2}/.test(date ?? "") ? date.slice(0, 7) : "");

export const emptyPurchaseItem = () => ({ description: "", quantity: "1", unitValue: "", taxDestination: "GRAVADO_EXCLUSIVO", classification: "" });

export function emptyPurchaseForm(today = todayLima()) {
  return {
    docType: "01",
    series: "",
    correlative: "",
    issueDate: today,
    dueDate: "",
    accountingPeriod: periodOf(today),
    periodTouched: false,
    currency: "PEN",
    exchangeRate: "",
    paymentMethod: "CONTADO",
    isBancarizado: false,
    supplier: { docType: "6", docNumber: "", name: "" },
    modifiedDocument: { docType: "01", series: "", correlative: "", issueDate: "" },
    detraction: { hasDetraction: false, detractionCode: "", detractionPercentage: "", detractionAmount: "", depositDate: "", depositProofNumber: "" },
    items: [emptyPurchaseItem()],
  };
}

/** Hay algo que perder si se escribió proveedor, número o algún ítem. */
export function isPurchaseFormDirty(form) {
  return Boolean(form.supplier.docNumber.trim() || form.supplier.name.trim() || form.series.trim() || String(form.correlative).trim()
    || form.items.some((item) => item.description.trim() || String(item.unitValue).trim()));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const amount = (value, places = 2) => new RegExp(`^\\d{1,12}(\\.\\d{1,${places}})?$`).test(normalizeAmount(value));

/** Serie de compras: 4 caracteres; la electrónica empieza con F (factura) o B (boleta) y la física es numérica. */
export function seriesError(docType, value) {
  const series = String(value ?? "").trim().toUpperCase();
  if (!series) return "Escribe la serie.";
  if (!/^[A-Z0-9]{4}$/.test(series)) return "La serie tiene 4 letras o dígitos (por ejemplo F001).";
  if (/^\d{4}$/.test(series)) return "";
  if (docType === "03" && !series.startsWith("B") && !series.startsWith("E")) return "La serie de una boleta electrónica empieza con B (o E si es del portal SUNAT).";
  if (docType === "01" && !series.startsWith("F") && !series.startsWith("E")) return "La serie de una factura electrónica empieza con F (o E si es del portal SUNAT).";
  return "";
}

export function correlativeError(value) {
  const text = String(value ?? "").trim();
  if (!text) return "Escribe el número.";
  return /^\d{1,8}$/.test(text) && Number(text) > 0 ? "" : "El número tiene hasta 8 dígitos.";
}

/**
 * Errores por campo (clave → mensaje). Las reglas que también exige la API se repiten aquí
 * solo para avisar antes: fecha futura, período anterior a la emisión y notas sin comprobante modificado.
 */
export function validatePurchaseForm(form, today = todayLima()) {
  const errors = {};
  const supplierError = supplierDocTypesFor(form.docType).includes(form.supplier.docType)
    ? docNumberError(form.supplier.docType, form.supplier.docNumber)
    : "Este comprobante se emite solo a RUC.";
  if (supplierError) errors["supplier.docNumber"] = supplierError;
  if (!form.supplier.name.trim()) errors["supplier.name"] = "Escribe el nombre o razón social del proveedor.";
  else if (form.supplier.name.trim().length > 255) errors["supplier.name"] = "Máximo 255 caracteres.";

  const sErr = seriesError(form.docType, form.series);
  if (sErr) errors.series = sErr;
  const cErr = correlativeError(form.correlative);
  if (cErr) errors.correlative = cErr;

  if (!DATE.test(form.issueDate)) errors.issueDate = "Elige la fecha de emisión.";
  else if (form.issueDate > today) errors.issueDate = "La fecha de emisión no puede ser posterior a hoy.";
  if (form.dueDate && DATE.test(form.issueDate) && form.dueDate < form.issueDate) errors.dueDate = "El vencimiento no puede ser anterior a la emisión.";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(form.accountingPeriod)) errors.accountingPeriod = "Elige el período en que se anota.";
  else if (DATE.test(form.issueDate) && form.accountingPeriod < periodOf(form.issueDate)) errors.accountingPeriod = "No puede ser anterior al mes de emisión.";

  if (form.currency === "USD") {
    if (!amount(form.exchangeRate, 3) || Number(normalizeAmount(form.exchangeRate)) <= 0) errors.exchangeRate = "Escribe el tipo de cambio (hasta 3 decimales).";
  }

  if (isNote(form.docType)) {
    const m = form.modifiedDocument;
    const mSeries = String(m.series ?? "").trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(mSeries)) errors["modifiedDocument.series"] = "Escribe la serie del comprobante que modifica.";
    const mc = correlativeError(m.correlative);
    if (mc) errors["modifiedDocument.correlative"] = mc;
    if (!DATE.test(m.issueDate)) errors["modifiedDocument.issueDate"] = "Elige la fecha del comprobante que modifica.";
    else if (DATE.test(form.issueDate) && m.issueDate > form.issueDate) errors["modifiedDocument.issueDate"] = "No puede ser posterior a la nota.";
  }

  const d = form.detraction;
  if (d.hasDetraction) {
    if (d.detractionPercentage && !amount(d.detractionPercentage)) errors["detraction.detractionPercentage"] = "Porcentaje no válido.";
    if (d.detractionAmount && !amount(d.detractionAmount)) errors["detraction.detractionAmount"] = "Importe no válido.";
    if (d.depositDate && DATE.test(form.issueDate) && d.depositDate < form.issueDate) errors["detraction.depositDate"] = "El depósito no puede ser anterior a la emisión.";
    if (d.depositDate && d.depositDate > today) errors["detraction.depositDate"] = "El depósito no puede ser posterior a hoy.";
  }

  if (!form.items.length) errors.items = "Agrega al menos un ítem.";
  form.items.forEach((item, i) => {
    if (!item.description.trim()) errors[`items.${i}.description`] = "Escribe la descripción.";
    if (!amount(item.quantity, 4) || Number(normalizeAmount(item.quantity)) <= 0) errors[`items.${i}.quantity`] = "Cantidad mayor que cero (hasta 4 decimales).";
    if (!amount(item.unitValue, 4) || Number(normalizeAmount(item.unitValue)) <= 0) errors[`items.${i}.unitValue`] = "Valor sin IGV mayor que cero (hasta 4 decimales).";
  });
  return errors;
}

export const PURCHASE_LABELS = {
  "supplier.docNumber": "Documento del proveedor",
  "supplier.name": "Proveedor",
  series: "Serie",
  correlative: "Número",
  issueDate: "Fecha de emisión",
  dueDate: "Vencimiento",
  accountingPeriod: "Período de anotación",
  exchangeRate: "Tipo de cambio",
  "modifiedDocument.series": "Comprobante modificado: serie",
  "modifiedDocument.correlative": "Comprobante modificado: número",
  "modifiedDocument.issueDate": "Comprobante modificado: fecha",
  "detraction.detractionPercentage": "Detracción: porcentaje",
  "detraction.detractionAmount": "Detracción: importe",
  "detraction.depositDate": "Detracción: fecha de depósito",
  items: "Detalle",
};

export function purchaseFieldLabel(key) {
  if (PURCHASE_LABELS[key]) return PURCHASE_LABELS[key];
  const item = /^items\.(\d+)\.(\w+)$/.exec(key);
  if (item) return `Ítem ${Number(item[1]) + 1}: ${{ description: "Descripción", quantity: "Cantidad", unitValue: "Valor unitario" }[item[2]] ?? item[2]}`;
  return key;
}

const opt = (value) => {
  const text = String(value ?? "").trim();
  return text ? text : undefined;
};

/** Cuerpo de POST /purchases (y de la vista previa). */
export function purchaseBody(form) {
  const body = {
    supplier: { docType: form.supplier.docType, docNumber: form.supplier.docNumber.trim(), name: form.supplier.name.trim() },
    docType: form.docType,
    series: form.series.trim().toUpperCase(),
    correlative: Number(String(form.correlative).trim()),
    issueDate: form.issueDate,
    accountingPeriod: form.accountingPeriod,
    currency: form.currency,
    paymentMethod: form.paymentMethod,
    isBancarizado: Boolean(form.isBancarizado),
    items: form.items.map((item) => ({
      description: item.description.trim(),
      quantity: normalizeAmount(item.quantity),
      unitValue: normalizeAmount(item.unitValue),
      taxDestination: item.taxDestination,
      ...(item.classification ? { classification: item.classification } : {}),
    })),
  };
  if (form.dueDate) body.dueDate = form.dueDate;
  if (form.currency === "USD") body.exchangeRate = normalizeAmount(form.exchangeRate);
  if (isNote(form.docType)) {
    const m = form.modifiedDocument;
    body.modifiedDocument = { docType: m.docType, series: String(m.series).trim().toUpperCase(), correlative: Number(String(m.correlative).trim()), issueDate: m.issueDate };
  }
  const d = form.detraction;
  if (d.hasDetraction) {
    body.detraction = { hasDetraction: true };
    for (const key of ["detractionCode", "depositDate", "depositProofNumber"]) if (opt(d[key])) body.detraction[key] = opt(d[key]);
    for (const key of ["detractionPercentage", "detractionAmount"]) if (opt(d[key])) body.detraction[key] = normalizeAmount(d[key]);
  }
  return body;
}

/** El período sigue al mes de emisión mientras no se haya elegido a mano. */
export function withIssueDate(form, issueDate) {
  return { ...form, issueDate, accountingPeriod: form.periodTouched ? form.accountingPeriod : periodOf(issueDate) || form.accountingPeriod };
}

/** Filas de totales del cálculo: solo las que tienen importe. */
export function purchaseTotalRows(totals) {
  return [
    ["baseGravadaExclusiva", "Base gravada (ventas gravadas)"],
    ["igvGravadoExclusivo", "IGV (ventas gravadas)"],
    ["baseGravadaComun", "Base gravada (ventas mixtas)"],
    ["igvGravadoComun", "IGV (ventas mixtas)"],
    ["baseGravadaSinCredito", "Base gravada (ventas no gravadas)"],
    ["igvGravadoSinCredito", "IGV sin crédito"],
    ["adquisicionesNoGravadas", "No gravadas"],
  ].filter(([key]) => Number(totals?.[key] ?? 0) !== 0).map(([key, label]) => ({ key, label, amount: totals[key] }));
}

/** Número del comprobante con ceros: F001-00001234. */
export const purchaseNumber = (series, correlative) => `${String(series).toUpperCase()}-${String(correlative).padStart(8, "0")}`;

/** Filas del registro filtradas por texto (proveedor, RUC o número) y por estado. */
export function filterRegisterRows(rows, { search = "", sireStatus = "", onlyWithoutCredit = false } = {}) {
  const needle = search.trim().toUpperCase();
  return rows.filter((row) =>
    (!sireStatus || row.sireStatus === sireStatus)
    && (!onlyWithoutCredit || !row.canUseFiscalCredit)
    && (!needle || row.supplierName.toUpperCase().includes(needle) || row.supplierDocNumber.startsWith(needle)
      || purchaseNumber(row.series, row.correlative).includes(needle)));
}
