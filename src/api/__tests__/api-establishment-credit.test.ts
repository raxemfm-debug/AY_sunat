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

const creditBody = (over: Record<string, unknown> = {}) =>
  invoiceBody({
    paymentMethod: "CREDITO",
    installments: [
      { amount: "1180.00", dueDate: "2026-04-04" },
      { amount: 1180, dueDate: "2026-05-04" },
    ],
    ...over,
  });

describe("API: establecimiento por empresa y cuotas de facturas al crédito", () => {
  let api: ApiTestClient;
  let companyId: string;

  beforeEach(async () => {
    api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true }), {}) });
    companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
  });
  afterEach(async () => api.close());

  it("registra, muestra y cambia el código de establecimiento", async () => {
    expect((await api.request("GET", `/api/companies/${companyId}`)).json.establishmentCode).toBe("0000");

    const other = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", establishmentCode: "0001" }));
    expect(other.status).toBe(201);
    expect(other.json.establishmentCode).toBe("0001");

    const patched = await api.request("PATCH", `/api/companies/${companyId}`, { establishmentCode: "0004" });
    expect(patched.status).toBe(200);
    expect(patched.json.establishmentCode).toBe("0004");

    const bad = await api.request("PATCH", `/api/companies/${companyId}`, { establishmentCode: "4" });
    expect(bad.status).toBe(400);
    expect(bad.json.error.message).toMatch(/4 dígitos/);

    const xml = await api.request("POST", `/api/companies/${companyId}/cpe`, invoiceBody({ options: { returnFiles: ["xml"] } }));
    expect(xml.json.files.xmlSigned).toMatch(/>0004<\/cbc:AddressTypeCode>/);
  });

  it("guarda las cuotas, las devuelve al consultar y las imprime en el PDF y el ticket descargados", async () => {
    const created = await api.request("POST", `/api/companies/${companyId}/cpe`, creditBody());
    expect(created.status).toBe(201);

    const stored = await api.request("GET", `/api/companies/${companyId}/cpe/${created.json.cpeId}`);
    expect(stored.json.document.pendingAmount).toBe("2360.00");
    expect(stored.json.document.installments).toEqual([
      { number: 1, amount: "1180.00", dueDate: "2026-04-04" },
      { number: 2, amount: "1180.00", dueDate: "2026-05-04" },
    ]);

    for (const kind of ["pdf", "ticket"]) {
      const file = await api.download(`/api/companies/${companyId}/cpe/${created.json.cpeId}/files/${kind}`);
      expect(file.status).toBe(200);
      const text = pdfText(file.body);
      if (text === null) continue;
      expect(text).toContain("FORMA DE PAGO: CRÉDITO");
      expect(text).toMatch(/Cuota 002[\s\S]*2026-05-04[\s\S]*1,?180\.00/);
    }
  });

  it("rechaza una factura al crédito sin cuotas o con cuotas que no suman el total", async () => {
    const missing = await api.request("POST", `/api/companies/${companyId}/cpe`, invoiceBody({ paymentMethod: "CREDITO" }));
    expect(missing.status).toBe(422);
    const wrongSum = await api.request("POST", `/api/companies/${companyId}/cpe`, creditBody({ installments: [{ amount: "100.00", dueDate: "2026-04-04" }] }));
    expect(wrongSum.status).toBe(422);
    expect(JSON.stringify(wrongSum.json)).toMatch(/suma de las cuotas/);
  });
});
