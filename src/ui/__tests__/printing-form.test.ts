import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parseBrandingSettings } from "../../modules/branding/branding-input.js";

let form: any;
beforeAll(async () => {
  form = await import(pathToFileURL(resolve(import.meta.dirname, "../app/printing-form.js")).href);
});

const view = {
  settings: {
    primaryColor: "#0A7C4E",
    slogan: "Calidad que se nota",
    phone: "(01) 456-7890",
    bankAccounts: [{ bank: "BCP", currency: "PEN", accountNumber: "191-12345678-0-99" }],
  },
};

describe("formulario de impresión", () => {
  it("convierte la respuesta de la API en un formulario completo y vuelve al mismo cuerpo", () => {
    const values = form.formFromBranding(view);
    expect(values).toMatchObject({ primaryColor: "#0A7C4E", accentColor: "", email: "", commercialFooter: "" });
    expect(values.bankAccounts).toEqual([{ bank: "BCP", currency: "PEN", accountType: "", accountNumber: "191-12345678-0-99", cci: "" }]);
    expect(form.brandingBody(values)).toEqual(view.settings);
    expect(form.formFromBranding(undefined).bankAccounts).toEqual([]);
  });

  it("limpia espacios, pone colores en mayúsculas, quita guiones del CCI y descarta filas vacías", () => {
    const values = {
      ...form.formFromBranding({}),
      primaryColor: " #0a7c4e ",
      email: "  ventas@empresa.pe ",
      bankAccounts: [
        { bank: " BBVA ", currency: "USD", accountType: "Ahorros", accountNumber: " 0011-0123 ", cci: "011-123-000100012345-67" },
        { ...form.emptyAccount() },
      ],
    };
    expect(form.brandingBody(values)).toEqual({
      primaryColor: "#0A7C4E",
      email: "ventas@empresa.pe",
      bankAccounts: [{ bank: "BBVA", currency: "USD", accountType: "Ahorros", accountNumber: "0011-0123", cci: "01112300010001234567" }],
    });
  });

  it("marca los mismos errores que la API, con el índice de la fila en pantalla", () => {
    const values = {
      ...form.formFromBranding({}),
      primaryColor: "verde",
      phone: "12",
      email: "ventas@",
      website: "no es web",
      bankAccounts: [{ ...form.emptyAccount() }, { bank: "", currency: "PEN", accountType: "", accountNumber: "abc", cci: "123" }],
    };
    expect(Object.keys(form.validateBrandingForm(values)).sort()).toEqual(
      ["bankAccounts.1.accountNumber", "bankAccounts.1.bank", "bankAccounts.1.cci", "email", "phone", "primaryColor", "website"].sort(),
    );
    const account = { bank: "BCP", currency: "PEN", accountType: "", accountNumber: "19112345678099", cci: "" };
    expect(form.validateBrandingForm({ ...form.formFromBranding({}), bankAccounts: Array(5).fill(account) }).bankAccounts).toMatch(/4/);
  });

  it("lo que el formulario acepta, la API también lo acepta", () => {
    const values = {
      ...form.formFromBranding(view),
      accentColor: "#2563eb",
      commercialAddress: "Jr. Comercio 123, Miraflores",
      whatsapp: "+51 987 654 321",
      email: "ventas@empresa.pe",
      website: "https://www.empresa.pe/tienda",
      socialMedia: "@empresa",
      commercialFooter: "Gracias por su compra\nNo se aceptan devoluciones",
    };
    expect(form.validateBrandingForm(values)).toEqual({});
    expect(() => parseBrandingSettings(form.brandingBody(values))).not.toThrow();
  });

  it("revisa tipo y peso del logo antes de subirlo", () => {
    expect(form.logoFileError(undefined)).toMatch(/Elige/);
    expect(form.logoFileError({ type: "image/svg+xml", size: 100 })).toMatch(/PNG o JPG/);
    expect(form.logoFileError({ type: "image/png", size: 301 * 1024 })).toMatch(/300 KB/);
    expect(form.logoFileError({ type: "image/jpeg", size: 120 * 1024 })).toBeNull();
  });

  it("detecta cambios sin guardar comparando lo que se enviaría", () => {
    const original = form.formFromBranding(view);
    expect(form.sameForm(original, { ...original, slogan: "Calidad que se nota  " })).toBe(true);
    expect(form.sameForm(original, { ...original, slogan: "Otro" })).toBe(false);
    expect(form.sameForm(original, { ...original, bankAccounts: [...original.bankAccounts, form.emptyAccount()] })).toBe(true);
  });
});
