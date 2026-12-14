/**
 * Empresa activa: la que pide la dirección si el usuario tiene acceso; si no, la última usada
 * en este navegador; si no, la primera por razón social. Nunca una empresa ajena.
 */

/** @typedef {{ companyId: string, ruc: string, legalName: string, role: string, roleLabel: string, permissions: string[] }} AccessibleCompany */

export function sortCompanies(companies) {
  return [...companies].sort((a, b) => a.legalName.localeCompare(b.legalName, "es"));
}

/** @returns {AccessibleCompany | null} */
export function resolveActiveCompany(companies, requestedId, storedId) {
  const list = sortCompanies(companies ?? []);
  const byId = (id) => (id ? list.find((company) => company.companyId === id) ?? null : null);
  return byId(requestedId) ?? byId(storedId) ?? list[0] ?? null;
}

function normalize(text) {
  return String(text ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

/** Filtra por razón social o RUC, sin distinguir mayúsculas ni tildes. */
export function filterCompanies(companies, query) {
  const needle = normalize(query);
  const list = sortCompanies(companies ?? []);
  if (!needle) return list;
  return list.filter((company) => normalize(company.legalName).includes(needle) || company.ruc.includes(needle));
}

const STORAGE_PREFIX = "aysunat.empresaActiva.";

export function readStoredCompany(storage, userId) {
  try {
    return storage?.getItem(STORAGE_PREFIX + userId) ?? null;
  } catch {
    return null;
  }
}

export function storeActiveCompany(storage, userId, companyId) {
  try {
    storage?.setItem(STORAGE_PREFIX + userId, companyId);
  } catch {
    // Almacenamiento bloqueado (modo privado): la empresa sigue en la dirección.
  }
}
