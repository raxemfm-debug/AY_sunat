/**
 * Rutas con hash, para que el servidor solo tenga que entregar index.html:
 *   #/login
 *   #/empresas                       (lleva a la empresa activa)
 *   #/empresas/nueva                 (registrar una empresa)
 *   #/e/<companyId>/<pantalla>       (p. ej. #/e/7f3c.../ventas/comprobantes)
 * La empresa activa va en la dirección: un enlace copiado abre la misma empresa y pantalla.
 */

const COMPANY_ID = /^[A-Za-z0-9._-]{1,128}$/;
// Minúsculas, dígitos, guion y guion bajo (los IDs de comprobante en memoria usan "_").
const PATH_SEGMENT = /^[a-z0-9_-]{1,64}$/;

/** @typedef {{ name: "login" } | { name: "companies" } | { name: "new-company" } | { name: "company", companyId: string, path: string } | { name: "unknown" }} Route */

/** @returns {Route} */
export function parseHash(hash) {
  const raw = String(hash ?? "").replace(/^#/, "");
  const parts = raw.split("/").filter(Boolean);
  if (parts.length === 0) return { name: "unknown" };
  if (parts.length === 1 && parts[0] === "login") return { name: "login" };
  if (parts.length === 1 && parts[0] === "empresas") return { name: "companies" };
  if (parts.length === 2 && parts[0] === "empresas" && parts[1] === "nueva") return { name: "new-company" };
  if (parts[0] === "e" && parts.length >= 2) {
    let companyId;
    try {
      companyId = decodeURIComponent(parts[1]);
    } catch {
      return { name: "unknown" };
    }
    if (!COMPANY_ID.test(companyId)) return { name: "unknown" };
    const rest = parts.slice(2);
    if (rest.length > 4 || !rest.every((segment) => PATH_SEGMENT.test(segment))) return { name: "unknown" };
    return { name: "company", companyId, path: rest.join("/") };
  }
  return { name: "unknown" };
}

export function companyHref(companyId, path) {
  const suffix = path ? `/${path}` : "";
  return `#/e/${encodeURIComponent(companyId)}${suffix}`;
}

export const LOGIN_HREF = "#/login";
export const COMPANIES_HREF = "#/empresas";
export const NEW_COMPANY_HREF = "#/empresas/nueva";
