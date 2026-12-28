import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { FakeSunat } from "../../modules/sunat-batch/__tests__/fake-sunat.js";
import { createApiServices, type EmissionSettings } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

/**
 * Resumen diario (RC) y comunicación de baja (RA) de punta a punta por la API,
 * contra una SUNAT simulada. En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const NOW = () => new Date("2026-12-05T15:00:00Z"); // 10:00 en Lima

const boletaBody = (over: Record<string, unknown> = {}) =>
  invoiceBody({
    cpeType: "03",
    series: "B001",
    issueDate: "2026-12-04",
    client: { docType: "1", docNumber: "45678912", name: "MARIA PEREZ" },
    items: [{ code: "P1", description: "Producto", quantity: "1", unitPrice: "118.00", priceIncludesIgv: true, affectationType: "10" }],
    ...over,
  });

const creditNoteBody = (correlative = 1) =>
  boletaBody({
    cpeType: "07",
    series: "BC01",
    creditNoteInfo: { discrepancyCode: "01", discrepancyReason: "Devolución", modifiedDocType: "03", modifiedDocSeries: "B001", modifiedDocCorrelative: correlative },
  });

interface Env {
  api: ApiTestClient;
  sunat: FakeSunat;
  reset(settings?: Partial<EmissionSettings>): Promise<void>;
  teardown(): Promise<void>;
}

const backends: Array<{ name: string; enabled: boolean; setup(): Promise<Env> }> = [
  {
    name: "memoria",
    enabled: true,
    async setup() {
      const sunat = new FakeSunat();
      const make = (settings: Partial<EmissionSettings> = {}) =>
        startApi({
          services: createApiServices(createPersistence({ allowMemory: true }), { sunatSendEnabled: true, sunatFetch: sunat.fetch, ...settings }, {}, { now: NOW }),
        });
      let api = await make();
      return {
        get api() { return api; },
        sunat,
        async reset(settings) {
          await api.close();
          sunat.outcome = "accept";
          sunat.calls = [];
          api = await make(settings);
        },
        teardown: () => api.close(),
      };
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      const sunat = new FakeSunat();
      const make = (settings: Partial<EmissionSettings> = {}) =>
        startApi({
          services: createApiServices(createPersistence({ pool: db.pool }), { sunatSendEnabled: true, sunatFetch: sunat.fetch, ...settings }, {}, { now: NOW }),
        });
      let api: ApiTestClient | undefined;
      return {
        get api() { return api!; },
        sunat,
        async reset(settings) {
          await api?.close();
          await truncateAll(db.pool);
          sunat.outcome = "accept";
          sunat.calls = [];
          api = await make(settings);
        },
        async teardown() {
          await api?.close();
          await db.drop();
        },
      };
    },
  },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Resumen diario y bajas (${backend.name})`, () => {
    let env: Env;
    let api: ApiTestClient;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;

    async function emit(body: Record<string, unknown>): Promise<string> {
      const res = await api.request("POST", C("/cpe"), { ...body, options: { sendToSunat: false } });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json.cpeId;
    }
    async function cpeStatus(id: string): Promise<string> {
      return (await api.request("GET", C(`/cpe/${id}`))).json.document.status;
    }
    async function sendAndResolve(batchId: string) {
      const sent = await api.request("POST", C(`/sunat/batches/${batchId}/send`));
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
      return api.request("POST", C(`/sunat/batches/${batchId}/status`));
    }

    beforeAll(async () => {
      env = await backend.setup();
    });
    afterAll(async () => env?.teardown());

    async function fresh(settings?: Partial<EmissionSettings>) {
      await env.reset(settings);
      api = env.api;
      const company = await api.request("POST", "/api/companies", companyBody());
      expect(company.status).toBe(201);
      companyId = company.json.id;
    }
    beforeEach(() => fresh());

    it("informa boletas y notas de crédito del día, envía, consulta el ticket y las marca aceptadas", async () => {
      const b1 = await emit(boletaBody());
      const b2 = await emit(boletaBody());
      const nc = await emit(creditNoteBody(1));
      await emit(invoiceBody({ issueDate: "2026-12-04" })); // las facturas no van en el resumen
      await emit(boletaBody({ issueDate: "2026-12-03" })); // otra fecha

      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      expect(created.json).toMatchObject({ kind: "RC", identifier: "RC-20261205-1", status: "GENERADO", referenceDate: "2026-12-04", issueDate: "2026-12-05" });
      expect(created.json.lines.map((l: any) => l.fullNumber)).toEqual(["B001-00000001", "B001-00000002", "BC01-00000001"]);
      expect(created.json.xmlSigned).toBeUndefined();

      const detail = await api.request("GET", C(`/sunat/batches/${created.json.id}?include=xml`));
      expect(detail.json.xmlSigned).toContain("<cbc:ID>RC-20261205-1</cbc:ID>");
      expect(detail.json.xmlSigned).toContain('Signature Id="SignatureSP"');
      expect(detail.json.xmlSigned).toContain("<cbc:ID>B001-00000001</cbc:ID><cbc:DocumentTypeCode>03</cbc:DocumentTypeCode>");

      // Nada más pendiente para esa fecha.
      const again = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(again.status).toBe(422);
      expect(again.json.error.code).toBe("NOTHING_TO_SUMMARIZE");

      const sent = await api.request("POST", C(`/sunat/batches/${created.json.id}/send`));
      expect(sent.json).toMatchObject({ status: "EN_PROCESO", ticket: "1700000000001", sendAttempts: 1 });
      expect(env.sunat.calls[0]).toMatchObject({ operation: "sendSummary", fileName: "10445533811-RC-20261205-1.zip", username: "10445533811MODDATOS" });
      expect(env.sunat.calls[0].xml).toContain("SummaryDocuments-1");

      env.sunat.outcome = "pending";
      const pending = await api.request("POST", C(`/sunat/batches/${created.json.id}/status`));
      expect(pending.json.status).toBe("EN_PROCESO");

      env.sunat.outcome = "accept";
      const resolved = await api.request("POST", C(`/sunat/batches/${created.json.id}/status`));
      expect(resolved.json).toMatchObject({ status: "ACEPTADO", sunatResponseCode: "0" });
      expect(resolved.json.resolvedAt).toBeTruthy();
      for (const id of [b1, b2, nc]) expect(await cpeStatus(id)).toBe("ACEPTADO");

      const withCdr = await api.request("GET", C(`/sunat/batches/${created.json.id}?include=cdr`));
      expect(withCdr.json.cdrXml).toContain("ApplicationResponse");

      const twice = await api.request("POST", C(`/sunat/batches/${created.json.id}/status`));
      expect(twice.status).toBe(409);
      expect(twice.json.error.code).toBe("INVALID_STATE");

      const list = await api.request("GET", C("/sunat/batches?kind=RC"));
      expect(list.json.data).toHaveLength(1);
      expect(list.json.data[0].xmlSigned).toBeUndefined();
    });

    it("lista por fecha lo que falta informar, con su plazo, y lo quita al generar el resumen", async () => {
      await emit(boletaBody());
      await emit(boletaBody());
      await emit(creditNoteBody(1));
      await emit(boletaBody({ issueDate: "2026-12-03" }));
      await emit(invoiceBody({ issueDate: "2026-12-04" })); // las facturas se envían una por una

      const before = await api.request("GET", C("/sunat/daily-summaries/pending"));
      expect(before.status, JSON.stringify(before.json)).toBe(200);
      expect(before.json).toMatchObject({ today: "2026-12-05", maxDaysAfterIssue: 7, maxLinesPerBatch: 500, truncated: false });
      expect(before.json.days.map((d: any) => d.referenceDate)).toEqual(["2026-12-03", "2026-12-04"]);
      expect(before.json.days[1]).toMatchObject({
        count: 3, receipts: 2, creditNotes: 1, daysElapsed: 1, daysLeft: 6, expired: false, future: false, missingReference: [],
        totals: [{ currency: "PEN", total: "118.00" }],
      });
      expect(before.json.days[1].documents.map((d: any) => d.fullNumber)).toEqual(["B001-00000001", "B001-00000002", "BC01-00000001"]);

      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      const after = await api.request("GET", C("/sunat/daily-summaries/pending"));
      expect(after.json.days.map((d: any) => d.referenceDate)).toEqual(["2026-12-03"]);

      const list = await api.request("GET", C("/sunat/batches?kind=RC"));
      expect(list.status).toBe(200);
      expect(list.json.data[0]).toMatchObject({ identifier: "RC-20261205-1", status: "GENERADO", lineCount: 3, informCount: 3, voidCount: 0 });
      expect(list.json.data[0].xmlSigned).toBeUndefined();

      // Un rechazo devuelve los comprobantes a la lista de pendientes.
      env.sunat.outcome = "reject";
      await sendAndResolve(created.json.id);
      const again = await api.request("GET", C("/sunat/daily-summaries/pending"));
      expect(again.json.days.map((d: any) => d.referenceDate)).toEqual(["2026-12-03", "2026-12-04"]);
    });

    it("con cpeIds informa solo esos y explica los que no corresponden", async () => {
      const b1 = await emit(boletaBody());
      const f1 = await emit(invoiceBody({ issueDate: "2026-12-04" }));
      const other = await emit(boletaBody({ issueDate: "2026-12-03" }));
      const bad = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [b1, f1, other] });
      expect(bad.status).toBe(422);
      expect(bad.json.error.code).toBe("CPE_NOT_ELIGIBLE");
      expect(bad.json.error.details.problems.map((p: any) => p.fullNumber)).toEqual(["F001-00000001", "B001-00000002"]);

      const ok = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [b1] });
      expect(ok.status).toBe(201);
      const dup = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [b1] });
      expect(dup.status).toBe(409);
      expect(dup.json.error.code).toBe("BATCH_CONFLICT");
    });

    it("dos pedidos simultáneos no incluyen el mismo comprobante dos veces", async () => {
      const b1 = await emit(boletaBody());
      const results = await Promise.all(
        [1, 2, 3].map(() => api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [b1] })),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      const list = await api.request("GET", C("/sunat/batches"));
      expect(list.json.data.map((b: any) => b.identifier)).toEqual(["RC-20261205-1"]);
    });

    it("un rechazo libera los comprobantes para un nuevo resumen con el siguiente correlativo", async () => {
      const b1 = await emit(boletaBody());
      const first = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      env.sunat.outcome = "reject";
      const rejected = await sendAndResolve(first.json.id);
      expect(rejected.json).toMatchObject({ status: "RECHAZADO", sunatResponseCode: "2282" });
      expect(await cpeStatus(b1)).toBe("FIRMADO_XML");

      const second = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(second.status).toBe(201);
      expect(second.json.identifier).toBe("RC-20261205-2");
    });

    it("si SUNAT no entrega ticket queda ERROR_ENVIO y se puede reenviar", async () => {
      await emit(boletaBody());
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      env.sunat.outcome = "send-fault";
      const failed = await api.request("POST", C(`/sunat/batches/${created.json.id}/send`));
      expect(failed.json).toMatchObject({ status: "ERROR_ENVIO", sendAttempts: 1 });
      expect(failed.json.lastError).toMatch(/0151/);
      env.sunat.outcome = "network";
      expect((await api.request("POST", C(`/sunat/batches/${created.json.id}/send`))).json).toMatchObject({ status: "ERROR_ENVIO", sendAttempts: 2 });
      env.sunat.outcome = "accept";
      const retried = await api.request("POST", C(`/sunat/batches/${created.json.id}/send`));
      expect(retried.json).toMatchObject({ status: "EN_PROCESO", sendAttempts: 3 });
      expect(retried.json.lastError).toBeUndefined();
      const resend = await api.request("POST", C(`/sunat/batches/${created.json.id}/send`));
      expect(resend.status).toBe(409);
    });

    it("da de baja una factura (RA) y una boleta (RC estado 3) aceptadas, en lotes separados", async () => {
      const factura = await emit(invoiceBody({ issueDate: "2026-12-03" }));
      const boleta = await emit(boletaBody());

      const notAccepted = await api.request("POST", C("/sunat/voidings"), { items: [{ cpeId: factura, reason: "Error en el RUC" }] });
      expect(notAccepted.status).toBe(422);
      expect(notAccepted.json.error.code).toBe("CPE_NOT_ELIGIBLE");

      await api.services.cpe.updateStatus(factura, { status: "ACEPTADO", sunatResponseCode: "0" });
      const rc = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      await sendAndResolve(rc.json.id);

      const voided = await api.request("POST", C("/sunat/voidings"), {
        items: [
          { cpeId: boleta, reason: "Venta anulada" },
          { cpeId: factura, reason: "Error en el RUC" },
        ],
      });
      expect(voided.status, JSON.stringify(voided.json)).toBe(201);
      const [ra, rcVoid] = voided.json.data;
      expect(ra).toMatchObject({ kind: "RA", identifier: "RA-20261205-1", referenceDate: "2026-12-03" });
      expect(ra.lines[0]).toMatchObject({ fullNumber: "F001-00000001", action: "VOID", voidReason: "Error en el RUC" });
      expect(rcVoid).toMatchObject({ kind: "RC", identifier: "RC-20261205-2", referenceDate: "2026-12-04" });
      expect(rcVoid.lines[0]).toMatchObject({ fullNumber: "B001-00000001", action: "VOID", conditionCode: "3" });

      // Mientras están pendientes no se puede pedir otra baja de lo mismo.
      const dup = await api.request("POST", C("/sunat/voidings"), { items: [{ cpeId: factura, reason: "Otra vez" }] });
      expect(dup.status).toBe(409);
      expect(dup.json.error.code).toBe("BATCH_CONFLICT");

      const raXml = (await api.request("GET", C(`/sunat/batches/${ra.id}?include=xml`))).json.xmlSigned;
      expect(raXml).toContain("<sac:DocumentSerialID>F001</sac:DocumentSerialID><sac:DocumentNumberID>1</sac:DocumentNumberID>");
      const rcXml = (await api.request("GET", C(`/sunat/batches/${rcVoid.id}?include=xml`))).json.xmlSigned;
      expect(rcXml).toContain("<cbc:ConditionCode>3</cbc:ConditionCode>");

      expect((await sendAndResolve(ra.id)).json.status).toBe("ACEPTADO");
      expect((await sendAndResolve(rcVoid.id)).json.status).toBe("ACEPTADO");
      expect(await cpeStatus(factura)).toBe("DE_BAJA");
      expect(await cpeStatus(boleta)).toBe("DE_BAJA");
    });

    it("lista lo que se puede dar de baja, con destino, plazo y notas, y lo retira mientras la baja esté vigente", async () => {
      const factura = await emit(invoiceBody({ issueDate: "2026-12-03" }));
      const boleta = await emit(boletaBody());
      const old = await emit(invoiceBody({ issueDate: "2026-11-20" })); // fuera de plazo
      const firmada = await emit(invoiceBody({ issueDate: "2026-12-04" })); // aún no aceptada
      for (const id of [factura, old]) await api.services.cpe.updateStatus(id, { status: "ACEPTADO", sunatResponseCode: "0" });
      await sendAndResolve((await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" })).json.id);
      const nc = await emit(invoiceBody({
        cpeType: "07", series: "FC01", issueDate: "2026-12-04",
        creditNoteInfo: { discrepancyCode: "01", discrepancyReason: "Anulación", modifiedDocType: "01", modifiedDocSeries: "F001", modifiedDocCorrelative: 1 },
      }));

      const list = await api.request("GET", C("/sunat/voidings/candidates"));
      expect(list.status, JSON.stringify(list.json)).toBe(200);
      expect(list.json).toMatchObject({ today: "2026-12-05", maxDaysAfterIssue: 7, truncated: false });
      const ids = list.json.documents.map((doc: { id: string }) => doc.id);
      expect(ids).toEqual([factura, boleta]);
      expect(ids).not.toContain(old);
      expect(ids).not.toContain(firmada);
      expect(ids).not.toContain(nc);
      expect(list.json.documents[0]).toMatchObject({ fullNumber: "F001-00000001", destination: "RA", daysLeft: 5, creditNotes: ["FC01-00000001"], blockedReason: null });
      expect(list.json.documents[1]).toMatchObject({ fullNumber: "B001-00000001", destination: "RC", daysLeft: 6, creditNotes: [] });

      // Generar y encolar en un solo paso; mientras la baja está vigente desaparece de la lista.
      const voided = await api.request("POST", C("/sunat/voidings"), { items: [{ cpeId: factura, reason: "Error en el RUC" }], send: true, async: true });
      expect(voided.status, JSON.stringify(voided.json)).toBe(201);
      expect(voided.json.data[0]).toMatchObject({ kind: "RA", status: "GENERADO" });
      expect(voided.json.data[0].job).toMatchObject({ kind: "SEND_BATCH", status: "PENDING", targetId: voided.json.data[0].id });
      const after = (await api.request("GET", C("/sunat/voidings/candidates"))).json.documents.map((doc: { id: string }) => doc.id);
      expect(after).toEqual([boleta]);

      // Rechazada la baja, el comprobante vuelve a la lista.
      env.sunat.outcome = "reject";
      expect((await sendAndResolve(voided.json.data[0].id)).json.status).toBe("RECHAZADO");
      const again = (await api.request("GET", C("/sunat/voidings/candidates"))).json.documents.map((doc: { id: string }) => doc.id);
      expect(again).toEqual([factura, boleta]);

      expect((await api.request("POST", C("/sunat/voidings"), { items: [{ cpeId: boleta, reason: "x" }], async: true })).status).toBe(400);
    });

    it("respeta el plazo configurado desde la emisión", async () => {
      await emit(boletaBody({ issueDate: "2026-11-20" }));
      const late = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-11-20" });
      expect(late.status).toBe(422);
      expect(late.json.error.code).toBe("DEADLINE_EXCEEDED");
      const future = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-06" });
      expect(future.status).toBe(422);
    });

    it("valida la entrada", async () => {
      expect((await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "04/12/2026" })).status).toBe(400);
      expect((await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [] })).status).toBe(400);
      expect((await api.request("POST", C("/sunat/voidings"), { items: [{ cpeId: "x", reason: "" }] })).status).toBe(400);
      expect((await api.request("GET", C("/sunat/batches?kind=XX"))).status).toBe(400);
      expect((await api.request("GET", C("/sunat/batches/no-existe"))).status).toBe(404);
    });

    it("aísla los lotes por empresa y aplica los permisos por rol", async () => {
      const boleta = await emit(boletaBody());
      const rc = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      const other = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", legalName: "OTRA EMPRESA S.A.C." }));
      const O = (path: string) => `/api/companies/${other.json.id}${path}`;
      expect((await api.request("GET", O(`/sunat/batches/${rc.json.id}`))).status).toBe(404);
      expect((await api.request("POST", O(`/sunat/batches/${rc.json.id}/send`))).status).toBe(404);
      expect((await api.request("GET", O("/sunat/batches"))).json.data).toEqual([]);
      const cross = await api.request("POST", O("/sunat/daily-summaries"), { referenceDate: "2026-12-04", cpeIds: [boleta] });
      expect(cross.status).toBe(404);
      const crossVoid = await api.request("POST", O("/sunat/voidings"), { items: [{ cpeId: boleta, reason: "x" }] });
      expect(crossVoid.status).toBe(404);

      const outsider = await api.createUser("ajeno@aysunat.test");
      expect((await api.as(outsider).request("GET", C("/sunat/batches"))).status).toBe(404);

      const roles: Record<string, Awaited<ReturnType<ApiTestClient["createUser"]>>> = {};
      for (const role of ["VIEWER", "ACCOUNTANT", "BILLING"]) {
        roles[role] = await api.createUser(`${role.toLowerCase()}@aysunat.test`);
        expect((await api.request("POST", C("/members"), { email: roles[role].email, role })).status).toBe(201);
      }
      expect((await api.as(roles.VIEWER).request("GET", C("/sunat/batches"))).status).toBe(200);
      expect((await api.as(roles.VIEWER).request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" })).status).toBe(403);
      expect((await api.as(roles.VIEWER).request("POST", C(`/sunat/batches/${rc.json.id}/send`))).status).toBe(403);
      expect((await api.as(roles.ACCOUNTANT).request("POST", C("/sunat/voidings"), { items: [{ cpeId: boleta, reason: "x" }] })).status).toBe(403);
      // El facturador sí puede pedir bajas (aquí falla solo porque la boleta aún no está aceptada).
      const billing = await api.as(roles.BILLING).request("POST", C("/sunat/voidings"), { items: [{ cpeId: boleta, reason: "x" }] });
      expect(billing.status).toBe(422);
      expect((await api.as(roles.BILLING).request("POST", C(`/sunat/batches/${rc.json.id}/send`))).status).toBe(200);
    });

    it("no envía si el servidor tiene el envío apagado o falta la Clave SOL en producción", async () => {
      await fresh({ sunatSendEnabled: false });
      await emit(boletaBody());
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(created.status).toBe(201);
      const disabled = await api.request("POST", C(`/sunat/batches/${created.json.id}/send`));
      expect(disabled.status).toBe(409);
      expect(disabled.json.error.code).toBe("SUNAT_SEND_DISABLED");
      expect((await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", send: true })).status).toBe(409);

      await fresh({ sunatEnvironment: "production" });
      await emit(boletaBody());
      const prod = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      const noSol = await api.request("POST", C(`/sunat/batches/${prod.json.id}/send`));
      expect(noSol.status).toBe(422);
      expect(noSol.json.error.code).toBe("SOL_CREDENTIALS_MISSING");
      expect(env.sunat.calls).toEqual([]);
    });
  });
}
