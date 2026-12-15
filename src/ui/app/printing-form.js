/**
 * Lógica pura del formulario "Logo y datos para PDF y ticket" (sin DOM, probada con Vitest).
 * Las reglas replican las de la API para avisar antes de enviar; la API vuelve a validar todo.
 */

export const MAX_BANK_ACCOUNTS = 4;
export const MAX_LOGO_BYTES = 300 * 1024;
export const LOGO_TYPES = ["image/png", "image/jpeg"];
export const ACCOUNT_TYPES = ["Corriente", "Ahorros", "Detracciones"];
export const DEFAULT_COLORS = { primaryColor: "#17365D", accentColor: "#2563EB" };

export const TEXT_FIELDS = ["slogan", "commercialAddress", "phone", "whatsapp", "email", "website", "socialMedia", "commercialFooter"];
const LIMITS = { slogan: 120, commercialAddress: 250, phone: 30, whatsapp: 30, email: 120, website: 150, socialMedia: 150, commercialFooter: 300 };

export const LABELS = {
  primaryColor: "Color principal",
  accentColor: "Color secundario",
  slogan: "Eslogan",
  commercialAddress: "Dirección comercial",
  phone: "Teléfono",
  whatsapp: "WhatsApp",
  email: "Correo",
  website: "Sitio web",
  socialMedia: "Redes sociales",
  commercialFooter: "Mensaje al pie",
};

const HEX = /^#[0-9A-Fa-f]{6}$/;
const PHONE = /^\+?[0-9()][0-9\s().-]{5,29}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const WEBSITE = /^(https?:\/\/)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(\/\S*)?$/;

/** Fila con algo escrito (la moneda sola no cuenta). */
const isFilled = (account) => Object.entries(account).some(([key, value]) => key !== "currency" && String(value ?? "").trim());

const emptyAccount = () => ({ bank: "", currency: "PEN", accountType: "", accountNumber: "", cci: "" });
export { emptyAccount };

/** Estado editable del formulario a partir de la respuesta de GET /branding. */
export function formFromBranding(view) {
  const settings = view?.settings ?? {};
  const form = {
    primaryColor: settings.primaryColor ?? "",
    accentColor: settings.accentColor ?? "",
    bankAccounts: (settings.bankAccounts ?? []).map((account) => ({ ...emptyAccount(), ...account, accountType: account.accountType ?? "", cci: account.cci ?? "" })),
  };
  for (const field of TEXT_FIELDS) form[field] = settings[field] ?? "";
  return form;
}

/** Cuerpo para PUT /branding (o la vista previa): sin espacios sobrantes ni campos vacíos. */
export function brandingBody(form) {
  const body = {};
  for (const field of ["primaryColor", "accentColor", ...TEXT_FIELDS]) {
    const value = typeof form[field] === "string" ? form[field].trim() : "";
    if (value) body[field] = field.endsWith("Color") ? value.toUpperCase() : value;
  }
  body.bankAccounts = (form.bankAccounts ?? [])
    .filter(isFilled)
    .map((account) => {
      const row = { bank: account.bank.trim(), currency: account.currency, accountNumber: account.accountNumber.trim() };
      if (account.accountType) row.accountType = account.accountType;
      const cci = String(account.cci ?? "").replace(/[\s-]/g, "");
      if (cci) row.cci = cci;
      return row;
    });
  return body;
}

/** Errores por campo ({ campo: mensaje }); las cuentas usan "bankAccounts.0.cci". */
export function validateBrandingForm(form) {
  const errors = {};
  for (const field of ["primaryColor", "accentColor"]) {
    const value = (form[field] ?? "").trim();
    if (value && !HEX.test(value)) errors[field] = "Usa un color hexadecimal de 6 dígitos, como #17365D.";
  }
  for (const field of TEXT_FIELDS) {
    const value = (form[field] ?? "").trim();
    if (!value) continue;
    if (value.length > LIMITS[field]) errors[field] = `Máximo ${LIMITS[field]} caracteres.`;
    else if ((field === "phone" || field === "whatsapp") && (!PHONE.test(value) || (value.match(/\d/g)?.length ?? 0) < 6)) {
      errors[field] = "Usa solo números, espacios, +, guiones o paréntesis (mínimo 6 dígitos).";
    } else if (field === "email" && !EMAIL.test(value)) errors[field] = "Escribe un correo válido, como ventas@empresa.pe.";
    else if (field === "website" && !WEBSITE.test(value)) errors[field] = "Escribe una dirección web, como www.empresa.pe.";
    else if (field !== "commercialFooter" && /[\r\n]/.test(value)) errors[field] = "Debe ir en una sola línea.";
  }
  const accounts = brandingBody(form).bankAccounts;
  if (accounts.length > MAX_BANK_ACCOUNTS) errors.bankAccounts = `Puedes mostrar hasta ${MAX_BANK_ACCOUNTS} cuentas.`;
  // Los índices son los de las filas en pantalla; las filas vacías no se envían ni se validan.
  (form.bankAccounts ?? []).forEach((account, index) => {
    if (!isFilled(account)) return;
    const key = (field) => `bankAccounts.${index}.${field}`;
    if (!account.bank.trim()) errors[key("bank")] = "Escribe el banco.";
    else if (account.bank.trim().length > 60) errors[key("bank")] = "Máximo 60 caracteres.";
    if (!/^[0-9][0-9 -]{5,33}$/.test(account.accountNumber.trim())) errors[key("accountNumber")] = "Usa solo números, espacios o guiones.";
    const cci = String(account.cci ?? "").replace(/[\s-]/g, "");
    if (cci && !/^\d{20}$/.test(cci)) errors[key("cci")] = "El CCI tiene 20 dígitos.";
  });
  return errors;
}

/** Comprueba el archivo elegido antes de subirlo; la API revisa además los bytes y las dimensiones. */
export function logoFileError(file) {
  if (!file) return "Elige una imagen.";
  if (!LOGO_TYPES.includes(file.type)) return "El logo debe ser PNG o JPG (no SVG, GIF ni WebP).";
  if (file.size > MAX_LOGO_BYTES) return `La imagen pesa ${Math.ceil(file.size / 1024)} KB; el máximo es 300 KB.`;
  return null;
}

export function sameForm(a, b) {
  return JSON.stringify(brandingBody(a)) === JSON.stringify(brandingBody(b));
}
