import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let form: any;
beforeAll(async () => {
  form = await import(pathToFileURL(resolve(import.meta.dirname, "../app/credentials-form.js")).href);
});

const RUC = "10445533811";

describe("formulario del certificado", () => {
  it("exige un .pfx o .p12 de hasta 64 KB", () => {
    expect(form.validateCertificateForm({ file: null, password: "" }).file).toMatch(/Elige/);
    expect(form.validateCertificateForm({ file: { name: "cert.pem", size: 10 }, password: "" }).file).toMatch(/\.pfx o \.p12/);
    expect(form.validateCertificateForm({ file: { name: "cert.pfx", size: 0 }, password: "" }).file).toMatch(/vacío/);
    expect(form.validateCertificateForm({ file: { name: "cert.P12", size: 70 * 1024 }, password: "" }).file).toMatch(/64 KB/);
    expect(form.validateCertificateForm({ file: { name: "empresa.P12", size: 4096 }, password: "" })).toEqual({});
  });

  it("acepta contraseña vacía pero no más de 200 caracteres", () => {
    expect(form.validateCertificateForm({ file: { name: "a.pfx", size: 1 }, password: "x".repeat(201) }).password).toMatch(/200/);
  });

  it("convierte el archivo a base64 sin perder bytes", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(Buffer.from(form.toBase64(bytes), "base64").equals(Buffer.from(bytes))).toBe(true);
    expect(form.toBase64(new Uint8Array([0x30, 0x82]).buffer)).toBe("MII=");
  });
});

describe("formulario del usuario SOL", () => {
  it("pide usuario y clave, y quita el RUC del inicio", () => {
    expect(form.validateSolForm({ solUser: "", solPassword: "" }, RUC)).toEqual({
      solUser: expect.stringMatching(/usuario/), solPassword: expect.stringMatching(/Clave SOL/),
    });
    expect(form.normalizeSolUser(` ${RUC}factura1 `, RUC)).toBe("FACTURA1");
    expect(form.validateSolForm({ solUser: `${RUC}FACTURA1`, solPassword: "clave" }, RUC)).toEqual({});
  });

  it("rechaza espacios, símbolos y claves con saltos de línea", () => {
    expect(form.validateSolForm({ solUser: "MI USER", solPassword: "x" }, RUC).solUser).toMatch(/sin espacios/);
    expect(form.validateSolForm({ solUser: "AB", solPassword: "x" }, RUC).solUser).toMatch(/entre 3 y 30/);
    expect(form.validateSolForm({ solUser: "FACTURA1", solPassword: "a\nb" }, RUC).solPassword).toMatch(/saltos/);
    expect(form.validateSolForm({ solUser: "FACTURA1", solPassword: "x".repeat(101) }, RUC).solPassword).toMatch(/100/);
  });

  it("avisa del RUC sobrante y de MODDATOS", () => {
    expect(form.solUserNotes(`${RUC}FACTURA1`, RUC)[0]).toMatch(/FACTURA1/);
    expect(form.solUserNotes("moddatos", RUC)[0]).toMatch(/beta/);
    expect(form.solUserNotes("FACTURA1", RUC)).toEqual([]);
  });
});

describe("estado y presentación", () => {
  it("describe la vigencia", () => {
    expect(form.expiryText({ status: "VALID", daysToExpiry: 200 })).toBe("Vence en 200 días");
    expect(form.expiryText({ status: "EXPIRING_SOON", daysToExpiry: 1 })).toBe("Vence mañana");
    expect(form.expiryText({ status: "EXPIRED", daysToExpiry: 0, validTo: "2026-03-01T17:00:00.000Z" })).toBe("Venció el 01/03/2026");
  });

  it("muestra fechas en hora de Lima", () => {
    expect(form.formatDate("2026-12-18T03:00:00.000Z")).toBe("17/12/2026");
    expect(form.formatDateTime("2026-12-18T03:05:00.000Z")).toBe("17/12/2026 22:05");
  });

  it("lee el nombre del titular y agrupa la huella", () => {
    expect(form.displayName("C=PE, O=JOSE BARRIENTOS, CN=JOSE BARRIENTOS NEGOCIOS, serialNumber=10445533811")).toBe("JOSE BARRIENTOS NEGOCIOS");
    expect(form.displayName("O=EMPRESA SAC")).toBe("EMPRESA SAC");
    expect(form.formatFingerprint("ab12cd34ef")).toBe("AB12 CD34 EF");
  });

  it("explica qué falta para enviar a SUNAT", () => {
    expect(form.readiness({ certificate: null, sol: null })).toEqual(["el certificado digital", "el usuario secundario SOL"]);
    expect(form.readiness({ certificate: { status: "EXPIRED" }, sol: {} })).toEqual(["un certificado vigente"]);
    expect(form.readiness({ certificate: { status: "VALID" }, sol: {} })).toEqual([]);
  });

  it("describe el historial sin secretos", () => {
    expect(form.describeEvent({ action: "CERTIFICATE_SET", kind: "CERTIFICATE", detail: { validTo: "2027-06-01T12:00:00Z", fingerprintSha256: "abcdef1234", keyId: "k1" } }))
      .toEqual({ label: "Certificado guardado", detail: "vence el 01/06/2027 · huella ABCD EF12…" });
    expect(form.describeEvent({ action: "SOL_SET", kind: "SOL", detail: { solUserHint: "FA*****1" } }).detail).toBe("usuario FA*****1");
    expect(form.describeEvent({ action: "KEY_ROTATED", kind: "SOL", detail: {} }).label).toBe("Cifrado renovado");
  });
});
