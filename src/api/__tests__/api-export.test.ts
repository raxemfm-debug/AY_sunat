import { afterAll, beforeAll, describe, expect, it } from "vitest";
import JSZip from "jszip";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, type TestDatabase } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

/** Facturas de exportación por la API: validación, persistencia, reimpresión y reportes (memoria y PostgreSQL). */
const adminUrl = process.env.TEST_DATABASE_URL;
const PERIOD = "2026-03";

function pdfText(pdf: Buffer): string | null {
  try {
    const file = join(mkdtempSync(join(tmpdir(), "ays-api-pdf-")), "doc.pdf");
    writeFileSync(file, pdf);
    return execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
  } catch {
    return null;
  }
}

const exportItem = (quantity = "10") => ({ code: "EXP-001", description: "CAFE ORGANICO EN GRANO", quantity, unitPrice: "250.00", priceIncludesIgv: false, affectationType: "40" });
const foreign = { docType: "0", docNumber: "US-99887766", name: "ACME IMPORTS LLC", address: "100 MAIN STREET, MIAMI FL", countryCode: "us" };
const exportBody = (over: Record<string, unknown> = {}) => invoiceBody({ client: foreign, items: [exportItem()], operationType: "0200", ...over });

const backends = [
  { name: "memoria", enabled: true },
  { name: "PostgreSQL", enabled: Boolean(adminUrl) },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`API: factura de exportación (${backend.name})`, () => {
    let api: ApiTestClient;
    let db: TestDatabase | undefined;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;

    beforeAll(async () => {
      if (backend.name === "PostgreSQL") db = await createTestDatabase(adminUrl!);
      const persistence = db ? createPersistence({ pool: db.pool }) : createPersistence({ allowMemory: true });
      api = await startApi({ services: createApiServices(persistence, {}) });
      companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
    });
    afterAll(async () => {
      await api?.close();
      await db?.drop();
    });

    it("emite la factura 0200, guarda el total de exportación y lo lleva al RVIE, al 621 y al PDF", async () => {
      const created = await api.request("POST", C("/cpe"), exportBody({ options: { returnFiles: ["xml"] } }));
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      expect(created.json.files.xmlSigned).toMatch(/>0200<\/cbc:ProfileID>/);
      expect(created.json.files.xmlSigned).toMatch(/>9995<\/cbc:ID><cbc:Name>EXP</);
      expect(created.json.files.xmlSigned).toMatch(/listName="Country">US</);

      const stored = await api.request("GET", C(`/cpe/${created.json.cpeId}`));
      expect(stored.json.document).toMatchObject({ operacionesExportacion: "2500.00", operacionesInafectas: "0.00", montoIgv: "0.00", totalPagar: "2500.00" });

      const nc = await api.request("POST", C("/cpe"), invoiceBody({
        cpeType: "07", series: "FC01", client: foreign, items: [exportItem("2")],
        creditNoteInfo: { modifiedDocType: "01", modifiedDocSeries: "F001", modifiedDocCorrelative: 1, discrepancyCode: "07", discrepancyReason: "DEVOLUCION" },
      }));
      expect(nc.status, JSON.stringify(nc.json)).toBe(201);

      const sales = await api.request("GET", C(`/reports/sales?period=${PERIOD}`));
      expect(sales.status).toBe(200);
      expect(sales.json.totals).toMatchObject({ exported: "2000.00", unaffected: "0.00", igv: "0.00", total: "2000.00" });

      const zip = await JSZip.loadAsync((await api.download(C(`/reports/sales?period=${PERIOD}&format=rvie`))).body);
      const rvie = await zip.file(Object.keys(zip.files)[0])!.async("string");
      const invoiceLine = rvie.split(/\r?\n/).find((line) => line.includes("|01|F001|"));
      expect(invoiceLine, rvie).toBeDefined();
      const fields = invoiceLine!.split("|");
      expect(fields[13]).toBe("2500.00"); // 14. Valor facturado de la exportación
      expect(fields[10]).toBe("0");
      expect(fields[11]).toBe("US-99887766");
      const csv = (await api.download(C(`/reports/sales?period=${PERIOD}&format=csv`))).body.toString("utf8");
      expect(csv).toContain("Exportación");

      const pdt = await api.request("GET", C(`/reports/pdt621?period=${PERIOD}`));
      expect(pdt.status, JSON.stringify(pdt.json)).toBe(200);
      expect(JSON.stringify(pdt.json)).toMatch(/"106":"2000(\.00)?"/);

      const pdf = await api.download(C(`/cpe/${created.json.cpeId}/files/pdf`));
      expect(pdf.status).toBe(200);
      const text = pdfText(pdf.body);
      if (text !== null) {
        expect(text).toContain("US-99887766");
        expect(text).toMatch(/exportaci[óo]n[\s\S]*2,?500\.00/i);
      }
    });

    it("emite la exportación de servicios 0208 con país de uso", async () => {
      const res = await api.request("POST", C("/cpe"), exportBody({ operationType: "0208", serviceUseCountry: "cl", options: { returnFiles: ["xml"] } }));
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      expect(res.json.files.xmlSigned).toMatch(/<cac:Delivery>[\s\S]*>CL<\/cbc:IdentificationCode>/);
    });

    it("rechaza con 400 las exportaciones inválidas", async () => {
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [{ cpeType: "03", series: "B001" }, /se emite con factura/],
        [{ client: { docType: "6", docNumber: "20123456789", name: "CORP SAC" } }, /RUC/],
        [{ operationType: "0202" }, /todavía no está implementada/],
        [{ operationType: "0999" }, /operationType/],
        [{ operationType: "0201" }, /país de uso/],
        [{ serviceUseCountry: "CHL" }, /serviceUseCountry/],
        [{ client: { ...foreign, countryCode: "USA" } }, /countryCode/],
      ];
      for (const [over, message] of cases) {
        const res = await api.request("POST", C("/cpe"), exportBody(over));
        expect([400, 422], JSON.stringify(over)).toContain(res.status);
        expect(res.json.error.message, JSON.stringify(over)).toMatch(message);
      }
    });
  });
}
