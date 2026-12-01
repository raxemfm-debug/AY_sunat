import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createTestDatabase, type TestDatabase } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../app-services.js";
import { createApiServer } from "../http-server.js";
import { ApiTestClient, startApi, TEST_PASSWORD } from "./api-test-client.js";

/**
 * Dos instancias de la API (cada una con su propio pool de conexiones) sobre la misma
 * base: el bloqueo por intentos fallidos debe valer en ambas.
 */
const adminUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!adminUrl)("Bloqueo de inicio de sesión compartido entre instancias de la API", () => {
  let db: TestDatabase;
  let poolB: pg.Pool;
  let instanceA: ApiTestClient;
  let serverB: Server;
  let urlB: string;

  beforeAll(async () => {
    db = await createTestDatabase(adminUrl!);
    poolB = new pg.Pool({ connectionString: db.url, max: 5 });
    instanceA = await startApi({ services: createApiServices(createPersistence({ pool: db.pool })) });
    serverB = createApiServer({ services: createApiServices(createPersistence({ pool: poolB })), host: "127.0.0.1" });
    await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", resolve));
    urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await instanceA?.close();
    await new Promise<void>((resolve) => (serverB ? serverB.close(() => resolve()) : resolve()));
    await poolB?.end();
    await db?.drop();
  });

  const login = (baseUrl: string, password: string) =>
    fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: instanceA.user.email, password }),
    });

  it("los fallos repartidos entre instancias bloquean en todas, incluso con la contraseña correcta", async () => {
    expect((await login(urlB, TEST_PASSWORD)).status).toBe(200);

    for (let i = 0; i < 5; i++) {
      const response = await login(i % 2 === 0 ? instanceA.baseUrl : urlB, `mala-clave-${i}`);
      expect(response.status).toBe(401);
    }

    const blockedA = await login(instanceA.baseUrl, TEST_PASSWORD);
    const blockedB = await login(urlB, TEST_PASSWORD);
    expect(blockedA.status).toBe(429);
    expect(blockedB.status).toBe(429);
    expect(Number(blockedB.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
