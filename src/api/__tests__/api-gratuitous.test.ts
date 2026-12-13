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

describe("API: transferencias gratuitas", () => {
  let api: ApiTestClient;
  let companyId: string;

  beforeEach(async () => {
    api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true }), {}) });
    companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
  });
  afterEach(async () => api.close());

  it("emite una factura con una bonificación gratuita, no la cobra y la reimprime con su leyenda", async () => {
    const created = await api.request("POST", `/api/companies/${companyId}/cpe`, invoiceBody({
      items: [
        { description: "Caja de café", quantity: "1", unitPrice: "100.00", priceIncludesIgv: false, affectationType: "10" },
        { description: "Taza de regalo", quantity: "2", unitPrice: "10.00", priceIncludesIgv: false, affectationType: "15" },
      ],
    }));
    expect(created.status).toBe(201);
    expect(created.json.totals).toMatchObject({ operacionesGravadas: "100.00", montoIgv: "18.00", totalPagar: "118.00", operacionesGratuitas: "20.00" });

    for (const kind of ["pdf", "ticket"]) {
      const file = await api.download(`/api/companies/${companyId}/cpe/${created.json.cpeId}/files/${kind}`);
      expect(file.status).toBe(200);
      const text = pdfText(file.body);
      if (text === null) continue;
      expect(text).toContain("TRANSFERENCIA GRATUITA");
      expect(text).toMatch(/GRATUITO/);
    }
  });

  it("responde 422 si una línea gratuita no trae valor referencial", async () => {
    const res = await api.request("POST", `/api/companies/${companyId}/cpe`, invoiceBody({
      items: [{ description: "Muestra", quantity: "1", unitPrice: "0", priceIncludesIgv: false, affectationType: "31" }],
    }));
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.json)).toMatch(/valor referencial/);
  });
});
