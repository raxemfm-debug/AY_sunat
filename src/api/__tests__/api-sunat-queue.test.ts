import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { FakeSunat } from "../../modules/sunat-batch/__tests__/fake-sunat.js";
import { generateSelfSignedCertificate } from "../../modules/signing/certificate.service.js";
import type { SunatQueueWorker } from "../../modules/sunat-queue/sunat-queue.worker.js";
import { createApiServices, type ApiServices, type EmissionSettings } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

/**
 * Cola de envío a SUNAT de punta a punta: encolar por la API, ejecutar el trabajador con un reloj
 * controlado y comprobar reintentos, fallos y la consulta automática de tickets.
 * En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const START = Date.parse("2026-12-05T15:00:00Z"); // 10:00 en Lima

const boletaBody = (over: Record<string, unknown> = {}) =>
  invoiceBody({
    cpeType: "03",
    series: "B001",
    issueDate: "2026-12-04",
    client: { docType: "1", docNumber: "45678912", name: "MARIA PEREZ" },
    items: [{ code: "P1", description: "Producto", quantity: "1", unitPrice: "118.00", priceIncludesIgv: true, affectationType: "10" }],
    ...over,
  });

interface Env {
  api: ApiTestClient;
  services: ApiServices;
  persistence: Persistence;
  sunat: FakeSunat;
  clock: { now: number };
  reset(settings?: Partial<EmissionSettings>): Promise<void>;
  teardown(): Promise<void>;
}

function makeEnv(createPersistenceFor: () => Persistence, onReset: () => Promise<void>, onTeardown: () => Promise<void>): Env {
  const sunat = new FakeSunat();
  const clock = { now: START };
  let api: ApiTestClient | undefined;
  let services!: ApiServices;
  let persistence!: Persistence;
  return {
    get api() { return api!; },
    get services() { return services; },
    get persistence() { return persistence; },
    sunat,
    clock,
    async reset(settings = {}) {
      await api?.close();
      await onReset();
      sunat.outcome = "accept";
      sunat.script = [];
      sunat.calls = [];
      clock.now = START;
      persistence = createPersistenceFor();
      services = createApiServices(
        persistence,
        { sunatSendEnabled: true, sunatFetch: sunat.fetch, ...settings },
        {},
        { now: () => new Date(clock.now) },
      );
      api = await startApi({ services });
    },
    async teardown() {
      await api?.close();
      await onTeardown();
    },
  };
}

const backends: Array<{ name: string; enabled: boolean; setup(): Promise<Env> }> = [
  {
    name: "memoria",
    enabled: true,
    async setup() {
      return makeEnv(() => createPersistence({ allowMemory: true }), async () => undefined, async () => undefined);
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      return makeEnv(() => createPersistence({ pool: db.pool }), () => truncateAll(db.pool), () => db.drop());
    },
  },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Cola de envío a SUNAT (${backend.name})`, () => {
    let env: Env;
    let api: ApiTestClient;
    let worker: SunatQueueWorker;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;
    const advance = (ms: number) => { env.clock.now += ms; };
    const sendBills = () => env.sunat.calls.filter((c) => c.operation === "sendBill").length;

    async function emit(body: Record<string, unknown>, options: Record<string, unknown> = { sendToSunat: false }) {
      const res = await api.request("POST", C("/cpe"), { ...body, options });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json;
    }
    const cpeStatus = async (id: string) => (await api.request("GET", C(`/cpe/${id}`))).json.document.status;
    const job = async (id: string) => (await api.request("GET", C(`/sunat/jobs/${id}`))).json;

    beforeAll(async () => {
      env = await backend.setup();
    });
    afterAll(async () => env?.teardown());

    async function fresh(settings?: Partial<EmissionSettings>) {
      await env.reset(settings);
      api = env.api;
      // random fijo en 0,5: las esperas salen exactas (30 s, 60 s, 15 s...).
      worker = env.services.createSunatWorker({ random: () => 0.5, workerId: "w1" });
      const company = await api.request("POST", "/api/companies", companyBody());
      expect(company.status).toBe(201);
      companyId = company.json.id;
    }
    beforeEach(() => fresh());

    it("emite con options.queue, responde sin esperar a SUNAT y el trabajador lo deja ACEPTADO", async () => {
      const emitted = await emit(invoiceBody(), { queue: true });
      expect(emitted.status).toBe("FIRMADO");
      expect(emitted.job).toMatchObject({ kind: "SEND_CPE", targetId: emitted.cpeId, status: "PENDING", attempts: 0 });
      expect(sendBills()).toBe(0);

      expect(await worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
      expect(sendBills()).toBe(1);
      expect(await cpeStatus(emitted.cpeId)).toBe("ACEPTADO");
      const done = await job(emitted.job.id);
      expect(done).toMatchObject({ status: "DONE", attempts: 1 });
      expect(done.result).toContain("ACEPTADO (0)");
      expect(done.lastError).toBeUndefined();

      // Ya aceptado: no se puede volver a encolar.
      const again = await api.request("POST", C(`/cpe/${emitted.cpeId}/send`));
      expect(again.status).toBe(409);
      expect(again.json.error.code).toBe("CPE_NOT_SENDABLE");
    });

    it("reintenta con espera creciente ante SUNAT ocupada, red caída y HTTP 503", async () => {
      env.sunat.script = ["busy", "network", "http-503"];
      const { cpeId, job: queued } = await emit(invoiceBody(), { queue: true });

      expect(await worker.runOnce()).toMatchObject({ claimed: 1, retried: 1 });
      let current = await job(queued.id);
      expect(current).toMatchObject({ status: "PENDING", attempts: 1, lastErrorCode: "0130" });
      expect(Date.parse(current.runAt) - env.clock.now).toBe(30_000);
      expect(await cpeStatus(cpeId)).toBe("ENVIADO_SUNAT");

      // Antes de tiempo no se toma.
      advance(29_000);
      expect((await worker.runOnce()).claimed).toBe(0);

      advance(1_000);
      expect(await worker.runOnce()).toMatchObject({ retried: 1 });
      current = await job(queued.id);
      expect(current).toMatchObject({ attempts: 2, lastErrorCode: "NETWORK_ERROR" });
      expect(Date.parse(current.runAt) - env.clock.now).toBe(60_000);

      advance(60_000);
      expect(await worker.runOnce()).toMatchObject({ retried: 1 });
      current = await job(queued.id);
      expect(current).toMatchObject({ attempts: 3, lastErrorCode: "HTTP_503" });
      expect(Date.parse(current.runAt) - env.clock.now).toBe(120_000);

      advance(120_000);
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await job(queued.id)).toMatchObject({ status: "DONE", attempts: 4 });
      expect(await cpeStatus(cpeId)).toBe("ACEPTADO");
      expect(sendBills()).toBe(4);
    });

    it("tras agotar los intentos queda FAILED y se puede reintentar a mano", async () => {
      await fresh({ queuePolicy: { maxAttempts: 2 } });
      env.sunat.outcome = "busy";
      const { cpeId, job: queued } = await emit(invoiceBody(), { queue: true });
      await worker.runOnce();
      advance(30_000);
      expect(await worker.runOnce()).toMatchObject({ failed: 1 });
      const failed = await job(queued.id);
      expect(failed).toMatchObject({ status: "FAILED", attempts: 2, lastErrorCode: "0130" });
      expect(failed.lastError).toContain("Sin éxito tras 2 intentos");
      expect(await cpeStatus(cpeId)).toBe("ENVIADO_SUNAT");

      const listed = await api.request("GET", C("/sunat/jobs?status=FAILED"));
      expect(listed.json.data.map((j: any) => j.id)).toEqual([queued.id]);

      env.sunat.outcome = "accept";
      const retried = await api.request("POST", C(`/sunat/jobs/${queued.id}/retry`));
      expect(retried.status, JSON.stringify(retried.json)).toBe(202);
      expect(retried.json).toMatchObject({ status: "PENDING", attempts: 0 });
      expect((await api.request("POST", C(`/sunat/jobs/${queued.id}/retry`))).json.error.code).toBe("JOB_NOT_RETRYABLE");
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await cpeStatus(cpeId)).toBe("ACEPTADO");
    });

    it("no reintenta lo que hay que corregir ni lo que SUNAT rechazó", async () => {
      env.sunat.script = ["auth-fault"];
      const wrongSol = await emit(invoiceBody(), { queue: true });
      expect(await worker.runOnce()).toMatchObject({ failed: 1 });
      expect(await job(wrongSol.job.id)).toMatchObject({ status: "FAILED", attempts: 1, lastErrorCode: "0102" });
      // Sigue firmado: tras corregir la Clave SOL se reenvía.
      expect(await cpeStatus(wrongSol.cpeId)).toBe("FIRMADO_XML");

      env.sunat.script = ["reject"];
      const rejected = await emit(invoiceBody(), { queue: true });
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await cpeStatus(rejected.cpeId)).toBe("RECHAZADO");
      expect((await job(rejected.job.id)).result).toContain("RECHAZADO (2017)");
      expect(sendBills()).toBe(2);
    });

    it("si el envío al emitir falla por la red, encola el reintento automáticamente", async () => {
      // El envío al emitir exige certificado (de la empresa o del servidor).
      await fresh({ certificate: generateSelfSignedCertificate("SERVIDOR PRUEBA").certData });
      env.sunat.script = ["network"];
      const emitted = await emit(invoiceBody(), {});
      expect(emitted.status).toBe("ERROR_COMUNICACION");
      expect(emitted.job).toMatchObject({ kind: "SEND_CPE", status: "PENDING" });
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await cpeStatus(emitted.cpeId)).toBe("ACEPTADO");

      // Un fallo de credenciales al emitir no se encola solo: queda firmado para reenviarlo.
      env.sunat.script = ["auth-fault"];
      const wrong = await emit(invoiceBody(), {});
      expect(wrong.status).toBe("FIRMADO");
      expect(wrong.job).toBeNull();
      expect(await cpeStatus(wrong.cpeId)).toBe("FIRMADO_XML");
      const manual = await api.request("POST", C(`/cpe/${wrong.cpeId}/send`));
      expect(manual.status).toBe(202);
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await cpeStatus(wrong.cpeId)).toBe("ACEPTADO");
    });

    it("no duplica envíos: encolar dos veces devuelve el mismo trabajo y dos trabajadores no lo toman a la vez", async () => {
      const { cpeId } = await emit(invoiceBody());
      const first = await api.request("POST", C(`/cpe/${cpeId}/send`));
      const second = await api.request("POST", C(`/cpe/${cpeId}/send`));
      expect(first.status).toBe(202);
      expect(first.json.created).toBe(true);
      expect(second.json).toMatchObject({ created: false, job: { id: first.json.job.id } });

      const other = env.services.createSunatWorker({ random: () => 0.5, workerId: "w2" });
      const [a, b] = await Promise.all([worker.runOnce(), other.runOnce()]);
      expect(a.claimed + b.claimed).toBe(1);
      expect(sendBills()).toBe(1);
      expect(await cpeStatus(cpeId)).toBe("ACEPTADO");
    });

    it("si un trabajador se cae, otro retoma el trabajo al vencer la reserva y el primero ya no puede cerrarlo", async () => {
      const { job: queued } = await emit(invoiceBody(), { queue: true });
      const now = new Date(env.clock.now);
      const lease = 5 * 60_000;
      const claimed = await env.persistence.sunatJobs.claimDue(now.toISOString(), 5, "caido", new Date(env.clock.now + lease).toISOString());
      expect(claimed.map((j) => j.id)).toEqual([queued.id]);
      expect((await worker.runOnce()).claimed).toBe(0);

      advance(lease + 1_000);
      expect(await worker.runOnce()).toMatchObject({ claimed: 1, done: 1 });
      expect(await job(queued.id)).toMatchObject({ status: "DONE", attempts: 2 });
      const late = await env.persistence.sunatJobs.finish(queued.id, "caido", { status: "FAILED", lastError: "tarde" }, new Date(env.clock.now).toISOString());
      expect(late).toBeNull();
      expect((await job(queued.id)).status).toBe("DONE");
    });

    it("envía el resumen diario desde la cola y consulta el ticket hasta que SUNAT responde", async () => {
      const b1 = await emit(boletaBody());
      const b2 = await emit(boletaBody());
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", send: true, async: true });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      expect(created.json).toMatchObject({ status: "GENERADO", job: { kind: "SEND_BATCH", status: "PENDING" } });

      env.sunat.outcome = "pending";
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      const batch = await api.request("GET", C(`/sunat/batches/${created.json.id}`));
      expect(batch.json.status).toBe("EN_PROCESO");
      const polls = (await api.request("GET", C(`/sunat/jobs?kind=POLL_BATCH&targetId=${created.json.id}`))).json.data;
      expect(polls).toHaveLength(1);
      expect(Date.parse(polls[0].runAt) - env.clock.now).toBe(15_000);

      advance(15_000);
      expect(await worker.runOnce()).toMatchObject({ retried: 1 });
      const waiting = await job(polls[0].id);
      expect(waiting).toMatchObject({ status: "PENDING", attempts: 1 });
      expect(waiting.result).toContain("aún procesa");
      expect(Date.parse(waiting.runAt) - env.clock.now).toBe(22_500);

      env.sunat.outcome = "accept";
      advance(22_500);
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect(await job(polls[0].id)).toMatchObject({ status: "DONE" });
      expect((await api.request("GET", C(`/sunat/batches/${created.json.id}`))).json.status).toBe("ACEPTADO");
      expect(await cpeStatus(b1.cpeId)).toBe("ACEPTADO");
      expect(await cpeStatus(b2.cpeId)).toBe("ACEPTADO");
    });

    it("tras un envío directo deja programada la consulta, y recupera lotes EN_PROCESO sin consulta", async () => {
      await emit(boletaBody());
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", send: true });
      expect(created.json).toMatchObject({ status: "EN_PROCESO", job: { kind: "POLL_BATCH", status: "PENDING" } });

      // Lote enviado por fuera de la API (p. ej. antes de existir la cola): el trabajador le crea su consulta.
      await emit(boletaBody({ issueDate: "2026-12-03" }));
      const company = (await env.services.companies.findById(companyId))!;
      const manual = await env.services.sunatBatches.createDailySummary(company, { referenceDate: "2026-12-03" }, (await env.services.signingCertificate(companyId))!);
      await env.services.sunatBatches.send(company, manual.batch.id, await env.services.sunatContext(company));

      const summary = await worker.runOnce();
      expect(summary.pollsScheduled).toBe(1);
      expect(summary.claimed).toBe(1); // la consulta nueva vence ya; la del envío directo, en 15 s
      expect((await api.request("GET", C(`/sunat/batches/${manual.batch.id}`))).json.status).toBe("ACEPTADO");
      advance(15_000);
      expect(await worker.runOnce()).toMatchObject({ pollsScheduled: 0, done: 1 });
      expect((await api.request("GET", C(`/sunat/batches/${created.json.id}`))).json.status).toBe("ACEPTADO");
      // Una consulta ya terminada no se vuelve a crear.
      expect((await worker.runOnce()).pollsScheduled).toBe(0);
    });

    it("reintenta el envío de un lote si SUNAT no entrega ticket por estar ocupada", async () => {
      await emit(boletaBody());
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      env.sunat.script = ["busy"];
      const queued = await api.request("POST", C(`/sunat/batches/${created.json.id}/send?async=true`));
      expect(queued.status).toBe(202);
      expect(await worker.runOnce()).toMatchObject({ retried: 1 });
      expect(await job(queued.json.job.id)).toMatchObject({ status: "PENDING", lastErrorCode: "0130" });
      expect((await api.request("GET", C(`/sunat/batches/${created.json.id}`))).json.status).toBe("ERROR_ENVIO");
      advance(30_000);
      expect(await worker.runOnce()).toMatchObject({ done: 1 });
      expect((await api.request("GET", C(`/sunat/batches/${created.json.id}`))).json.status).toBe("EN_PROCESO");
    });

    it("aísla los trabajos por empresa y aplica los permisos por rol", async () => {
      const { cpeId, job: queued } = await emit(invoiceBody(), { queue: true });
      const other = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", legalName: "OTRA EMPRESA S.A.C." }));
      const O = (path: string) => `/api/companies/${other.json.id}${path}`;
      expect((await api.request("GET", O(`/sunat/jobs/${queued.id}`))).status).toBe(404);
      expect((await api.request("POST", O(`/sunat/jobs/${queued.id}/retry`))).status).toBe(404);
      expect((await api.request("POST", O(`/cpe/${cpeId}/send`))).status).toBe(404);
      expect((await api.request("GET", O("/sunat/jobs"))).json.data).toEqual([]);

      const roles: Record<string, Awaited<ReturnType<ApiTestClient["createUser"]>>> = {};
      for (const role of ["VIEWER", "ACCOUNTANT", "BILLING"]) {
        roles[role] = await api.createUser(`${role.toLowerCase()}@aysunat.test`);
        expect((await api.request("POST", C("/members"), { email: roles[role].email, role })).status).toBe(201);
      }
      expect((await api.as(roles.VIEWER).request("GET", C("/sunat/jobs"))).status).toBe(200);
      expect((await api.as(roles.VIEWER).request("POST", C(`/cpe/${cpeId}/send`))).status).toBe(403);
      expect((await api.as(roles.ACCOUNTANT).request("POST", C(`/cpe/${cpeId}/send`))).status).toBe(403);
      expect((await api.as(roles.BILLING).request("POST", C(`/cpe/${cpeId}/send`))).status).toBe(202);
      expect((await api.request("GET", C("/sunat/jobs?status=MAL"))).status).toBe(400);
    });

    it("estado de la cola: conteos, atrasados, ambiente, permisos y qué envía cada trabajo", async () => {
      const status = async (path = C("/sunat/queue-status")) => (await api.request("GET", path)).json;
      expect(await status()).toMatchObject({
        sunatSendEnabled: true, sunatEnvironment: "beta", solCredentialsMissing: false, canSend: true, canVoid: true,
        counts: { pending: 0, running: 0, failed: 0, done: 0, overdue: 0 },
      });

      const first = await emit(invoiceBody(), { queue: true });
      const second = await emit(invoiceBody(), { queue: true });
      expect((await status()).counts).toMatchObject({ pending: 2, overdue: 0 });
      // Nadie toma la cola en 2 minutos: se avisa.
      advance(2 * 60_000 + 1_000);
      expect((await status()).counts).toMatchObject({ pending: 2, overdue: 2 });

      const listed = (await api.request("GET", C("/sunat/jobs?limit=1"))).json;
      expect(listed.hasMore).toBe(true);
      expect(listed.data).toHaveLength(1);
      expect(listed.data[0].target).toMatchObject({ kind: "CPE", label: second.fullNumber, type: "01", status: "FIRMADO_XML", total: "2360.00", currency: "PEN" });
      const page2 = (await api.request("GET", C("/sunat/jobs?limit=1&offset=1"))).json;
      expect(page2.hasMore).toBe(false);
      expect(page2.data[0].target.label).toBe(first.fullNumber);

      await worker.runOnce();
      expect((await status()).counts).toMatchObject({ pending: 0, done: 2, overdue: 0 });
      const detail = await job(first.job.id);
      expect(detail.target).toMatchObject({ label: first.fullNumber, status: "ACEPTADO", sunatResponseCode: "0" });

      // Lotes: el destino trae el identificador y el ticket.
      await emit(boletaBody());
      env.sunat.outcome = "pending";
      const rc = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04", send: true, async: true });
      await worker.runOnce();
      const polls = (await api.request("GET", C("/sunat/jobs?kind=POLL_BATCH"))).json.data;
      expect(polls[0].target).toMatchObject({ kind: "BATCH", label: rc.json.identifier, type: "RC", status: "EN_PROCESO" });
      expect(polls[0].target.ticket).toBeTruthy();

      // Por rol y por empresa.
      const viewer = await api.createUser("viewer-cola@aysunat.test");
      expect((await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" })).status).toBe(201);
      expect(await (async () => (await api.as(viewer).request("GET", C("/sunat/queue-status"))).json)()).toMatchObject({ canSend: false, canVoid: false });
      const other = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", legalName: "OTRA EMPRESA S.A.C." }));
      expect((await status(`/api/companies/${other.json.id}/sunat/queue-status`)).counts).toMatchObject({ pending: 0, done: 0, failed: 0 });
      expect((await api.as(viewer).request("GET", `/api/companies/${other.json.id}/sunat/queue-status`)).status).toBe(404);

      // Producción sin Clave SOL: se avisa sin descifrar nada.
      await fresh({ sunatEnvironment: "production" });
      expect(await status()).toMatchObject({ sunatEnvironment: "production", solCredentialsMissing: true });
    });

    it("con el envío apagado no encola, y un trabajo pendiente falla sin llamar a SUNAT", async () => {
      await fresh({ sunatSendEnabled: false });
      const { cpeId } = await emit(invoiceBody());
      const res = await api.request("POST", C(`/cpe/${cpeId}/send`));
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe("SUNAT_SEND_DISABLED");
      expect((await api.request("POST", C("/cpe"), { ...invoiceBody(), options: { queue: true } })).status).toBe(409);

      const company = (await env.services.companies.findById(companyId))!;
      const { job: queued } = await env.services.sunatQueue.enqueueCpe(company, cpeId);
      expect(await worker.runOnce()).toMatchObject({ failed: 1 });
      expect(await job(queued.id)).toMatchObject({ status: "FAILED", lastErrorCode: "SUNAT_SEND_DISABLED" });
      expect(sendBills()).toBe(0);

      await fresh({ sunatEnvironment: "production" });
      const prod = await emit(invoiceBody());
      const noSol = await api.request("POST", C(`/cpe/${prod.cpeId}/send`));
      expect(noSol.status).toBe(422);
      expect(noSol.json.error.code).toBe("SOL_CREDENTIALS_MISSING");
    });
  });
}
