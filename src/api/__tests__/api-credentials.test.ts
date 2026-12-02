import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { CredentialKeyRing } from "../../modules/credentials/credential-cipher.js";
import { buildTestPfx, testMasterKey, type TestPfx } from "../../modules/credentials/__tests__/test-certificates.js";
import { createApiServices, type EmissionSettings } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi, TestUser } from "./api-test-client.js";

/**
 * Certificado digital y Clave SOL por empresa a través de la API:
 * cifrado en reposo, permisos por rol, aislamiento entre empresas y uso al emitir.
 * Se ejecuta en memoria y, si hay TEST_DATABASE_URL, también sobre PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const ring = () => new CredentialKeyRing({ id: "k1", key: testMasterKey(9) });
const SOL_PASSWORD = "Clave-SOL-Secreta-123";

type Services = ReturnType<typeof createApiServices>;
interface Env {
  api: ApiTestClient;
  pool?: Pool;
  reset(): Promise<void>;
  /** Otra API con otra configuración (datos vacíos). */
  withServices(build: (persistence: ReturnType<typeof createPersistence>) => Services): Promise<ApiTestClient>;
  teardown(): Promise<void>;
}

interface Backend {
  name: string;
  enabled: boolean;
  setup(): Promise<Env>;
}

const backends: Backend[] = [
  {
    name: "memoria",
    enabled: true,
    async setup() {
      let persistence = createPersistence({ allowMemory: true });
      let api = await startApi({ services: createApiServices(persistence, {}, {}, { credentialKeyRing: ring() }) });
      const extra: ApiTestClient[] = [];
      return {
        get api() { return api; },
        async reset() {
          await api.close();
          persistence = createPersistence({ allowMemory: true });
          api = await startApi({ services: createApiServices(persistence, {}, {}, { credentialKeyRing: ring() }) });
        },
        async withServices(build) {
          // Datos propios: el servidor de prueba crea su propio usuario titular.
          const client = await startApi({ services: build(createPersistence({ allowMemory: true })) });
          extra.push(client);
          return client;
        },
        async teardown() {
          await api.close();
          await Promise.all(extra.map((client) => client.close()));
        },
      };
    },
  },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      const persistence = createPersistence({ pool: db.pool });
      const api = await startApi({ services: createApiServices(persistence, {}, {}, { credentialKeyRing: ring() }) });
      const extra: ApiTestClient[] = [];
      return {
        api,
        pool: db.pool,
        async reset() {
          await truncateAll(db.pool);
          await api.resetDefaultUser();
        },
        async withServices(build) {
          // Misma base, vaciada: el servidor de prueba crea su propio usuario titular.
          await truncateAll(db.pool);
          const client = await startApi({ services: build(createPersistence({ pool: db.pool })) });
          extra.push(client);
          return client;
        },
        async teardown() {
          await api.close();
          await Promise.all(extra.map((client) => client.close()));
          await db.drop();
        },
      };
    },
  },
];

let pfxA: TestPfx;
beforeAll(() => {
  pfxA = buildTestPfx({ ruc: "10445533811", password: "pfx-pass-ñ" });
});

const certBody = (pfx: TestPfx, over: Record<string, unknown> = {}) => ({ pfxBase64: pfx.pfx.toString("base64"), password: pfx.password, ...over });

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Credenciales por empresa (${backend.name})`, () => {
    let env: Env;
    let api: ApiTestClient;
    let a: string;
    let b: string;
    const A = (path: string) => `/api/companies/${a}${path}`;

    beforeAll(async () => {
      env = await backend.setup();
    });
    afterAll(async () => env?.teardown());

    beforeEach(async () => {
      await env.reset();
      api = env.api;
      const ca = await api.request("POST", "/api/companies", companyBody());
      const cb = await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786", legalName: "OTRA EMPRESA S.A.C." }));
      expect([ca.status, cb.status]).toEqual([201, 201]);
      a = ca.json.id;
      b = cb.json.id;
    });

    async function member(email: string, role: string): Promise<TestUser> {
      const user = await api.createUser(email);
      expect((await api.request("POST", A("/members"), { email, role })).status).toBe(201);
      return user;
    }

    it("sube certificado y Clave SOL; las respuestas y el estado nunca incluyen secretos", async () => {
      const empty = await api.request("GET", A("/credentials"));
      expect(empty.status).toBe(200);
      expect(empty.json).toEqual({ encryptionConfigured: true, activeKeyId: "k1", certificate: null, sol: null });

      const cert = await api.request("PUT", A("/credentials/certificate"), certBody(pfxA));
      expect(cert.status).toBe(200);
      expect(cert.json.certificate).toMatchObject({ rucMatches: true, status: "VALID", updatedBy: api.user.id });
      expect(cert.json.warnings).toEqual([]);

      const sol = await api.request("PUT", A("/credentials/sol"), { solUser: "usuario1", solPassword: SOL_PASSWORD });
      expect(sol.status).toBe(200);
      expect(sol.json.sol).toMatchObject({ solUserHint: "US*****1" });

      const status = await api.request("GET", A("/credentials"));
      const company = await api.request("GET", A(""));
      const list = await api.request("GET", "/api/companies");
      const events = await api.request("GET", A("/credentials/events"));
      for (const response of [cert, sol, status, company, list, events]) {
        const text = JSON.stringify(response.json);
        expect(text).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE|USUARIO1|aysv1:/);
        expect(text).not.toContain(SOL_PASSWORD);
        expect(text).not.toContain(pfxA.password);
      }
      expect(company.json).toMatchObject({ hasCertificate: true, hasSolCredentials: true });
      expect(company.json).not.toHaveProperty("certAlias");
      expect(events.json.data.map((event: { action: string }) => event.action)).toEqual(["SOL_SET", "CERTIFICATE_SET"]);
    });

    it("valida la entrada: base64, contraseña del certificado, vencimiento y usuario SOL", async () => {
      expect((await api.request("PUT", A("/credentials/certificate"), certBody(pfxA, { pfxBase64: "%%%" }))).json.error.code).toBe("INVALID_INPUT");
      const wrong = await api.request("PUT", A("/credentials/certificate"), certBody(pfxA, { password: "otra" }));
      expect([wrong.status, wrong.json.error.code]).toEqual([422, "INVALID_CERTIFICATE"]);
      const expired = buildTestPfx({ notBefore: new Date(Date.now() - 400 * 86400000), notAfter: new Date(Date.now() - 86400000) });
      expect((await api.request("PUT", A("/credentials/certificate"), certBody(expired))).json.error.code).toBe("CERTIFICATE_EXPIRED");
      const badSol = await api.request("PUT", A("/credentials/sol"), { solUser: "con espacio", solPassword: "x" });
      expect([badSol.status, badSol.json.error.code]).toEqual([422, "INVALID_SOL_CREDENTIALS"]);
      expect((await api.request("PUT", A("/credentials/sol"), { solUser: "USUARIO1" })).status).toBe(400);
      expect((await api.request("GET", A("/credentials"))).json.certificate).toBeNull();
    });

    it("solo titular y administrador cambian credenciales; contador y facturador ven el estado; consulta no", async () => {
      const admin = await member("admin@aysunat.test", "ADMIN");
      const accountant = await member("contador@aysunat.test", "ACCOUNTANT");
      const billing = await member("facturador@aysunat.test", "BILLING");
      const viewer = await member("consulta@aysunat.test", "VIEWER");

      expect((await api.as(admin).request("PUT", A("/credentials/sol"), { solUser: "USUARIO1", solPassword: SOL_PASSWORD })).status).toBe(200);
      for (const user of [accountant, billing]) {
        expect((await api.as(user).request("GET", A("/credentials"))).status).toBe(200);
        expect((await api.as(user).request("PUT", A("/credentials/sol"), { solUser: "OTRO", solPassword: "x" })).status).toBe(403);
        expect((await api.as(user).request("PUT", A("/credentials/certificate"), certBody(pfxA))).status).toBe(403);
        expect((await api.as(user).request("DELETE", A("/credentials/sol"))).status).toBe(403);
      }
      expect((await api.as(viewer).request("GET", A("/credentials"))).status).toBe(403);
      expect((await api.as(null).request("GET", A("/credentials"))).status).toBe(401);
      expect((await api.as(admin).request("DELETE", A("/credentials/sol"))).status).toBe(200);
      expect((await api.as(admin).request("DELETE", A("/credentials/sol"))).json.error.code).toBe("CREDENTIAL_NOT_FOUND");
      expect((await api.as(admin).request("DELETE", A("/credentials/otra-cosa"))).status).toBe(404);
    });

    it("aísla las credenciales entre empresas", async () => {
      expect((await api.request("PUT", A("/credentials/sol"), { solUser: "USUARIO1", solPassword: SOL_PASSWORD })).status).toBe(200);
      const outsider = await api.createUser("ajeno@aysunat.test");
      const own = await api.as(outsider).request("POST", "/api/companies", companyBody({ ruc: "20100066603", legalName: "AJENA S.A.C." }));
      expect(own.status).toBe(201);
      // Un titular de otra empresa no ve ni toca las de A (404, como si no existiera).
      for (const [method, path, body] of [
        ["GET", A("/credentials"), undefined],
        ["GET", A("/credentials/events"), undefined],
        ["PUT", A("/credentials/sol"), { solUser: "INTRUSO", solPassword: "x" }],
        ["PUT", A("/credentials/certificate"), certBody(pfxA)],
        ["DELETE", A("/credentials/sol"), undefined],
      ] as const) {
        expect((await api.as(outsider).request(method, path, body)).status).toBe(404);
      }
      // La empresa B (mismo titular) no hereda las credenciales de A.
      expect((await api.request("GET", `/api/companies/${b}/credentials`)).json.sol).toBeNull();
      expect(await api.services.credentials.getSolCredentials(b)).toBeNull();
      expect(await api.services.credentials.getSolCredentials(a)).toEqual({ usuarioSol: "USUARIO1", claveSol: SOL_PASSWORD });
    });

    it("firma los comprobantes con el certificado propio de la empresa", async () => {
      expect((await api.request("PUT", A("/credentials/certificate"), certBody(pfxA))).status).toBe(200);
      const emitted = await api.request("POST", A("/cpe"), invoiceBody({ options: { returnFiles: ["xml"] } }));
      expect(emitted.status).toBe(201);
      const certBase64 = pfxA.certificatePem.replace(/-----[^-]+-----|\s/g, "");
      expect(emitted.json.files.xmlSigned.replace(/\s/g, "")).toContain(certBase64);
      // La empresa B, sin certificado propio, no firma con el de A.
      const other = await api.request("POST", `/api/companies/${b}/cpe`, invoiceBody({ options: { returnFiles: ["xml"] } }));
      expect(other.status).toBe(201);
      expect(other.json.files.xmlSigned.replace(/\s/g, "")).not.toContain(certBase64);
    });

    it("exige certificado y Clave SOL de la empresa para enviar en producción", async () => {
      const production: Partial<EmissionSettings> = { sunatSendEnabled: true, sunatEnvironment: "production", requireCertificate: true };
      const prodApi = await env.withServices((persistence) => createApiServices(persistence, production, {}, { credentialKeyRing: ring() }));
      const owner = prodApi.user;
      const created = await prodApi.as(owner).request("POST", "/api/companies", companyBody());
      expect(created.status).toBe(201);
      const id = created.json.id;
      const noCert = await prodApi.as(owner).request("POST", `/api/companies/${id}/cpe`, invoiceBody());
      expect([noCert.status, noCert.json.error.code]).toEqual([503, "CERTIFICATE_NOT_CONFIGURED"]);
      expect((await prodApi.as(owner).request("PUT", `/api/companies/${id}/credentials/certificate`, certBody(pfxA))).status).toBe(200);
      const noSol = await prodApi.as(owner).request("POST", `/api/companies/${id}/cpe`, invoiceBody());
      expect([noSol.status, noSol.json.error.code]).toEqual([422, "SOL_CREDENTIALS_MISSING"]);
    });

    it("sin CREDENTIALS_MASTER_KEY informa el estado pero no guarda credenciales", async () => {
      const noKeyApi = await env.withServices((persistence) => createApiServices(persistence));
      const owner = noKeyApi.user;
      const created = await noKeyApi.as(owner).request("POST", "/api/companies", companyBody());
      const path = `/api/companies/${created.json.id}/credentials`;
      expect((await noKeyApi.as(owner).request("GET", path)).json).toMatchObject({ encryptionConfigured: false, certificate: null });
      const put = await noKeyApi.as(owner).request("PUT", `${path}/sol`, { solUser: "USUARIO1", solPassword: "x" });
      expect([put.status, put.json.error.code]).toEqual([503, "ENCRYPTION_NOT_CONFIGURED"]);
    });

    if (backend.name === "PostgreSQL") {
      it("en la base de datos solo hay texto cifrado y el historial es inmutable", async () => {
        await api.request("PUT", A("/credentials/certificate"), certBody(pfxA));
        await api.request("PUT", A("/credentials/sol"), { solUser: "USUARIO1", solPassword: SOL_PASSWORD });
        const rows = await env.pool!.query(`SELECT * FROM private.company_credentials`);
        expect(rows.rowCount).toBe(2);
        const dump = JSON.stringify(rows.rows);
        expect(dump).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE|USUARIO1/);
        expect(dump).not.toContain(SOL_PASSWORD);
        expect(dump).not.toContain(pfxA.password);
        for (const row of rows.rows) expect(row.ciphertext.startsWith("aysv1:k1:")).toBe(true);
        const events = await env.pool!.query(`SELECT * FROM private.company_credential_events`);
        expect(JSON.stringify(events.rows)).not.toContain(SOL_PASSWORD);
        await expect(env.pool!.query(`UPDATE private.company_credential_events SET action = 'SOL_SET'`)).rejects.toThrow(/inmutable/);
        // Al eliminar la empresa se eliminan sus credenciales.
        await env.pool!.query(`DELETE FROM public.companies WHERE id = $1`, [a]);
        expect((await env.pool!.query(`SELECT 1 FROM private.company_credentials`)).rowCount).toBe(0);
      });
    }
  });
}
