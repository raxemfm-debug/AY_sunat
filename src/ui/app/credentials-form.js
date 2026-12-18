/**
 * Lógica pura de Configuración › Certificado y Clave SOL (sin DOM, probada con Vitest).
 * Las reglas replican las de la API para avisar antes de enviar; la API vuelve a validar todo.
 * Nada de aquí guarda contraseñas: solo revisa lo que la persona escribió antes de enviarlo.
 */

export const MAX_PFX_BYTES = 64 * 1024;
export const MAX_CERT_PASSWORD = 200;
export const MAX_SOL_PASSWORD = 100;
const SOL_USER_PATTERN = /^[A-Z0-9]{3,30}$/;
const CERT_EXTENSIONS = /\.(pfx|p12)$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export const LABELS = {
  file: "Archivo del certificado",
  password: "Contraseña del certificado",
  solUser: "Usuario SOL",
  solPassword: "Clave SOL",
};

export const CERTIFICATE_STATUS = {
  VALID: { label: "Vigente", tone: "ok" },
  EXPIRING_SOON: { label: "Vence pronto", tone: "pending" },
  EXPIRED: { label: "Vencido", tone: "error" },
};

/** Errores del formulario del certificado; `file` es { name, size } o null. */
export function validateCertificateForm({ file, password }) {
  const errors = {};
  if (!file) errors.file = "Elige el archivo .pfx o .p12 de tu certificado digital.";
  else if (!CERT_EXTENSIONS.test(file.name ?? "")) errors.file = "El archivo debe terminar en .pfx o .p12.";
  else if (!file.size) errors.file = "El archivo está vacío.";
  else if (file.size > MAX_PFX_BYTES) errors.file = `El archivo pesa ${formatKb(file.size)}; el máximo es 64 KB. Revisa que sea el certificado y no otro archivo.`;
  if (String(password ?? "").length > MAX_CERT_PASSWORD) errors.password = `Máximo ${MAX_CERT_PASSWORD} caracteres.`;
  return errors;
}

/**
 * Usuario SOL como lo guarda la API: en mayúsculas y sin el RUC delante
 * (SUNAT recibe RUC + usuario; el RUC se añade al enviar).
 */
export function normalizeSolUser(value, ruc) {
  let user = String(value ?? "").trim().toUpperCase();
  if (ruc && user.length > 11 && user.startsWith(ruc)) user = user.slice(11);
  return user;
}

/** Errores del formulario SOL. */
export function validateSolForm({ solUser, solPassword }, ruc) {
  const errors = {};
  const user = normalizeSolUser(solUser, ruc);
  if (!user) errors.solUser = "Escribe el usuario secundario SOL.";
  else if (!SOL_USER_PATTERN.test(user)) errors.solUser = "Usa entre 3 y 30 letras o números, sin espacios ni símbolos.";
  const password = String(solPassword ?? "");
  if (!password) errors.solPassword = "Escribe la Clave SOL del usuario secundario.";
  else if (password.length > MAX_SOL_PASSWORD) errors.solPassword = `Máximo ${MAX_SOL_PASSWORD} caracteres.`;
  else if (CONTROL_CHARS.test(password)) errors.solPassword = "La clave no puede tener saltos de línea ni tabulaciones.";
  return errors;
}

/** Avisos antes de guardar el usuario SOL (no bloquean). */
export function solUserNotes(solUser, ruc) {
  const raw = String(solUser ?? "").trim().toUpperCase();
  const notes = [];
  if (ruc && raw.length > 11 && raw.startsWith(ruc)) notes.push(`No hace falta el RUC: se guardará como ${raw.slice(11)} y AYSunat añade el RUC al enviar.`);
  if (normalizeSolUser(raw, ruc) === "MODDATOS") notes.push("MODDATOS es el usuario de pruebas de SUNAT: solo sirve en el entorno beta, no para emitir de verdad.");
  return notes;
}

/** Contenido de un archivo (ArrayBuffer o Uint8Array) en base64, para el cuerpo de la API. */
export function toBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const DATE = new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric" });
const DATE_TIME = new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

/** Fecha en hora de Lima (dd/mm/aaaa). */
export const formatDate = (iso) => (iso ? DATE.format(new Date(iso)) : "—");
/** Fecha y hora en hora de Lima (dd/mm/aaaa hh:mm). */
export const formatDateTime = (iso) => (iso ? DATE_TIME.format(new Date(iso)).replace(",", "") : "—");

export function formatKb(bytes) {
  return `${(bytes / 1024).toLocaleString("es-PE", { maximumFractionDigits: 1 })} KB`;
}

/** Texto de vigencia: "Vence en 45 días", "Vence mañana", "Venció el 01/03/2026". */
export function expiryText(info) {
  if (!info) return "";
  if (info.status === "EXPIRED") return `Venció el ${formatDate(info.validTo)}`;
  const days = Number(info.daysToExpiry);
  if (!Number.isFinite(days)) return "";
  if (days <= 0) return "Vence hoy";
  if (days === 1) return "Vence mañana";
  return `Vence en ${days} días`;
}

/** Valor de un atributo del titular o emisor, p. ej. CN de "CN=JOSE ..., O=..., C=PE". */
export function distinguishedNamePart(dn, key) {
  for (const part of String(dn ?? "").split(/,\s*|\n/)) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim().toUpperCase() === key) return part.slice(index + 1).trim();
  }
  return "";
}

/** Nombre legible del titular o emisor (CN o, si no hay, O; si no, el texto completo). */
export const displayName = (dn) => distinguishedNamePart(dn, "CN") || distinguishedNamePart(dn, "O") || String(dn ?? "");

/** Huella SHA-256 en grupos de 4 para leerla y compararla con la del proveedor. */
export function formatFingerprint(hex) {
  return String(hex ?? "").toUpperCase().match(/.{1,4}/g)?.join(" ") ?? "";
}

const EVENT_LABELS = {
  CERTIFICATE_SET: "Certificado guardado",
  CERTIFICATE_DELETED: "Certificado quitado",
  SOL_SET: "Usuario SOL guardado",
  SOL_DELETED: "Usuario SOL quitado",
  KEY_ROTATED: "Cifrado renovado",
};

/** Fila del historial: { label, detail }. Los detalles nunca contienen secretos. */
export function describeEvent(event) {
  const label = EVENT_LABELS[event.action] ?? event.action;
  const detail = event.detail ?? {};
  const parts = [];
  if (event.action === "KEY_ROTATED") parts.push(event.kind === "CERTIFICATE" ? "Certificado" : "Usuario SOL");
  if (typeof detail.validTo === "string") parts.push(`vence el ${formatDate(detail.validTo)}`);
  if (typeof detail.fingerprintSha256 === "string") parts.push(`huella ${formatFingerprint(detail.fingerprintSha256.slice(0, 8))}…`);
  if (typeof detail.solUserHint === "string") parts.push(`usuario ${detail.solUserHint}`);
  return { label, detail: parts.join(" · ") };
}

/** Qué falta para poder enviar a SUNAT con las credenciales de la empresa. */
export function readiness(status) {
  const missing = [];
  if (!status?.certificate) missing.push("el certificado digital");
  else if (status.certificate.status === "EXPIRED") missing.push("un certificado vigente");
  if (!status?.sol) missing.push("el usuario secundario SOL");
  return missing;
}
