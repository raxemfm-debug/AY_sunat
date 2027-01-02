import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { MemoryAccountingLedgerRepository } from "../../database/repositories/accounting-ledger.repository.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { AnnualCloseApplication } from "../accounting/annual-close.application.js";
import { PostgresAnnualCloseRepository } from "../accounting/postgres-annual-close.repository.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, entryBody, startApi } from "./api-test-client.js";

/**
 * Contabilidad › Cierre anual sobre el mismo libro que la contabilidad: estado del ejercicio,
 * vista previa con bloqueos, vista previa desactualizada, confirmación, apertura del siguiente
 * ejercicio, bloqueo posterior del ejercicio y permisos. En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;

interface Backend {
  name: string;
  enabled: boolean;
  setup(): Promise<{ make(): { persistence: Persistence; application: AnnualCloseApplication }; reset(): Promise<void>; teardown(): Promise<void> }>;
}
const backends: Backend[] = [
  {
    name: "memoria",
    enabled: true,
    async setup() {
      return {
        make: () => {
          const persistence = createPersistence({ allowMemory: true });
          return { persistence, application: new AnnualCloseApplication(persistence.ledger as MemoryAccountingLedgerRepository) };
        },
        reset: async () => undefined,
        teardown: async () => undefined,
      };
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      return {
        make: () => ({ persistence: createPersistence({ pool: db.pool }), application: new AnnualCloseApplication(new PostgresAnnualCloseRepository(db.pool)) }),
        reset: () => truncateAll(db.pool),
        teardown: () => db.drop(),
      };
    },
  },
];

const sale = (period: string, day = "10") => entryBody({
  accountingPeriod: period,
  entryDate: `${period}-${day}`,
  glosa: `Venta ${period}`,
  lines: [
    { accountCode: "1212", debit: "1180.00" },
    { accountCode: "40111", credit: "180.00" },
    { accountCode: "70121", credit: "1000.00" },
  ],
});
const expense = (period: string) => entryBody({
  accountingPeriod: period,
  entryDate: `${period}-15`,
  glosa: `Servicios ${period}`,
  lines: [
    { accountCode: "6361", debit: "300.00" },
    { accountCode: "4212", credit: "300.00" },
  ],
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Cierre anual en la API (${backend.name})`, () => {
    let env: Awaited<ReturnType<Backend["setup"]>>;
    let api: ApiTestClient;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;
    const status = (year = "2026") => api.request("GET", `/api/accounting/annual-close?companyId=${companyId}&fiscalYear=${year}`);
    const preview = (over: Record<string, unknown> = {}) => api.request("POST", "/api/accounting/annual-close/preview", { companyId, fiscalYear: "2026", ...over });

    beforeAll(async () => { env = await backend.setup(); });
    afterAll(async () => { await api?.close(); await env?.teardown(); });
    beforeEach(async () => {
      await api?.close();
      await env.reset();
      const { persistence, application } = env.make();
      api = await startApi({ services: createApiServices(persistence, { sunatSendEnabled: false }, {}, {}), application });
      companyId = (await api.request("POST", "/api/companies", companyBody())).json.id;
      for (const body of [sale("2026-01"), expense("2026-01"), sale("2026-02")]) {
        expect((await api.request("POST", C("/journal-entries"), body)).status).toBe(201);
      }
    });

    it("ve los asientos del libro y bloquea mientras haya meses abiertos o borradores", async () => {
      const open = await status();
      expect(open.status).toBe(200);
      expect(open.json).toMatchObject({ fiscalYear: "2026", status: "OPEN" });
      expect(open.json.record).toBeUndefined();

      const blocked = await preview();
      expect(blocked.status).toBe(200);
      expect(blocked.json.canClose).toBe(false);
      expect(blocked.json.validation.totalEntries).toBe(3);
      expect(blocked.json.validation.unclosedPeriods).toEqual(["2026-01", "2026-02"]);
      expect(blocked.json.accountingResult).toBe("1700.00");
      expect(blocked.json.resultType).toBe("PROFIT");
      expect(blocked.json.entries.length).toBeGreaterThan(0);
      expect(blocked.json.plannedEntries).toBeUndefined();

      expect((await api.request("POST", C("/periods/2026-01/close"), {})).status).toBe(200);
      expect((await api.request("POST", C("/journal-entries"), { ...expense("2026-02"), status: "DRAFT" })).status).toBe(201);
      const draft = await preview();
      expect(draft.json.canClose).toBe(false);
      expect(draft.json.validation.pendingEntries).toHaveLength(1);
    });

    it("rechaza una vista previa desactualizada, cierra, abre el siguiente ejercicio y bloquea el cerrado", async () => {
      for (const period of ["2026-01", "2026-02"]) expect((await api.request("POST", C(`/periods/${period}/close`), {})).status).toBe(200);
      const first = await preview({ generateNextYearOpening: true });
      expect(first.json.canClose).toBe(true);
      expect(first.json.validation.errors).toEqual([]);

      // El libro cambia después de la vista previa: se reabre y se vuelve a cerrar febrero.
      expect((await api.request("POST", C("/periods/2026-02/reopen"), { reason: "Revisar la venta" })).status).toBe(200);
      expect((await api.request("POST", C("/periods/2026-02/close"), {})).status).toBe(200);
      const stale = await api.request("POST", "/api/accounting/annual-close/confirm", { companyId, fiscalYear: "2026", expectedRevision: first.json.revision, generateNextYearOpening: true });
      expect(stale.status).toBe(409);
      expect(stale.json.error.code).toBe("STALE_PREVIEW");

      const fresh = await preview({ generateNextYearOpening: true });
      expect(fresh.json.revision).not.toBe(first.json.revision);
      const confirmed = await api.request("POST", "/api/accounting/annual-close/confirm", {
        companyId, fiscalYear: "2026", expectedRevision: fresh.json.revision, generateNextYearOpening: true, notes: "Cierre revisado",
      });
      expect(confirmed.status).toBe(200);
      expect(confirmed.json).toMatchObject({ status: "CLOSED", closingNotes: "Cierre revisado", resultType: "PROFIT", accountingResult: "1700.00", closedBy: "titular@aysunat.test" });
      expect(confirmed.json.closingEntries.length).toBe(fresh.json.entries.filter((e: { isOpening?: boolean }) => !e.isOpening).length);
      expect(confirmed.json.nextYearOpeningEntry.accountingPeriod).toBe("2027-01");

      const closed = await status();
      expect(closed.json.status).toBe("CLOSED");
      expect(closed.json.record.closingEntryIds).toEqual(confirmed.json.closingEntryIds);

      const december = await api.request("GET", C("/journal-entries?period=2026-12"));
      expect(december.json.data.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining(confirmed.json.closingEntryIds));
      const january = await api.request("GET", C("/journal-entries?period=2027-01"));
      expect(january.json.data.map((e: { id: string }) => e.id)).toContain(confirmed.json.nextYearOpeningEntry.id);

      expect((await preview()).status).toBe(409);
      expect((await preview()).json.error.code).toBe("ALREADY_CLOSED");
      expect((await api.request("POST", "/api/accounting/annual-close/confirm", { companyId, fiscalYear: "2026", expectedRevision: closed.json.revision })).status).toBe(409);
      expect((await api.request("POST", C("/journal-entries"), expense("2026-03"))).status).toBe(409);
      expect((await api.request("GET", C("/periods/2026-03/closing-check"))).json.fiscalYearClosed).toBe(true);
      const reopen = await api.request("POST", C("/periods/2026-02/reopen"), { reason: "Corregir venta" });
      expect(reopen.status).toBe(409);
      expect(reopen.json.error.message).toMatch(/2026 se encuentra cerrado/);
      expect((await api.request("POST", C("/periods/2026-03/close"), { allowEmptyPeriod: true })).status).toBe(409);
    });

    it("no ofrece la apertura si enero del ejercicio siguiente ya está cerrado", async () => {
      for (const period of ["2026-01", "2026-02"]) expect((await api.request("POST", C(`/periods/${period}/close`), {})).status).toBe(200);
      expect((await api.request("POST", C("/periods/2027-01/close"), { allowEmptyPeriod: true })).status).toBe(200);
      const withOpening = await preview({ generateNextYearOpening: true });
      expect(withOpening.json.canClose).toBe(false);
      expect(withOpening.json.validation.errors.join(" ")).toMatch(/período 2027-01 está cerrado/);
      const without = await preview();
      expect(without.json.canClose).toBe(true);
      const ok = await api.request("POST", "/api/accounting/annual-close/confirm", { companyId, fiscalYear: "2026", expectedRevision: without.json.revision });
      expect(ok.status).toBe(200);
      expect(ok.json.nextYearOpeningEntry).toBeUndefined();
    });

    it("lector ve el estado y la vista previa pero no confirma; facturador y ajenos no ven nada", async () => {
      const viewer = await api.createUser("lector@aysunat.test");
      const billing = await api.createUser("facturador@aysunat.test");
      const outsider = await api.createUser("ajeno@aysunat.test");
      expect((await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" })).status).toBe(201);
      expect((await api.request("POST", C("/members"), { email: billing.email, role: "BILLING" })).status).toBe(201);
      const url = `/api/accounting/annual-close?companyId=${companyId}&fiscalYear=2026`;
      expect((await api.as(viewer).request("GET", url)).status).toBe(200);
      expect((await api.as(viewer).request("POST", "/api/accounting/annual-close/preview", { companyId, fiscalYear: "2026" })).status).toBe(200);
      expect((await api.as(viewer).request("POST", "/api/accounting/annual-close/confirm", { companyId, fiscalYear: "2026", expectedRevision: 0 })).status).toBe(403);
      expect((await api.as(billing).request("GET", url)).status).toBe(403);
      expect((await api.as(outsider).request("GET", url)).status).toBe(404);
      expect((await api.request("GET", `/api/accounting/annual-close?companyId=${companyId}&fiscalYear=26`)).status).toBe(400);
      expect((await api.request("GET", "/api/accounting/annual-close?fiscalYear=2026")).status).toBe(400);
    });
  });
}
