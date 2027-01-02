import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, entryBody, startApi } from "./api-test-client.js";

/**
 * Contabilidad › Cierre mensual: los doce meses del ejercicio, la revisión previa (borradores,
 * avisos, Balance), cerrar con notas, reabrir con motivo, mes vacío, permisos y aislamiento.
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
  describe.skipIf(!backend.enabled)(`Cierre mensual (${backend.name})`, () => {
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

    it("lista los doce meses del ejercicio con estado, asientos y pendientes", async () => {
      await api.request("POST", C("/journal-entries"), entryBody({ accountingPeriod: "2026-01", entryDate: "2026-01-10" }));
      expect((await api.request("POST", C("/periods/2026-01/close"), { notes: "Conciliado" })).status).toBe(200);
      await api.request("POST", C("/journal-entries"), entryBody());
      await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));

      const res = await api.request("GET", C("/periods?year=2026"));
      expect(res.status).toBe(200);
      expect(res.json.year).toBe("2026");
      expect(res.json.data).toHaveLength(12);
      expect(res.json.data.map((p: { period: string }) => p.period)[11]).toBe("2026-12");
      const [jan, feb, mar] = res.json.data;
      expect(jan).toMatchObject({ period: "2026-01", status: "CLOSED", totalEntries: 1, closedBy: expect.any(String) });
      expect(feb).toMatchObject({ status: "OPEN", totalEntries: 0, pendingEntries: 0 });
      expect(mar).toMatchObject({ status: "OPEN", totalEntries: 2, postedEntries: 1, pendingEntries: 1 });

      for (const bad of ["", "26", "abcd", "1999"]) {
        expect((await api.request("GET", C(`/periods?year=${bad}`))).status, bad).toBe(400);
      }
    });

    it("la revisión previa muestra los borradores que bloquean, los avisos y el Balance, sin cambiar nada", async () => {
      await api.request("POST", C("/journal-entries"), entryBody({ accountingPeriod: "2026-02", entryDate: "2026-02-10" }));
      await api.request("POST", C("/journal-entries"), entryBody());
      const draft = await api.request("POST", C("/journal-entries"), purchaseEntry({ status: "DRAFT" }));

      const check = await api.request("GET", C("/periods/2026-03/closing-check"));
      expect(check.status).toBe(200);
      expect(check.json.period.status).toBe("OPEN");
      expect(check.json.fiscalYearClosed).toBe(false);
      expect(check.json.validation.isValid).toBe(false);
      expect(check.json.validation.pendingEntries).toEqual([
        expect.objectContaining({ entryId: draft.json.id, status: "DRAFT", glosa: "Compra de mercadería F001-00000077", totalDebit: "590.00" }),
      ]);
      expect(check.json.validation.warnings[0]).toContain("2026-02");
      // El Balance que se guardaría cuenta solo lo contabilizado.
      expect(check.json.trialBalance.isBalanced).toBe(true);
      expect(check.json.trialBalance.totalDebitSum).toBe("1180.00");

      // Contabilizado el borrador, el mes puede cerrarse; el aviso sigue sin bloquear.
      await api.request("POST", C(`/journal-entries/${draft.json.id}/post`));
      const ready = await api.request("GET", C("/periods/2026-03/closing-check"));
      expect(ready.json.validation.isValid).toBe(true);
      expect(ready.json.validation.pendingEntries).toHaveLength(0);
      expect(ready.json.validation.warnings).toHaveLength(1);
      expect((await api.request("GET", C("/periods/2026-03"))).json.status).toBe("OPEN");
    });

    it("cierra con notas, guarda el Balance y bloquea el mes; reabrir exige motivo y recalcula", async () => {
      await api.request("POST", C("/journal-entries"), entryBody());
      const closed = await api.request("POST", C("/periods/2026-03/close"), { notes: "Revisado con el extracto" });
      expect(closed.status).toBe(200);
      expect(closed.json).toMatchObject({ status: "CLOSED", totalEntries: 1, closingNotes: "Revisado con el extracto" });
      expect(closed.json.trialBalanceSnapshot.isBalanced).toBe(true);
      expect((await api.request("POST", C("/periods/2026-03/close"), {})).status).toBe(409);
      expect((await api.request("POST", C("/journal-entries"), entryBody())).status).toBe(409);

      expect((await api.request("POST", C("/periods/2026-03/reopen"), { reason: "no" })).status).toBe(422);
      expect((await api.request("POST", C("/periods/2026-03/reopen"), {})).status).toBe(400);
      const reopened = await api.request("POST", C("/periods/2026-03/reopen"), { reason: "Falta la factura de luz" });
      expect(reopened.status).toBe(200);
      expect(reopened.json).toMatchObject({ status: "OPEN", reopenReason: "Falta la factura de luz" });

      // Reabierto: se registran asientos y el estado se recalcula con los datos de auditoría.
      expect((await api.request("POST", C("/journal-entries"), purchaseEntry())).status).toBe(201);
      const period = await api.request("GET", C("/periods/2026-03"));
      expect(period.json).toMatchObject({ status: "OPEN", totalEntries: 2, reopenReason: "Falta la factura de luz", closingNotes: "Revisado con el extracto" });
      expect(period.json.trialBalanceSnapshot).toBeUndefined();

      // Reabrir un mes abierto no es un conflicto de «período cerrado».
      const again = await api.request("POST", C("/periods/2026-03/reopen"), { reason: "Otra vez por si acaso" });
      expect(again.status).toBe(422);
      expect(again.json.error.code).not.toBe("PERIOD_CLOSED");

      expect((await api.request("POST", C("/periods/2026-03/close"), {})).status).toBe(200);
      expect((await api.request("GET", C("/periods?year=2026"))).json.data[2]).toMatchObject({ status: "CLOSED", totalEntries: 2 });
    });

    it("un mes vacío solo se cierra si se acepta expresamente", async () => {
      expect((await api.request("GET", C("/periods/2026-05/closing-check"))).json.validation.isValid).toBe(false);
      expect((await api.request("GET", C("/periods/2026-05/closing-check?allowEmptyPeriod=true"))).json.validation.isValid).toBe(true);
      expect((await api.request("POST", C("/periods/2026-05/close"), {})).status).toBe(422);
      const closed = await api.request("POST", C("/periods/2026-05/close"), { allowEmptyPeriod: true });
      expect(closed.status).toBe(200);
      expect(closed.json.totalEntries).toBe(0);
      expect((await api.request("GET", C("/periods/2026-13/closing-check"))).status).toBe(400);
    });

    it("solo quien tiene permiso cierra o reabre; otra empresa no ve nada", async () => {
      await api.request("POST", C("/journal-entries"), entryBody());
      const viewer = await api.createUser("lector-cierre@aysunat.test");
      await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" });
      expect((await api.as(viewer).request("GET", C("/periods?year=2026"))).status).toBe(200);
      expect((await api.as(viewer).request("GET", C("/periods/2026-03/closing-check"))).status).toBe(200);
      expect((await api.as(viewer).request("POST", C("/periods/2026-03/close"), {})).status).toBe(403);

      const billing = await api.createUser("caja-cierre@aysunat.test");
      await api.request("POST", C("/members"), { email: billing.email, role: "BILLING" });
      expect((await api.as(billing).request("GET", C("/periods?year=2026"))).status).toBe(403);

      const accountant = await api.createUser("contador-cierre@aysunat.test");
      await api.request("POST", C("/members"), { email: accountant.email, role: "ACCOUNTANT" });
      expect((await api.as(accountant).request("POST", C("/periods/2026-03/close"), {})).status).toBe(200);
      expect((await api.as(viewer).request("POST", C("/periods/2026-03/reopen"), { reason: "Quiero reabrir" })).status).toBe(403);
      const reopened = await api.as(accountant).request("POST", C("/periods/2026-03/reopen"), { reason: "Corregir glosa" });
      expect(reopened.status).toBe(200);
      expect(reopened.json.reopenedBy).toContain("contador-cierre@aysunat.test");

      const outsider = await api.createUser("ajeno-cierre@aysunat.test");
      await api.as(outsider).request("POST", "/api/companies", companyBody({ ruc: "20100066603", legalName: "OTRA SAC" }));
      for (const path of ["/periods?year=2026", "/periods/2026-03/closing-check"]) {
        expect([403, 404]).toContain((await api.as(outsider).request("GET", C(path))).status);
      }
      expect([403, 404]).toContain((await api.as(outsider).request("POST", C("/periods/2026-03/close"), {})).status);
    });
  });
}
