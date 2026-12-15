import { describe, expect, it } from "vitest";
import { BrandingValidationError, MAX_LOGO_BYTES, parseBrandingSettings, parseLogoDataUri } from "../branding-input.js";
import { inspectLogoImage } from "../logo-image.js";
import { dataUri, makeJpegHeader, makePng } from "./test-images.js";

function fieldsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof BrandingValidationError) return error.errors.map((e) => e.field);
    throw error;
  }
  throw new Error("se esperaba un error de validación");
}

describe("Datos comerciales para PDF y ticket", () => {
  it("normaliza colores, recorta textos y omite los vacíos", () => {
    const settings = parseBrandingSettings({
      primaryColor: "#0a7c4e",
      accentColor: "",
      slogan: "  Calidad que se nota  ",
      phone: "(01) 456-7890",
      whatsapp: "+51 987 654 321",
      email: "ventas@empresa.pe",
      website: "https://www.empresa.pe",
      commercialFooter: "Gracias por su compra\r\n\r\n\r\n\r\nNo se aceptan devoluciones",
      socialMedia: "   ",
      bankAccounts: [{ bank: "BCP", currency: "PEN", accountType: "Corriente", accountNumber: "191-12345678-0-99", cci: "002-191-001234567800-99" }],
    });
    expect(settings).toEqual({
      primaryColor: "#0A7C4E",
      slogan: "Calidad que se nota",
      phone: "(01) 456-7890",
      whatsapp: "+51 987 654 321",
      email: "ventas@empresa.pe",
      website: "https://www.empresa.pe",
      commercialFooter: "Gracias por su compra\n\nNo se aceptan devoluciones",
      bankAccounts: [{ bank: "BCP", currency: "PEN", accountType: "Corriente", accountNumber: "191-12345678-0-99", cci: "00219100123456780099" }],
    });
  });

  it("acepta un objeto vacío (se imprime con los valores por defecto)", () => {
    expect(parseBrandingSettings({})).toEqual({ bankAccounts: [] });
  });

  it("devuelve todos los errores juntos, con el campo de cada uno", () => {
    expect(fieldsOf(() => parseBrandingSettings({
      primaryColor: "verde",
      accentColor: "#12345",
      phone: "llámame",
      email: "ventas@",
      website: "no es web",
      slogan: "x".repeat(121),
      commercialAddress: "Línea 1\nLínea 2",
    }))).toEqual(["primaryColor", "accentColor", "slogan", "commercialAddress", "phone", "email", "website"]);
  });

  it("valida cada cuenta bancaria y el máximo de cuatro", () => {
    expect(fieldsOf(() => parseBrandingSettings({
      bankAccounts: [
        { bank: "", currency: "EUR", accountNumber: "abc", cci: "123" },
        { bank: "BBVA", currency: "USD", accountType: "Plazo fijo", accountNumber: "0011-0123-0100012345" },
      ],
    }))).toEqual([
      "bankAccounts.0.bank", "bankAccounts.0.currency", "bankAccounts.0.accountNumber", "bankAccounts.0.cci",
      "bankAccounts.1.accountType",
    ]);
    const account = { bank: "BCP", currency: "PEN", accountNumber: "19112345678099" };
    expect(fieldsOf(() => parseBrandingSettings({ bankAccounts: Array(5).fill(account) }))).toEqual(["bankAccounts"]);
    expect(parseBrandingSettings({ bankAccounts: Array(4).fill(account) }).bankAccounts).toHaveLength(4);
  });

  it("rechaza lo que no es un objeto", () => {
    expect(fieldsOf(() => parseBrandingSettings(null))).toEqual(["branding"]);
    expect(fieldsOf(() => parseBrandingSettings([]))).toEqual(["branding"]);
  });
});

describe("Logo", () => {
  it("lee formato y tamaño de PNG y JPEG por sus bytes", () => {
    expect(inspectLogoImage(makePng(120, 48))).toEqual({ mimeType: "image/png", width: 120, height: 48 });
    expect(inspectLogoImage(makeJpegHeader(640, 200))).toEqual({ mimeType: "image/jpeg", width: 640, height: 200 });
    expect(inspectLogoImage(Buffer.from("GIF89a......"))).toBeNull();
    expect(inspectLogoImage(makePng(120, 48).subarray(0, 20))).toBeNull();
  });

  it("acepta PNG y JPG dentro de los límites", () => {
    const png = parseLogoDataUri(dataUri(makePng(200, 80)));
    expect(png).toMatchObject({ mimeType: "image/png", width: 200, height: 80 });
    const jpg = parseLogoDataUri(dataUri(makeJpegHeader(400, 120), "image/jpg"));
    expect(jpg).toMatchObject({ mimeType: "image/jpeg", width: 400, height: 120 });
  });

  it("rechaza SVG, archivos disfrazados, tamaños fuera de rango y pesos excesivos", () => {
    const message = (value: unknown) => {
      try {
        parseLogoDataUri(value);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(message(undefined)).toMatch(/Elige una imagen/);
    expect(message("data:image/svg+xml;base64,PHN2Zy8+")).toMatch(/no SVG/);
    expect(message("https://example.com/logo.png")).toMatch(/data URI/);
    expect(message(dataUri(Buffer.from("<svg onload=alert(1)>"), "image/png"))).toMatch(/no es un PNG o JPG válido/);
    expect(message(dataUri(makePng(16, 16)))).toMatch(/mínimo es 32/);
    expect(message(dataUri(makeJpegHeader(2400, 300), "image/jpeg"))).toMatch(/máximo es 2000/);
    const heavy = Buffer.concat([makePng(64, 64), Buffer.alloc(MAX_LOGO_BYTES)]);
    expect(message(dataUri(heavy))).toMatch(/máximo es 300 KB/);
  });
});
