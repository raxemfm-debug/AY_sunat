import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, entryBody, startApi } from "./api-test-client.js";

/**
 * Contabilidad › Libros contables: lo que la pantalla lee y registra. Diario con borradores,
 * Mayor y Balance solo con lo contabilizado, catálogo PCGE, cierre y permisos.
 * En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;

interface Backend {
  name: string;
  enabled: boolean;
  setup(): Promise<{ make(): Persistence; reset(): Promise<void>; teardown(): Promise<void> }>;
}
const backends: Backend[] = [
  { name: "memoria", enabled: true, async setup() { return { make: () => createPersistence({ allowMemory: true }), reset: async () => undefined, teardown: async () => undefined }; } },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      return { make: () => createPersistence({ pool: db.pool }), reset: () => truncateAll(db.pool), teardown: () => db.drop() };
    },
  },
];

const purchaseEntry = (over: Record<string, unknown> = {}) => entryBody({
  entryDate: "2026-03-08",
  glosa: "Compra de mercadería F001-00000077",
  lines: [
    { accountCode: "6011", debit: "500.00" },
    { accountCode: "40111", debit: "90.00" },
    { accountCode: "4212", credit: "590.00" },
  ],
  ...over,
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Libros contables (${backend.name})`, () => {
    let env: Awaited<ReturnType<Backend["setup"]>>;
    let api: ApiTestClient;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;

    beforeAll(async () => { env = await backend.setup(); });
    afterAll(async () => { await api?.close(); await env?.teardown(); });
    beforeEach(async () => {
      await api?.close();
      await env.reset();
      api = await startApi({ services: createApiServices(env.make(), { sunatSendEnabled: false }, {}, {}) });
      companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
    });

    it("el Mayor y el Balance cuentan solo lo contabilizado; el Diario muestra también los borradores", async () => {
      expect((await api.request("POST", C("/journal-entries"), entryBody())).status).toBe(201);
      const draft = await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));
      expect(draft.status).toBe(201);

      const journal = await api.request("GET", C("/journal-entries?period=2026-03"));
      expect(journal.json.data.map((e: any) => e.status)).toEqual(["POSTED", "DRAFT"]);

      let balance = (await api.request("GET", C("/trial-balance?period=2026-03"))).json;
      expect(balance).toMatchObject({ totalDebitSum: "1180.00", totalCreditSum: "1180.00", isBalanced: true });
      expect(balance.rows.map((r: any) => r.accountCode)).toEqual(["1212", "40111", "70121"]);
      let ledger = (await api.request("GET", C("/general-ledger?period=2026-03"))).json;
      expect(ledger.accounts.find((a: any) => a.accountCode === "6011")).toBeUndefined();

      expect((await api.request("POST", C(`/journal-entries/${draft.json.id}/post`))).json.status).toBe("POSTED");
      balance = (await api.request("GET", C("/trial-balance?period=2026-03"))).json;
      expect(balance).toMatchObject({ totalDebitSum: "1770.00", totalCreditSum: "1770.00", isBalanced: true });
      ledger = (await api.request("GET", C("/general-ledger?period=2026-03"))).json;
      // El IGV: 90 al Debe (compra) y 180 al Haber (venta): saldo acreedor 90.
      expect(ledger.accounts.find((a: any) => a.accountCode === "40111")).toMatchObject({ totalDebit: "90.00", totalCredit: "180.00", debtorBalance: "0.00", creditorBalance: "90.00" });
      const igv = ledger.accounts.find((a: any) => a.accountCode === "40111");
      expect(igv.movements.map((m: any) => m.runningBalance)).toEqual(["-180.00", "-90.00"]);

      // Las descargas CSV usan lo mismo.
      const csv = (await api.download(C("/reports/trial-balance?period=2026-03"))).body.toString("utf8");
      expect(csv).toContain("6011");
    });

    it("el CSV del Mayor no incluye borradores", async () => {
      await api.request("POST", C("/journal-entries"), entryBody());
      await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "PENDING" }));
      const csv = (await api.download(C("/reports/general-ledger?period=2026-03"))).body.toString("utf8");
      expect(csv).not.toContain("6011");
      const diario = (await api.download(C("/reports/journal?period=2026-03"))).body.toString("utf8");
      expect(diario).toContain("6011");
      expect(diario).toContain("PENDING");
    });

    it("la fecha del asiento debe caer dentro de su período", async () => {
      const res = await api.request("POST", C("/journal-entries"), entryBody({ entryDate: "2026-04-01" }));
      expect(res.status).toBe(400);
      expect(res.json.error.message).toMatch(/dentro del período 2026-03/);
    });

    it("entrega el catálogo PCGE ordenado con las cuentas que admiten movimiento", async () => {
      const res = await api.request("GET", C("/accounting/accounts"));
      expect(res.status).toBe(200);
      const codes = res.json.data.map((a: any) => a.code);
      expect(codes).toEqual([...codes].sort((a: string, b: string) => a.localeCompare(b)));
      expect(res.json.data.find((a: any) => a.code === "40111")).toMatchObject({ isMoveable: true, nature: expect.any(String) });
      expect(res.json.data.find((a: any) => a.code === "10")).toMatchObject({ isMoveable: false });
    });

    it("un período cerrado rechaza asientos y no deja contabilizar sus borradores", async () => {
      const draft = await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));
      await api.request("POST", C("/journal-entries"), entryBody());
      // Con un borrador el mes no se cierra: quedaría sin poder contabilizarse.
      const withDraft = await api.request("POST", C("/periods/2026-03/close"), {});
      expect(withDraft.status).toBe(422);
      expect(withDraft.json.error.message).toMatch(/por contabilizar/);
      expect((await api.request("POST", C(`/journal-entries/${draft.json.id}/post`))).status).toBe(200);
      expect((await api.request("POST", C("/periods/2026-03/close"), {})).status).toBe(200);
      const period = await api.request("GET", C("/periods/2026-03"));
      expect(period.json.status).toBe("CLOSED");
      const blocked = await api.request("POST", C("/journal-entries"), entryBody());
      expect(blocked.status).toBe(409);
      expect(blocked.json.error.code).toBe("PERIOD_CLOSED");
      // Un borrador que llega tarde a un mes cerrado no se puede registrar.
      const late = await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));
      expect(late.status).toBe(409);
      // Un período sin registro responde abierto.
      expect((await api.request("GET", C("/periods/2026-04"))).json.status).toBe("OPEN");
    });

    it("consulta puede leer los libros, pero no registrar ni contabilizar; otra empresa no ve nada", async () => {
      const draft = await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));
      const viewer = await api.createUser("lector-libros@aysunat.test");
      await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" });
      for (const path of ["/journal-entries?period=2026-03", "/general-ledger?period=2026-03", "/trial-balance?period=2026-03", "/accounting/accounts", "/periods/2026-03"]) {
        expect((await api.as(viewer).request("GET", C(path))).status, path).toBe(200);
      }
      expect((await api.as(viewer).request("POST", C("/journal-entries"), entryBody())).status).toBe(403);
      expect((await api.as(viewer).request("POST", C(`/journal-entries/${draft.json.id}/post`))).status).toBe(403);

      const billing = await api.createUser("caja-libros@aysunat.test");
      await api.request("POST", C("/members"), { email: billing.email, role: "BILLING" });
      expect((await api.as(billing).request("GET", C("/accounting/accounts"))).status).toBe(403);

      const outsider = await api.createUser("ajeno-libros@aysunat.test");
      const own = await api.as(outsider).request("POST", "/api/companies", companyBody({ ruc: "20100066603", legalName: "OTRA SAC" }));
      expect(own.status).toBe(201);
      expect([403, 404]).toContain((await api.as(outsider).request("GET", C("/journal-entries?period=2026-03"))).status);
      // Contabilizar un asiento ajeno desde la empresa propia no lo encuentra.
      const cross = await api.as(outsider).request("POST", `/api/companies/${own.json.id}/journal-entries/${draft.json.id}/post`);
      expect(cross.status).toBe(404);
    });
  });
}
