import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, purchaseBody, startApi } from "./api-test-client.js";

/**
 * Registro de compras para la pantalla Compras › Registro: vista previa sin guardar,
 * aviso de duplicados, reglas de fechas y notas, y búsqueda de proveedores.
 * En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;

interface Env { api: ApiTestClient; reset(): Promise<void>; teardown(): Promise<void> }

const backends: Array<{ name: string; enabled: boolean; setup(): Promise<Env> }> = [
  {
    name: "memoria",
    enabled: true,
    async setup() {
      const make = () => startApi({ services: createApiServices(createPersistence({ allowMemory: true })) });
      let api = await make();
      return {
        get api() { return api; },
        async reset() { await api.close(); api = await make(); },
        teardown: () => api.close(),
      };
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      let api: ApiTestClient | undefined;
      return {
        get api() { return api!; },
        async reset() {
          await api?.close();
          await truncateAll(db.pool);
          api = await startApi({ services: createApiServices(createPersistence({ pool: db.pool })) });
        },
        async teardown() { await api?.close(); await db.drop(); },
      };
    },
  },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Registro de compras para la pantalla (${backend.name})`, () => {
    let env: Env;
    let api: ApiTestClient;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;

    beforeAll(async () => { env = await backend.setup(); });
    afterAll(async () => env?.teardown());
    beforeEach(async () => {
      await env.reset();
      api = env.api;
      const company = await api.request("POST", "/api/companies", companyBody());
      expect(company.status).toBe(201);
      companyId = company.json.id;
    });

    it("la vista previa calcula sin guardar y avisa cuando el comprobante ya está registrado", async () => {
      const preview = await api.request("POST", C("/purchases/preview"), purchaseBody());
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.duplicate).toBeNull();
      expect(preview.json.record).toMatchObject({
        car: "20123456786" + "01" + "F001" + "0000001234",
        fullNumber: "F001-00001234",
        canUseFiscalCredit: true,
        totals: { baseGravadaExclusiva: "1000.00", igvGravadoExclusivo: "180.00", totalAdquisicion: "1180.00", totalCreditoFiscal: "180.00" },
      });
      expect(preview.json.record.id).toBeUndefined();
      expect((await api.request("GET", C("/purchases?period=2026-03"))).json.data).toHaveLength(0);

      expect((await api.request("POST", C("/purchases"), purchaseBody())).status).toBe(201);
      // El duplicado se detecta aunque se anote en otro período.
      const again = await api.request("POST", C("/purchases/preview"), purchaseBody({ accountingPeriod: "2026-04" }));
      expect(again.status).toBe(200);
      expect(again.json.duplicate).toMatchObject({ fullNumber: "F001-00001234", accountingPeriod: "2026-03", supplierName: "PROVEEDOR CENTRAL S.A.C." });
      const saved = await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: "2026-04" }));
      expect(saved.status).toBe(409);
      expect(saved.json.error.code).toBe("DUPLICATE_PURCHASE");
    });

    it("la vista previa explica por qué no hay crédito fiscal", async () => {
      const preview = await api.request("POST", C("/purchases/preview"), purchaseBody({ isBancarizado: false, items: [{ description: "Equipo", quantity: 1, unitValue: 3000, taxDestination: "GRAVADO_EXCLUSIVO" }] }));
      expect(preview.status).toBe(200);
      expect(preview.json.record.canUseFiscalCredit).toBe(false);
      expect(preview.json.record.totals.totalCreditoFiscal).toBe("0.00");
      expect(preview.json.record.fiscalCreditRestrictionReason).toMatch(/bancarización/);
    });

    it.each([
      [{ issueDate: "2999-01-01", accountingPeriod: "2999-01" }, /posterior a hoy/],
      [{ issueDate: "2026-03-05", accountingPeriod: "2026-02" }, /anterior al mes de emisión/],
      [{ dueDate: "2026-03-01" }, /vencimiento/],
      [{ docType: "07", series: "FC01" }, /comprobante que modifican/],
      [{ docType: "07", series: "FC01", modifiedDocument: { docType: "01", series: "F001", correlative: 9, issueDate: "2026-03-20" } }, /modificado no puede ser posterior/],
    ])("rechaza en la vista previa y al registrar: %o", async (over, message) => {
      for (const path of ["/purchases/preview", "/purchases"]) {
        const res = await api.request("POST", C(path), purchaseBody(over));
        expect(res.status, path).toBe(400);
        expect(res.json.error.message).toMatch(message);
      }
    });

    it("acepta una nota de crédito con su comprobante modificado", async () => {
      const res = await api.request("POST", C("/purchases"), purchaseBody({
        docType: "07", series: "FC01", correlative: 3,
        modifiedDocument: { docType: "01", series: "F001", correlative: 1234, issueDate: "2026-03-01" },
      }));
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      expect(res.json.modifiedDocument).toMatchObject({ docType: "01", series: "F001" });
    });

    it("busca proveedores de la empresa por nombre o RUC", async () => {
      await api.request("POST", C("/purchases"), purchaseBody());
      await api.request("POST", C("/purchases"), purchaseBody({ correlative: 2, supplier: { docType: "6", docNumber: "20100070970", name: "SUPERMERCADOS 100% PERUANOS_SAC" } }));
      const all = await api.request("GET", C("/purchases/suppliers"));
      expect(all.status).toBe(200);
      expect(all.json.data.map((s: any) => s.docNumber)).toEqual(["20123456786", "20100070970"]);
      expect((await api.request("GET", C("/purchases/suppliers?search=central"))).json.data.map((s: any) => s.name)).toEqual(["PROVEEDOR CENTRAL S.A.C."]);
      expect((await api.request("GET", C("/purchases/suppliers?search=20100"))).json.data).toHaveLength(1);
      // % y _ se buscan literalmente.
      expect((await api.request("GET", C("/purchases/suppliers?search=100%25"))).json.data).toHaveLength(1);
      expect((await api.request("GET", C("/purchases/suppliers?search=%25"))).json.data).toHaveLength(1);
      expect((await api.request("GET", C("/purchases/suppliers?limit=1"))).json.data).toHaveLength(1);
    });

    it("respeta permisos y empresa: consulta no calcula ni registra, y no ve proveedores ajenos", async () => {
      await api.request("POST", C("/purchases"), purchaseBody());
      const viewer = await api.createUser("consulta@aysunat.test");
      expect((await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" })).status).toBe(201);
      expect((await api.as(viewer).request("POST", C("/purchases/preview"), purchaseBody())).status).toBe(403);
      expect((await api.as(viewer).request("GET", C("/purchases/suppliers"))).status).toBe(200);

      const other = await api.request("POST", "/api/companies", companyBody({ ruc: "20100070970", legalName: "OTRA EMPRESA S.A.C." }));
      expect(other.status, JSON.stringify(other.json)).toBe(201);
      expect((await api.request("GET", `/api/companies/${other.json.id}/purchases/suppliers`)).json.data).toEqual([]);
      const stranger = await api.createUser("ajeno@aysunat.test");
      expect((await api.as(stranger).request("GET", C("/purchases/suppliers"))).status).toBe(404);
    });
  });
}
