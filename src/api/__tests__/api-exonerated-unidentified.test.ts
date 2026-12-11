import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPersistence } from "../../database/persistence.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

function pdfText(pdf: Buffer): string | null {
  try {
    const file = join(mkdtempSync(join(tmpdir(), "ays-api-pdf-")), "doc.pdf");
    writeFileSync(file, pdf);
    return execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
  } catch {
    return null;
  }
}

const boletaVarios = (over: Record<string, unknown> = {}) =>
  invoiceBody({
    cpeType: "03",
    series: "B001",
    client: { docType: "0" },
    items: [
      { description: "Pan francés", quantity: "10", unitPrice: "0.50", priceIncludesIgv: true, affectationType: "20" },
      { description: "Clase de cocina", quantity: "1", unitPrice: "40.00", priceIncludesIgv: true, affectationType: "30" },
      { description: "Gaseosa", quantity: "1", unitPrice: "5.90", priceIncludesIgv: true, affectationType: "10" },
    ],
    ...over,
  });

describe("API: exoneradas, inafectas y clientes varios", () => {
  let api: ApiTestClient;
  let companyId: string;

  beforeEach(async () => {
    api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true }), {}) });
    companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
  });
  afterEach(async () => api.close());

  it("emite una boleta a clientes varios sin número ni nombre y la imprime con cada afectación", async () => {
    const created = await api.request("POST", `/api/companies/${companyId}/cpe`, boletaVarios());
    expect(created.status).toBe(201);
    expect(created.json.totals).toMatchObject({
      operacionesGravadas: "5.00", operacionesExoneradas: "5.00", operacionesInafectas: "40.00", montoIgv: "0.90", totalPagar: "50.90",
    });

    const stored = await api.request("GET", `/api/companies/${companyId}/cpe/${created.json.cpeId}`);
    expect(stored.json.document).toMatchObject({ clientDocType: "0", clientDocNumber: "00000000", clientName: "CLIENTES VARIOS" });

    for (const kind of ["pdf", "ticket"]) {
      const file = await api.download(`/api/companies/${companyId}/cpe/${created.json.cpeId}/files/${kind}`);
      expect(file.status).toBe(200);
      const text = pdfText(file.body);
      if (text === null) continue;
      expect(text).toContain("CLIENTES VARIOS");
      expect(text).toContain("Sin documento");
      expect(text).toMatch(/exonerada:?\s+S\/ 5\.00/);
      expect(text).toMatch(/inafecta:?\s+S\/ 40\.00/);
    }
  });

  it("respeta el nombre que se envíe y rechaza clientes varios en facturas o por encima de S/ 700", async () => {
    const named = await api.request("POST", `/api/companies/${companyId}/cpe`, boletaVarios({ client: { docType: "0", name: "PUBLICO EN GENERAL" } }));
    expect(named.status).toBe(201);
    const stored = await api.request("GET", `/api/companies/${companyId}/cpe/${named.json.cpeId}`);
    expect(stored.json.document.clientName).toBe("PUBLICO EN GENERAL");

    const factura = await api.request("POST", `/api/companies/${companyId}/cpe`, invoiceBody({ client: { docType: "0" } }));
    expect(factura.status).toBe(422);
    expect(JSON.stringify(factura.json)).toMatch(/exigen un cliente con RUC/);

    const high = await api.request("POST", `/api/companies/${companyId}/cpe`, boletaVarios({
      items: [{ description: "Televisor", quantity: "1", unitPrice: "1200.00", priceIncludesIgv: true, affectationType: "10" }],
    }));
    expect(high.status).toBe(422);
    expect(JSON.stringify(high.json)).toMatch(/debe identificar al cliente/);

    expect((await api.request("POST", `/api/companies/${companyId}/cpe`, boletaVarios({ client: { docType: "1", name: "CLIENTE FINAL" } }))).status).toBe(400);
  });
});
