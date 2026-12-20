/**
 * Lógica pura de Configuración › Usuarios (sin DOM, probada con Vitest).
 * Replica las reglas de membresía de la API para no ofrecer cambios que serían rechazados;
 * la API vuelve a validar todo con las filas de la empresa bloqueadas.
 */

export const ROLES = ["OWNER", "ADMIN", "ACCOUNTANT", "BILLING", "VIEWER"];

export const ROLE_LABELS = {
  OWNER: "Titular",
  ADMIN: "Administrador",
  ACCOUNTANT: "Contador",
  BILLING: "Facturador",
  VIEWER: "Consulta",
};

/** Qué puede hacer cada rol, en palabras de quien lo asigna. */
export const ROLE_DESCRIPTIONS = {
  OWNER: "Todo, incluido dar o quitar el rol de titular. La empresa siempre tiene al menos uno.",
  ADMIN: "Todo menos tocar a los titulares: datos de la empresa, series, certificado y Clave SOL, usuarios, ventas, compras y contabilidad.",
  ACCOUNTANT: "Compras, SIRE, libros y cierres contables. Ve ventas y el estado del certificado; no emite comprobantes.",
  BILLING: "Emite comprobantes, los envía a SUNAT y comunica bajas. Ve el estado del certificado; no ve compras ni contabilidad.",
  VIEWER: "Solo consulta empresa, series, ventas, compras y contabilidad. No cambia nada.",
};

export const LABELS = { email: "Correo", role: "Rol" };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const rank = (role) => (role ? ROLES.indexOf(role) : ROLES.length);

export const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();

export function validateMemberForm({ email, role }, members = []) {
  const errors = {};
  const value = normalizeEmail(email);
  if (!value) errors.email = "Escribe el correo con el que la persona entra a AYSunat.";
  else if (value.length > 254 || !EMAIL.test(value)) errors.email = "Revisa el correo; debe tener la forma nombre@dominio.pe.";
  else if (members.some((member) => normalizeEmail(member.email) === value)) errors.email = "Esa persona ya pertenece a la empresa; cambia su rol en la lista.";
  if (!ROLES.includes(role)) errors.role = "Elige un rol.";
  return errors;
}

export const ownerCount = (members) => members.filter((member) => member.role === "OWNER").length;

/** Roles que quien administra puede dar al agregar a alguien. */
export function assignableRoles(actorRole) {
  if (actorRole === "OWNER") return [...ROLES];
  if (actorRole === "ADMIN") return ROLES.filter((role) => role !== "OWNER");
  return [];
}

/**
 * Qué puede hacer quien mira la lista con un miembro concreto.
 * Devuelve los roles que puede elegir (incluido el actual), si puede quitarlo y, si no, por qué.
 */
export function memberActions({ actorRole, actorId, canManage }, member, members) {
  const self = member.userId === actorId;
  const owners = ownerCount(members);
  const lastOwner = member.role === "OWNER" && owners <= 1;
  const result = { self, roles: [member.role], canRemove: false, canLeave: false, note: "" };

  if (self) {
    result.canLeave = !lastOwner;
    if (lastOwner) result.note = "Eres el único titular: para salir o cambiar tu rol, primero nombra a otro titular.";
  }
  if (!canManage) return result;

  if (member.role === "OWNER" && actorRole !== "OWNER") {
    result.note = "Solo un titular puede cambiar o quitar a otro titular.";
    return result;
  }
  let roles = assignableRoles(actorRole);
  if (self) roles = roles.filter((role) => rank(role) >= rank(member.role));
  if (lastOwner) roles = roles.filter((role) => role === "OWNER");
  result.roles = roles.includes(member.role) ? roles : [member.role, ...roles];
  result.canRemove = !self && !lastOwner;
  if (!self && lastOwner) result.note = "Es el único titular; la empresa debe conservar al menos uno.";
  return result;
}

/** Aviso antes de confirmar un cambio de rol. */
export function roleChangeWarning({ self, from, to }) {
  if (self && rank(to) > rank(from)) return `Vas a bajar tu propio rol a ${ROLE_LABELS[to]}. No podrás volver a subirlo tú mismo.`;
  if (to === "OWNER") return "El titular puede hacer todo, incluso quitarte a ti como titular.";
  return "";
}

/** Titular primero, luego por rol y nombre. */
export function sortMembers(members) {
  return [...members].sort((a, b) => rank(a.role) - rank(b.role) || displayMember(a).localeCompare(displayMember(b), "es"));
}

export const displayMember = (member) => member.fullName || member.email || "";

const DATE_TIME = new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const DATE = new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "2-digit", month: "2-digit", year: "numeric" });
export const formatDateTime = (iso) => (iso ? DATE_TIME.format(new Date(iso)).replace(",", "") : "—");
export const formatDate = (iso) => (iso ? DATE.format(new Date(iso)) : "—");

/** Texto de un evento del historial; `name(userId)` resuelve nombres. */
export function describeMembershipEvent(event, name) {
  const who = name(event.userId);
  const label = (role) => ROLE_LABELS[role] ?? role;
  if (!event.previousRole && event.newRole) return { action: "Agregado", detail: `${who} como ${label(event.newRole)}` };
  if (event.previousRole && !event.newRole) {
    return { action: event.actorUserId === event.userId ? "Salió" : "Retirado", detail: `${who} (era ${label(event.previousRole)})` };
  }
  return { action: "Cambio de rol", detail: `${who}: ${label(event.previousRole)} → ${label(event.newRole)}` };
}

/** Últimos `limit` eventos, más recientes primero. */
export function recentEvents(events, limit = 30) {
  return [...events].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}
