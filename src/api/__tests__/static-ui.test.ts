import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createApiServices } from "../app-services.js";
import { createStaticUi, uiRelativePath, UI_CONTENT_SECURITY_POLICY } from "../http/static-ui.js";
import { ApiTestClient, startApi } from "./api-test-client.js";

describe("interfaz web estática", () => {
  let dir: string;
  let outside: string;
  let api: ApiTestClient;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "aysunat-ui-"));
    outside = await mkdtemp(join(tmpdir(), "aysunat-fuera-"));
    await mkdir(join(dir, "app"));
    await mkdir(join(dir, "__tests__"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>AYSunat</title>");
    await writeFile(join(dir, "app", "main.js"), "console.log('ok')");
    await writeFile(join(dir, "app", "styles.css"), "body{}");
    await writeFile(join(dir, "app", "notas.txt"), "no publicar");
    await writeFile(join(dir, "README.md"), "# interno");
    await writeFile(join(dir, "__tests__", "x.js"), "prueba");
    await writeFile(join(outside, "secreto.js"), "secreto");
    // En Windows crear enlaces simbólicos exige modo desarrollador o administrador (EPERM); sin él se omite ese caso.
    try {
      await symlink(join(outside, "secreto.js"), join(dir, "app", "enlace.js"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    const services = createApiServices(createPersistence({ allowMemory: true }));
    api = await startApi({ services, ui: createStaticUi({ rootDir: dir }) });
  });

  afterAll(async () => {
    await api?.close();
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("entrega index.html en / con política de seguridad estricta", async () => {
    const response = await fetch(`${api.baseUrl}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("content-security-policy")).toBe(UI_CONTENT_SECURITY_POLICY);
    expect(UI_CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(UI_CONTENT_SECURITY_POLICY).not.toContain("unsafe-inline");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain("AYSunat");
  });

  it("entrega JS y CSS sin sesión, con el tipo correcto", async () => {
    const js = await fetch(`${api.baseUrl}/ui/app/main.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(js.headers.get("x-content-type-options")).toBe("nosniff");
    const css = await fetch(`${api.baseUrl}/ui/app/styles.css`);
    expect(css.headers.get("content-type")).toContain("text/css");
    const head = await fetch(`${api.baseUrl}/ui/app/main.js`, { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("no publica extensiones desconocidas, documentación, pruebas ni archivos fuera de la carpeta", async () => {
    for (const path of ["/ui/app/notas.txt", "/ui/README.md", "/ui/__tests__/x.js", "/ui/app/enlace.js", "/ui/../package.json", "/ui/app/%2e%2e/%2e%2e/secreto.js", "/ui/app/no-existe.js", "/package.json"]) {
      const response = await fetch(`${api.baseUrl}${path}`);
      expect(response.status, path).toBe(401);
    }
  });

  it("la API sigue exigiendo sesión y no se confunde con la interfaz", async () => {
    expect((await fetch(`${api.baseUrl}/api/companies`)).status).toBe(401);
    expect((await fetch(`${api.baseUrl}/api/index.html`)).status).toBe(401);
    expect((await fetch(`${api.baseUrl}/`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${api.baseUrl}/health`)).status).toBe(200);
  });

  it("valida la ruta pedida antes de tocar el disco", () => {
    expect(uiRelativePath("/")).toBe("index.html");
    expect(uiRelativePath("/ui/app/main.js")).toBe("app/main.js");
    for (const path of ["/ui/", "/ui/.env", "/ui/app/.hidden.js", "/ui/app/main.ts", "/ui/a b.js", "/otra/main.js", "/ui/a/b/c/d/e/f/g.js"]) {
      expect(uiRelativePath(path), path).toBeNull();
    }
  });

  it("sirve la interfaz real del repositorio", async () => {
    const handler = createStaticUi({ rootDir: resolve(import.meta.dirname, "../../ui") });
    const real = await startApi({ services: createApiServices(createPersistence({ allowMemory: true })), ui: handler });
    try {
      const html = await (await fetch(`${real.baseUrl}/`)).text();
      expect(html).toContain('src="/ui/app/main.js"');
      expect(html).not.toMatch(/<script(?![^>]*src=)/);
      expect(html).not.toMatch(/\sstyle=/);
      for (const file of ["main.js", "navigation.js", "router.js", "companies.js", "company-selector.js", "api.js", "dom.js", "styles.css"]) {
        expect((await fetch(`${real.baseUrl}/ui/app/${file}`)).status, file).toBe(200);
      }
    } finally {
      await real.close();
    }
  });
});
