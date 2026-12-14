/**
 * Reglas del formulario de empresa. Son las mismas que aplica la API
 * (src/api/routes/companies.routes.ts y validateRuc): el navegador avisa antes de enviar,
 * pero la API vuelve a validar todo.
 */

export const TAX_REGIMES = [
  { code: "RMT", label: "Régimen MYPE Tributario" },
  { code: "RER", label: "Régimen Especial de Renta" },
  { code: "RG", label: "Régimen General" },
  { code: "NRUS", label: "Nuevo RUS" },
];

/** Campos editables, en el orden del formulario. */
export const COMPANY_FIELDS = [
  "legalName", "tradeName", "taxRegime",
  "addressLine", "ubigeo", "department", "province", "district",
  "establishmentCode",
  "isActive", "isHabido",
];

const MAX = { legalName: 300, tradeName: 300, addressLine: 300, department: 100, province: 100, district: 100 };
const BOOLEAN_FIELDS = new Set(["isActive", "isHabido"]);

/** Valores del formulario a partir de la empresa devuelta por la API. */
export function formFromCompany(company = {}) {
  return {
    ruc: company.ruc ?? "",
    legalName: company.legalName ?? "",
    tradeName: company.tradeName ?? "",
    taxRegime: company.taxRegime ?? "",
    addressLine: company.addressLine ?? "",
    ubigeo: company.ubigeo ?? "",
    department: company.department ?? "",
    province: company.province ?? "",
    district: company.district ?? "",
    establishmentCode: company.establishmentCode ?? "0000",
    isActive: company.isActive !== false,
    isHabido: company.isHabido !== false,
  };
}

/** Mismo cálculo que validateRuc del motor tributario. */
export function rucError(ruc) {
  const value = String(ruc ?? "").trim();
  if (!value) return "Ingresa el RUC.";
  if (!/^\d{11}$/.test(value)) return "El RUC debe tener 11 dígitos.";
  if (!["10", "15", "17", "20"].includes(value.slice(0, 2))) return "El RUC debe empezar con 10, 15, 17 o 20.";
  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const sum = weights.reduce((total, weight, index) => total + Number(value[index]) * weight, 0);
  const remainder = 11 - (sum % 11);
  const check = remainder === 10 ? 0 : remainder === 11 ? 1 : remainder;
  return check === Number(value[10]) ? null : "El dígito verificador del RUC no es válido. Revisa el número.";
}

const text = (value) => String(value ?? "").trim();

/**
 * Errores por campo ({ campo: mensaje }); objeto vacío si todo está bien.
 * @param {"create" | "update"} mode  al registrar también se valida el RUC
 */
export function validateCompanyForm(values, mode = "update") {
  const errors = {};
  const required = (field, message) => {
    if (!text(values[field])) errors[field] = message;
    else if (MAX[field] && text(values[field]).length > MAX[field]) errors[field] = `Máximo ${MAX[field]} caracteres.`;
  };

  if (mode === "create") {
    const problem = rucError(values.ruc);
    if (problem) errors.ruc = problem;
  }
  required("legalName", "Ingresa la razón social tal como figura en la Ficha RUC.");
  if (text(values.tradeName).length > MAX.tradeName) errors.tradeName = `Máximo ${MAX.tradeName} caracteres.`;
  if (!TAX_REGIMES.some((regime) => regime.code === values.taxRegime)) errors.taxRegime = "Elige el régimen tributario.";
  required("addressLine", "Ingresa la dirección del domicilio fiscal.");
  if (!/^\d{6}$/.test(text(values.ubigeo))) errors.ubigeo = "El ubigeo tiene 6 dígitos (p. ej. 150101 para Lima).";
  required("department", "Ingresa el departamento.");
  required("province", "Ingresa la provincia.");
  required("district", "Ingresa el distrito.");
  if (!/^\d{4}$/.test(text(values.establishmentCode))) errors.establishmentCode = "El código tiene 4 dígitos; 0000 es el domicilio fiscal.";
  return errors;
}

/**
 * Solo los campos que cambiaron, listos para PATCH /api/companies/:id.
 * Un nombre comercial borrado se envía como null.
 */
export function changedFields(original, values) {
  const patch = {};
  for (const field of COMPANY_FIELDS) {
    if (BOOLEAN_FIELDS.has(field)) {
      if (Boolean(values[field]) !== Boolean(original[field])) patch[field] = Boolean(values[field]);
      continue;
    }
    const next = text(values[field]);
    if (next === text(original[field])) continue;
    patch[field] = field === "tradeName" && next === "" ? null : next;
  }
  return patch;
}

/** Cuerpo para POST /api/companies. */
export function createBody(values) {
  const body = { ruc: text(values.ruc) };
  for (const field of COMPANY_FIELDS) {
    if (BOOLEAN_FIELDS.has(field)) continue;
    const value = text(values[field]);
    if (value) body[field] = value;
  }
  return body;
}
