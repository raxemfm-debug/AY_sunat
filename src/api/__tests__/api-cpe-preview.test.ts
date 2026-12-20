import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

describe("API: vista previa de emisión y opciones", () => {
  let api: ApiTestClient;
  let base: string;

  beforeEach(async () => {
    api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true }), {}) });
    base = `/api/companies/${(await api.request("POST", "/api/companies", companyBody())).json.id}`;
  });
  afterEach(async () => api.close());

  it("calcula igual que la emisión sin reservar número ni guardar", async () => {
    const first = await api.request("POST", `${base}/cpe/preview`, invoiceBody());
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      nextFullNumber: "F001-00000001",
      currency: "PEN",
      totals: { operacionesGravadas: "2000.00", montoIgv: "360.00", totalPagar: "2360.00" },
      creditTerms: null,
    });
    expect(first.json.items).toHaveLength(1);
    const again = await api.request("POST", `${base}/cpe/preview`, invoiceBody());
    expect(again.json.nextFullNumber).toBe("F001-00000001");
    expect((await api.request("GET", `${base}/cpe`)).json.data).toHaveLength(0);

    const emitted = await api.request("POST", `${base}/cpe`, invoiceBody());
    expect(emitted.status).toBe(201);
    expect(emitted.json.fullNumber).toBe("F001-00000001");
    expect(emitted.json.totals).toEqual(first.json.totals);
    expect((await api.request("POST", `${base}/cpe/preview`, invoiceBody())).json.nextFullNumber).toBe("F001-00000002");
  });

  it("devuelve las cuotas de una factura al crédito", async () => {
    const preview = await api.request("POST", `${base}/cpe/preview`, invoiceBody({
      paymentMethod: "CREDITO",
      installments: [{ amount: "1180.00", dueDate: "2026-04-05" }, { amount: "1180.00", dueDate: "2026-05-05" }],
    }));
    expect(preview.status).toBe(200);
    expect(preview.json.creditTerms).toEqual({
      pendingAmount: "2360.00",
      installments: [{ number: 1, amount: "1180.00", dueDate: "2026-04-05" }, { number: 2, amount: "1180.00", dueDate: "2026-05-05" }],
    });
  });

  it("explica los errores de negocio y de serie con 422", async () => {
    const noRuc = await api.request("POST", `${base}/cpe/preview`, invoiceBody({ client: { docType: "1", docNumber: "45678912", name: "JUAN" } }));
    expect(noRuc.status).toBe(422);
    const badSeries = await api.request("POST", `${base}/cpe/preview`, invoiceBody({ series: "F099" }));
    expect(badSeries.status).toBe(422);
    expect(badSeries.json.error.message).toMatch(/Configuración › Series/);
    const invalid = await api.request("POST", `${base}/cpe/preview`, { cpeType: "01" });
    expect(invalid.status).toBe(400);
  });

  it("informa si el servidor envía a SUNAT", async () => {
    const options = await api.request("GET", `${base}/cpe/emission-options`);
    expect(options.status).toBe(200);
    expect(options.json).toEqual({ sunatSendEnabled: false, sunatEnvironment: "beta", canSendToSunat: false });
  });
});
