/**
 * Lógica pura de Ventas › Emitir comprobante (sin DOM, probada con Vitest).
 * Valida lo que se puede revisar en el navegador para avisar junto a cada campo;
 * la API vuelve a validar y calcula los importes (la vista previa usa el mismo motor que la emisión).
 */

export const CPE_TYPES = [
  { code: "01", label: "Factura", prefix: "F" },
  { code: "03", label: "Boleta de venta", prefix: "B" },
];

export const DOC_TYPE_LABELS = {
  6: "RUC",
  1: "DNI",
  4: "Carné de extranjería",
  7: "Pasaporte",
  0: "Sin documento",
};

/** En exportación el tipo 0 es el documento tributario del no domiciliado. */
export const docTypeLabel = (code, isExport = false) => (isExport && code === "0" ? "Doc. tributario del no domiciliado" : DOC_TYPE_LABELS[code] ?? code);

/** Documentos de identidad que admite cada comprobante (Reglamento de Comprobantes de Pago y SUNAT 2800). */
export function docTypesFor(cpeType, isExport) {
  if (cpeType === "01") return isExport ? ["0", "7"] : ["6"];
  return ["1", "6", "4", "7", "0"];
}

export const AFFECTATION_GROUPS = [
  { label: "Venta", options: [
    { code: "10", label: "Gravado (con IGV)" },
    { code: "20", label: "Exonerado" },
    { code: "30", label: "Inafecto" },
  ] },
  { label: "Gratuito (no se cobra)", options: [
    { code: "15", label: "Bonificación (retiro gravado)" },
    { code: "11", label: "Retiro por premio" },
    { code: "12", label: "Retiro por donación" },
    { code: "13", label: "Retiro (otros)" },
    { code: "14", label: "Retiro por publicidad" },
    { code: "16", label: "Retiro por entrega a trabajadores" },
    { code: "21", label: "Exonerado gratuito" },
    { code: "31", label: "Inafecto: retiro por bonificación" },
    { code: "32", label: "Inafecto: retiro" },
    { code: "33", label: "Inafecto: muestras médicas" },
    { code: "34", label: "Inafecto: convenio colectivo" },
    { code: "35", label: "Inafecto: retiro por premio" },
    { code: "36", label: "Inafecto: retiro por publicidad" },
  ] },
  { label: "Exportación (solo factura)", options: [{ code: "40", label: "Exportación" }] },
];

export const AFFECTATION_LABELS = Object.fromEntries(AFFECTATION_GROUPS.flatMap((group) => group.options.map((option) => [option.code, option.label])));

const GRATUITOUS = new Set(["11", "12", "13", "14", "15", "16", "21", "31", "32", "33", "34", "35", "36"]);
export const isGratuitous = (code) => GRATUITOUS.has(code);
export const EXPORT = "40";

export const UNITS = [
  { code: "NIU", label: "Unidad" },
  { code: "ZZ", label: "Servicio" },
  { code: "KGM", label: "Kilogramo" },
  { code: "LTR", label: "Litro" },
  { code: "MTR", label: "Metro" },
  { code: "BX", label: "Caja" },
  { code: "DZN", label: "Docena" },
];

export const EXPORT_OPERATIONS = [
  { code: "0200", label: "Exportación de bienes" },
  { code: "0201", label: "Servicios prestados en el Perú a no domiciliados" },
  { code: "0208", label: "Servicios prestados parcialmente en el extranjero" },
];
const NEEDS_COUNTRY = new Set(["0201", "0208"]);
export const needsServiceCountry = (operationType) => NEEDS_COUNTRY.has(operationType);

export const MAX_ITEMS = 500;
export const MAX_INSTALLMENTS = 60;
/** Boleta sin identificar al cliente: hasta S/ 700 (Reglamento de Comprobantes de Pago). */
export const UNIDENTIFIED_MAX_PEN = 700;

export const STATUS_LABELS = {
  FIRMADO: "Firmado, sin enviar a SUNAT",
  FIRMADO_XML: "Firmado, sin enviar a SUNAT",
  ENVIADO_SUNAT: "Enviado a SUNAT, esperando respuesta",
  ACEPTADO: "Aceptado por SUNAT",
  ACEPTADO_CON_OBSERVACIONES: "Aceptado por SUNAT con observaciones",
  RECHAZADO: "Rechazado por SUNAT",
  ERROR_COMUNICACION: "No se pudo enviar a SUNAT; se reintentará solo",
  DE_BAJA: "Dado de baja",
};
export const statusTone = (status) =>
  status === "ACEPTADO" ? "ok" : status === "RECHAZADO" || status === "ERROR_COMUNICACION" ? "error" : "pending";

export const LABELS = {
  cpeType: "Comprobante",
  series: "Serie",
  issueDate: "Fecha de emisión",
  currency: "Moneda",
  exchangeRate: "Tipo de cambio",
  "client.docType": "Documento del cliente",
  "client.docNumber": "Número de documento",
  "client.name": "Nombre o razón social",
  "client.address": "Dirección",
  "client.email": "Correo del cliente",
  "client.countryCode": "País del cliente",
  operationType: "Tipo de exportación",
  serviceUseCountry: "País donde se usa el servicio",
  items: "Detalle",
  paymentMethod: "Forma de pago",
  installments: "Cuotas",
};

/** Etiqueta de un error por campo, también para ítems y cuotas ("Ítem 2: Precio"). */
export function fieldLabel(key) {
  if (LABELS[key]) return LABELS[key];
  const item = /^items\.(\d+)\.(\w+)$/.exec(key);
  if (item) return `Ítem ${Number(item[1]) + 1}: ${{ description: "Descripción", quantity: "Cantidad", unitPrice: "Precio" }[item[2]] ?? item[2]}`;
  const cuota = /^installments\.(\d+)\.(\w+)$/.exec(key);
  if (cuota) return `Cuota ${Number(cuota[1]) + 1}: ${cuota[2] === "amount" ? "Importe" : "Vencimiento"}`;
  return key;
}

const LIMA_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Lima", year: "numeric", month: "2-digit", day: "2-digit" });
export const todayLima = (now = new Date()) => LIMA_DATE.format(now);

export const emptyItem = () => ({ description: "", code: "", unitCode: "NIU", quantity: "1", unitPrice: "", affectationType: "10" });

export function emptyEmissionForm(today = todayLima(), cpeType = "01") {
  return {
    cpeType,
    series: "",
    issueDate: today,
    currency: "PEN",
    exchangeRate: "",
    priceIncludesIgv: true,
    client: { docType: cpeType === "01" ? "6" : "1", docNumber: "", name: "", address: "", email: "", countryCode: "" },
    operationType: "0200",
    serviceUseCountry: "",
    items: [emptyItem()],
    paymentMethod: "CONTADO",
    installments: [],
  };
}

/** Hay algo que perder si se escribió un cliente, un ítem o cuotas. */
export function isEmissionFormDirty(form) {
  const c = form.client;
  return Boolean(c.docNumber.trim() || c.name.trim() || c.address.trim() || c.email.trim()
    || form.items.some((item) => item.description.trim() || String(item.unitPrice).trim())
    || form.installments.length);
}

export const isExportForm = (form) => form.cpeType === "01" && form.items.some((item) => item.affectationType === EXPORT);

const RUC_WEIGHTS = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
export function validRuc(ruc) {
  if (!/^(10|15|17|20)\d{9}$/.test(ruc)) return false;
  const sum = RUC_WEIGHTS.reduce((acc, weight, i) => acc + Number(ruc[i]) * weight, 0);
  const rest = 11 - (sum % 11);
  return (rest === 10 ? 0 : rest === 11 ? 1 : rest) === Number(ruc[10]);
}

/** Error del número de documento, o "" si está bien. Igual que el motor tributario. */
export function docNumberError(docType, value, { isExport = false } = {}) {
  const number = String(value ?? "").trim();
  if (docType === "0" && !isExport) return "";
  if (!number) return "Escribe el número de documento.";
  if (docType === "6") {
    if (!/^\d{11}$/.test(number)) return "El RUC tiene 11 dígitos.";
    return validRuc(number) ? "" : "Ese RUC no existe: revisa los dígitos (el último es de verificación).";
  }
  if (docType === "1") return /^\d{8}$/.test(number) ? "" : "El DNI tiene 8 dígitos.";
  if (docType === "4") return /^\d{8,12}$/.test(number) ? "" : "El carné de extranjería tiene de 8 a 12 dígitos.";
  if (docType === "7") return /^[A-Za-z0-9]{6,12}$/.test(number) ? "" : "El pasaporte tiene de 6 a 12 letras o dígitos.";
  if (docType === "0") return /^[A-Za-z0-9-]{1,15}$/.test(number) ? "" : "Hasta 15 letras, dígitos o guiones.";
  return "Elige el tipo de documento.";
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const decimal = (value, places) => new RegExp(`^\\d{1,12}(\\.\\d{1,${places}})?$`).test(String(value ?? "").trim());

/** Pasa "1,250.50" o "1250,5" a "1250.50"-compatible: se aceptan coma o punto decimal, sin miles. */
export function normalizeAmount(value) {
  const text = String(value ?? "").trim().replace(/\s/g, "");
  if (/^\d+,\d+$/.test(text)) return text.replace(",", ".");
  return text;
}

/**
 * Errores por campo. `knownSeries` son las series activas del tipo elegido.
 * `totalPagar` (de la vista previa) permite comprobar que las cuotas sumen el total.
 */
export function validateEmissionForm(form, { knownSeries = [], totalPagar } = {}) {
  const errors = {};
  const isExport = isExportForm(form);
  if (!form.series) errors.series = knownSeries.length ? "Elige la serie." : "No hay series activas para este comprobante. Agrégalas en Configuración › Series.";
  else if (knownSeries.length && !knownSeries.includes(form.series)) errors.series = "Esa serie no está activa para este comprobante.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.issueDate)) errors.issueDate = "Elige la fecha de emisión.";
  if (form.currency === "USD") {
    const rate = normalizeAmount(form.exchangeRate);
    if (!rate) errors.exchangeRate = "Escribe el tipo de cambio del día (por ejemplo 3.750).";
    else if (!decimal(rate, 3) || Number(rate) <= 0) errors.exchangeRate = "Usa un número con hasta 3 decimales, por ejemplo 3.750.";
  }

  const c = form.client;
  const allowed = docTypesFor(form.cpeType, isExport);
  if (!allowed.includes(c.docType)) {
    errors["client.docType"] = form.cpeType === "01"
      ? (isExport ? "En exportación el cliente es un no domiciliado: usa su documento tributario o pasaporte." : "La factura se emite a un cliente con RUC.")
      : "Elige el tipo de documento.";
  } else {
    const docError = docNumberError(c.docType, c.docNumber, { isExport });
    if (docError) errors["client.docNumber"] = docError;
  }
  const unidentified = c.docType === "0" && !isExport;
  const name = c.name.trim();
  if (!unidentified || name) {
    if (!name) errors["client.name"] = form.cpeType === "01" ? "Escribe la razón social del cliente." : "Escribe el nombre del cliente.";
    else if (name.length < 3) errors["client.name"] = "Escribe al menos 3 caracteres (SUNAT rechaza nombres más cortos).";
  }
  if (c.email.trim() && !EMAIL.test(c.email.trim())) errors["client.email"] = "Revisa el correo; debe tener la forma nombre@dominio.pe.";
  if (isExport && c.countryCode.trim() && !/^[A-Za-z]{2}$/.test(c.countryCode.trim())) errors["client.countryCode"] = "Usa el código de 2 letras, por ejemplo US.";

  if (isExport) {
    if (form.items.some((item) => item.affectationType !== EXPORT)) errors.items = "En una exportación todas las líneas son de exportación: no se mezclan con ventas internas ni gratuitas.";
    if (!EXPORT_OPERATIONS.some((op) => op.code === form.operationType)) errors.operationType = "Elige el tipo de exportación.";
    else if (needsServiceCountry(form.operationType)) {
      const country = form.serviceUseCountry.trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) errors.serviceUseCountry = "Escribe el país con su código de 2 letras, por ejemplo US.";
      else if (country === "PE") errors.serviceUseCountry = "El servicio exportado se usa fuera del Perú: no puede ser PE.";
    }
  }
  if (form.cpeType === "03" && form.items.some((item) => item.affectationType === EXPORT)) errors.items = "La exportación se emite con factura.";

  if (form.items.length === 0) errors.items = "Agrega al menos un ítem.";
  if (form.items.length > MAX_ITEMS) errors.items = `Se admiten como máximo ${MAX_ITEMS} ítems.`;
  form.items.forEach((item, index) => {
    if (!item.description.trim()) errors[`items.${index}.description`] = "Escribe qué vendes.";
    const quantity = normalizeAmount(item.quantity);
    if (!decimal(quantity, 10) || Number(quantity) <= 0) errors[`items.${index}.quantity`] = "La cantidad debe ser mayor a cero.";
    const price = normalizeAmount(item.unitPrice);
    if (!price) errors[`items.${index}.unitPrice`] = isGratuitous(item.affectationType) ? "Escribe el valor referencial (lo que costaría)." : "Escribe el precio.";
    else if (!decimal(price, 10)) errors[`items.${index}.unitPrice`] = "Usa un número sin separador de miles, por ejemplo 1250.50.";
    else if (Number(price) <= 0) errors[`items.${index}.unitPrice`] = isGratuitous(item.affectationType) ? "El valor referencial debe ser mayor a cero." : "El precio debe ser mayor a cero.";
  });

  if (form.paymentMethod === "CREDITO") {
    if (form.cpeType !== "01") errors.paymentMethod = "La venta al crédito con cuotas se emite con factura.";
    else if (form.installments.length === 0) errors.installments = "Agrega al menos una cuota (SUNAT exige monto y vencimiento de cada una).";
    else if (form.installments.length > MAX_INSTALLMENTS) errors.installments = `Se admiten como máximo ${MAX_INSTALLMENTS} cuotas.`;
    form.installments.forEach((cuota, index) => {
      const amount = normalizeAmount(cuota.amount);
      if (!decimal(amount, 2) || Number(amount) <= 0) errors[`installments.${index}.amount`] = "Importe mayor a cero, con hasta 2 decimales.";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cuota.dueDate)) errors[`installments.${index}.dueDate`] = "Elige el vencimiento.";
      else if (cuota.dueDate <= form.issueDate) errors[`installments.${index}.dueDate`] = "Debe vencer después de la fecha de emisión.";
    });
    if (totalPagar !== undefined && !errors.installments && form.installments.every((_, i) => !errors[`installments.${i}.amount`])) {
      const diff = cents(totalPagar) - form.installments.reduce((acc, cuota) => acc + cents(normalizeAmount(cuota.amount)), 0);
      if (diff !== 0) errors.installments = `Las cuotas deben sumar el total (${fromCents(cents(totalPagar))}); ${diff > 0 ? "faltan" : "sobran"} ${fromCents(Math.abs(diff))}.`;
    }
  }
  return errors;
}

/** Errores que no dependen del total: si no hay ninguno, vale la pena pedir la vista previa. */
export function canPreview(errors) {
  return Object.keys(errors).every((key) => key === "installments");
}

export function cents(value) {
  const [whole, fraction = ""] = String(value).split(".");
  return Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
}
export const fromCents = (value) => `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;

function addMonths(isoDate, months) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, last));
  return target.toISOString().slice(0, 10);
}

/** Reparte el total en `count` cuotas mensuales; la última absorbe los céntimos. */
export function splitInstallments(total, count, issueDate) {
  const n = Math.max(1, Math.min(MAX_INSTALLMENTS, Math.floor(Number(count)) || 1));
  const all = cents(total);
  const each = Math.floor(all / n);
  return Array.from({ length: n }, (_, index) => ({
    amount: fromCents(index === n - 1 ? all - each * (n - 1) : each),
    dueDate: addMonths(issueDate, index + 1),
  }));
}

/** Cuerpo de POST /cpe y /cpe/preview a partir del formulario. */
export function emissionBody(form) {
  const isExport = isExportForm(form);
  const c = form.client;
  const client = { docType: c.docType };
  const number = c.docNumber.trim();
  if (number) client.docNumber = c.docType === "7" || c.docType === "0" ? number.toUpperCase() : number;
  if (c.name.trim()) client.name = c.name.trim().replace(/\s+/g, " ");
  if (c.address.trim()) client.address = c.address.trim();
  if (c.email.trim()) client.email = c.email.trim().toLowerCase();
  if (isExport && c.countryCode.trim()) client.countryCode = c.countryCode.trim().toUpperCase();

  const body = {
    cpeType: form.cpeType,
    series: form.series,
    issueDate: form.issueDate,
    currency: form.currency,
    client,
    paymentMethod: form.cpeType === "01" ? form.paymentMethod : "CONTADO",
    items: form.items.map((item) => {
      const line = {
        description: item.description.trim(),
        unitCode: item.unitCode,
        quantity: normalizeAmount(item.quantity),
        unitPrice: normalizeAmount(item.unitPrice),
        // Gratuitas y exportación no llevan IGV: el valor ingresado es el valor sin impuesto.
        priceIncludesIgv: item.affectationType === "10" ? form.priceIncludesIgv : false,
        affectationType: item.affectationType,
      };
      if (item.code.trim()) line.code = item.code.trim();
      return line;
    }),
  };
  if (form.currency === "USD") body.exchangeRate = normalizeAmount(form.exchangeRate);
  if (isExport) {
    body.operationType = form.operationType;
    if (needsServiceCountry(form.operationType)) body.serviceUseCountry = form.serviceUseCountry.trim().toUpperCase();
  }
  if (body.paymentMethod === "CREDITO") {
    body.installments = form.installments.map((cuota) => ({ amount: normalizeAmount(cuota.amount), dueDate: cuota.dueDate }));
  }
  return body;
}

/** Mensaje del motor ("Errores de validación del comprobante:\n- a\n- b") en lista. */
export function splitServerMessage(message) {
  const text = String(message ?? "");
  const parts = text.split(/\n-\s*/);
  if (parts.length <= 1) return { title: text, items: [] };
  return { title: parts[0].replace(/:$/, "").trim() || "Revisa el comprobante", items: parts.slice(1).map((part) => part.trim()).filter(Boolean) };
}

const MONEY = new Intl.NumberFormat("es-PE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const currencySymbol = (currency) => (currency === "USD" ? "US$" : "S/");
export const formatMoney = (amount, currency = "PEN") => `${currencySymbol(currency)} ${MONEY.format(Number(amount ?? 0))}`;

/** Filas de totales para la vista previa: solo las que tienen importe, en el orden del comprobante impreso. */
export function totalRows(totals) {
  const rows = [
    ["operacionesGravadas", "Op. gravadas"],
    ["operacionesExoneradas", "Op. exoneradas"],
    ["operacionesInafectas", "Op. inafectas"],
    ["operacionesExportacion", "Op. exportación"],
    ["operacionesGratuitas", "Op. gratuitas (no se cobran)"],
    ["totalDescuentos", "Descuentos"],
    ["montoIgv", "IGV 18%"],
  ];
  const result = rows.filter(([key]) => totals[key] !== undefined && Number(totals[key]) !== 0).map(([key, label]) => ({ key, label, amount: totals[key] }));
  if (totals.igvGratuitas && Number(totals.igvGratuitas) !== 0) {
    result.push({ key: "igvGratuitas", label: "IGV de gratuitas (lo asume el emisor)", amount: totals.igvGratuitas });
  }
  return result;
}

/** Nombre del archivo que se descarga: F001-00000005.pdf / -ticket.pdf / .xml */
export function downloadName(fullNumber, kind) {
  if (kind === "ticket") return `${fullNumber}-ticket.pdf`;
  if (kind === "xml") return `${fullNumber}.xml`;
  return `${fullNumber}.pdf`;
}
