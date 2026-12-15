import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { dataUri, makePng } from "../../modules/branding/__tests__/test-images.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi, TestUser } from "./api-test-client.js";

/**
 * Logo y datos comerciales por empresa: guardado, validación, permisos, aislamiento,
 * vista previa con marca de agua y uso en los PDF y tickets emitidos o descargados.
 */
const adminUrl = process.env.TEST_DATABASE_URL;

function pdfText(pdf: Buffer): string | null {
  try {
    const file = join(mkdtempSync(join(tmpdir(), "ays-branding-")), "doc.pdf");
    writeFileSync(file, pdf);
    return execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
  } catch {
    return null;
  }
}
/** El logo de prueba mide 160×64; el QR también es una imagen, así que se busca por su ancho. */
const hasImage = (pdf: Buffer) => /\/Width 160\b/.test(pdf.toString("latin1"));
/** La marca de agua es el único texto con transparencia (opacidad 0.12). */
const hasWatermark = (pdf: Buffer) => /\/ca 0\.12\b/.test(pdf.toString("latin1"));

interface Env { api: ApiTestClient; reset(): Promise<void>; teardown(): Promise<void> }
const backends = [
  {
    name: "memoria",
    enabled: true,
    async setup(): Promise<Env> {
      let api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true })) });
      return {
        get api() { return api; },
        async reset() {
          await api.close();
          api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true })) });
        },
        teardown: () => api.close(),
      };
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup(): Promise<Env> {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      const api = await startApi({ services: createApiServices(createPersistence({ pool: db.pool })) });
      return {
        api,
        async reset() { await truncateAll(db.pool); await api.resetDefaultUser(); },
        async teardown() { await api.close(); await db.drop(); },
      };
    },
  },
];

const SETTINGS = {
  primaryColor: "#0a7c4e",
  slogan: "Calidad que se nota",
  commercialAddress: "Jr. Comercio 123, Miraflores",
  phone: "(01) 456-7890",
  email: "ventas@aysunat.pe",
  commercialFooter: "Gracias por su compra",
  bankAccounts: [{ bank: "BCP", currency: "PEN", accountType: "Corriente", accountNumber: "191-12345678-0-99", cci: "00219100123456780099" }],
};
const LOGO = dataUri(makePng(160, 64));

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Logo y datos comerciales (${backend.name})`, () => {
    let env: Env;
    let api: ApiTestClient;
    let a: string;
    let b: string;
    const A = (path: string) => `/api/companies/${a}${path}`;

    beforeAll(async () => { env = await backend.setup(); });
    afterAll(async () => env?.teardown());
    beforeEach(async () => {
      await env.reset();
      api = env.api;
      const ca = await api.request("POST", "/api/companies", companyBody());
      const cb = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", legalName: "OTRA EMPRESA S.A.C." }));
      a = ca.json.id;
      b = cb.json.id;
    });

    async function member(email: string, role: string): Promise<TestUser> {
      const user = await api.createUser(email);
      expect((await api.request("POST", A("/members"), { email, role })).status).toBe(201);
      return user;
    }

    it("sin configuración devuelve los valores por defecto", async () => {
      const res = await api.request("GET", A("/branding"));
      expect(res.status).toBe(200);
      expect(res.json).toEqual({
        settings: { bankAccounts: [] },
        effectiveColors: { primaryColor: "#17365D", accentColor: "#2563EB" },
        logo: null,
        updatedAt: null,
      });
    });

    it("guarda y normaliza los datos comerciales; reemplaza todo el formulario", async () => {
      const saved = await api.request("PUT", A("/branding"), SETTINGS);
      expect(saved.status, JSON.stringify(saved.json)).toBe(200);
      expect(saved.json.settings).toMatchObject({ primaryColor: "#0A7C4E", slogan: "Calidad que se nota" });
      expect(saved.json.updatedAt).toEqual(expect.any(String));
      const again = await api.request("PUT", A("/branding"), { slogan: "Nuevo" });
      expect(again.json.settings).toEqual({ slogan: "Nuevo", bankAccounts: [] });
    });

    it("explica cada campo inválido sin guardar nada", async () => {
      const res = await api.request("PUT", A("/branding"), { primaryColor: "rojo", email: "x@", bankAccounts: [{ bank: "BCP", currency: "PEN", accountNumber: "1", cci: "12" }] });
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe("INVALID_INPUT");
      expect(res.json.error.details.fields.map((f: { field: string }) => f.field)).toEqual([
        "primaryColor", "email", "bankAccounts.0.accountNumber", "bankAccounts.0.cci",
      ]);
      expect((await api.request("GET", A("/branding"))).json.updatedAt).toBeNull();
    });

    it("sube, sirve y elimina el logo; rechaza imágenes no válidas", async () => {
      const up = await api.request("PUT", A("/branding/logo"), { image: LOGO });
      expect(up.status, JSON.stringify(up.json)).toBe(200);
      expect(up.json.logo).toMatchObject({ mimeType: "image/png", width: 160, height: 64, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
      const file = await api.download(A("/branding/logo"));
      expect(file.status).toBe(200);
      expect(file.headers.get("content-type")).toBe("image/png");
      expect(file.body.equals(makePng(160, 64))).toBe(true);

      const svg = await api.request("PUT", A("/branding/logo"), { image: "data:image/svg+xml;base64,PHN2Zy8+" });
      expect(svg.status).toBe(400);
      const tooBig = await api.request("PUT", A("/branding/logo"), { image: dataUri(Buffer.alloc(500 * 1024, 1)) });
      expect(tooBig.status).toBe(413);

      expect((await api.request("DELETE", A("/branding/logo"))).json.logo).toBeNull();
      expect((await api.download(A("/branding/logo"))).status).toBe(404);
      expect((await api.request("DELETE", A("/branding/logo"))).status).toBe(404);
    });

    it("titular y administrador cambian el diseño; facturador y consulta solo lo ven", async () => {
      const admin = await member("admin@aysunat.test", "ADMIN");
      const billing = await member("factura@aysunat.test", "BILLING");
      const viewer = await member("consulta@aysunat.test", "VIEWER");
      expect((await api.as(admin).request("PUT", A("/branding"), SETTINGS)).status).toBe(200);
      for (const user of [billing, viewer]) {
        expect((await api.as(user).request("GET", A("/branding"))).status).toBe(200);
        expect((await api.as(user).request("PUT", A("/branding"), SETTINGS)).status).toBe(403);
        expect((await api.as(user).request("PUT", A("/branding/logo"), { image: LOGO })).status).toBe(403);
        expect((await api.as(user).request("DELETE", A("/branding/logo"))).status).toBe(403);
      }
      expect((await api.as(null).request("GET", A("/branding"))).status).toBe(401);
    });

    it("aísla el diseño entre empresas", async () => {
      await api.request("PUT", A("/branding"), SETTINGS);
      await api.request("PUT", A("/branding/logo"), { image: LOGO });
      expect((await api.request("GET", `/api/companies/${b}/branding`)).json.logo).toBeNull();
      expect((await api.download(`/api/companies/${b}/branding/logo`)).status).toBe(404);

      const outsider = await api.createUser("ajeno@aysunat.test");
      expect((await api.as(outsider).request("GET", A("/branding"))).status).toBe(404);
      expect((await api.as(outsider).download(A("/branding/logo"))).status).toBe(404);
      expect((await api.as(outsider).request("PUT", A("/branding"), SETTINGS)).status).toBe(404);
    });

    it("la vista previa es un PDF de muestra con marca de agua, con datos guardados o del formulario", async () => {
      await api.request("PUT", A("/branding/logo"), { image: LOGO });
      const saved = await fetch(`${api.baseUrl}${A("/branding/preview?format=a4")}`, { method: "POST", headers: { authorization: `Bearer ${api.user.token}` } });
      expect(saved.status).toBe(200);
      expect(saved.headers.get("content-type")).toBe("application/pdf");
      const pdf = Buffer.from(await saved.arrayBuffer());
      expect(hasImage(pdf)).toBe(true);
      expect(hasWatermark(pdf)).toBe(true);
      const text = pdfText(pdf);
      if (text !== null) {
        expect(text).toContain("MUESTRA-SIN-VALOR-TRIBUTARIO");
        expect(text).toContain("Av. Las Begonias 456");
      }

      const draft = await fetch(`${api.baseUrl}${A("/branding/preview?format=ticket")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${api.user.token}`, "content-type": "application/json" },
        body: JSON.stringify({ branding: SETTINGS }),
      });
      expect(draft.status).toBe(200);
      const ticketText = pdfText(Buffer.from(await draft.arrayBuffer()));
      if (ticketText !== null) {
        expect(ticketText).toContain("Dirección comercial: Jr. Comercio 123");
        expect(ticketText).toContain("Gracias por su compra");
      }
      // La vista previa no guarda el borrador.
      expect((await api.request("GET", A("/branding"))).json.settings.slogan).toBeUndefined();

      expect((await api.request("POST", A("/branding/preview?format=a5"), {})).status).toBe(400);
      expect((await api.request("POST", A("/branding/preview"), { branding: { primaryColor: "rojo" } })).status).toBe(400);
      const viewer = await member("consulta@aysunat.test", "VIEWER");
      const asViewer = await fetch(`${api.baseUrl}${A("/branding/preview")}`, { method: "POST", headers: { authorization: `Bearer ${viewer.token}` } });
      expect(asViewer.status).toBe(200);
    });

    it("los comprobantes emitidos y sus descargas usan el logo y los datos guardados", async () => {
      const before = await api.request("POST", A("/cpe"), invoiceBody({ options: { returnFiles: ["pdf"] } }));
      expect(before.status, JSON.stringify(before.json)).toBe(201);
      expect(hasImage(Buffer.from(before.json.files.pdfA4Base64, "base64"))).toBe(false);

      await api.request("PUT", A("/branding"), SETTINGS);
      await api.request("PUT", A("/branding/logo"), { image: LOGO });
      const after = await api.request("POST", A("/cpe"), invoiceBody({ options: { returnFiles: ["pdf", "ticket"] } }));
      expect(after.status, JSON.stringify(after.json)).toBe(201);
      expect(hasImage(Buffer.from(after.json.files.pdfA4Base64, "base64"))).toBe(true);
      expect(hasImage(Buffer.from(after.json.files.ticket80mmBase64, "base64"))).toBe(true);

      // La reimpresión toma el diseño vigente, también para documentos anteriores.
      const reprint = await api.download(A(`/cpe/${before.json.cpeId}/files/pdf`));
      expect(reprint.status).toBe(200);
      expect(hasImage(reprint.body)).toBe(true);
      const text = pdfText(reprint.body);
      if (text !== null) {
        expect(text).toContain("Av. Las Begonias 456");
        expect(text).toContain("Dirección comercial: Jr. Comercio 123");
        expect(text).toContain("00219100123456780099");
      }
      expect(hasWatermark(reprint.body)).toBe(false);
    });
  });
}
