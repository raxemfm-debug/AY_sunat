import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPANY_ROLES, PERMISSIONS, permissionsForRole, ROLE_LABELS } from "../../modules/auth/permissions.js";

// Los módulos de la interfaz son JavaScript sin compilar (se sirven tal cual al navegador).
async function load(file: string): Promise<any> {
  return import(pathToFileURL(resolve(import.meta.dirname, "../app", file)).href);
}

let nav: any;
let router: any;
let companies: any;

beforeAll(async () => {
  [nav, router, companies] = await Promise.all([load("navigation.js"), load("router.js"), load("companies.js")]);
});

const paths = (permissions: string[]) => nav.visibleNavigation(permissions).flatMap((section: any) => section.items.map((item: any) => item.path));

describe("navegación por permisos", () => {
  it("solo usa permisos que existen en la matriz de la API", () => {
    const known = new Set<string>(PERMISSIONS);
    for (const section of nav.NAV_SECTIONS) {
      for (const item of section.items) {
        const used = [item.permission, ...(item.anyPermission ?? [])].filter(Boolean);
        expect(used.length, item.id).toBeGreaterThan(0);
        for (const permission of used) expect(known.has(permission), `${item.id}: ${permission}`).toBe(true);
      }
    }
  });

  it("no repite identificadores ni rutas", () => {
    const items = nav.NAV_SECTIONS.flatMap((section: any) => section.items);
    expect(new Set(items.map((item: any) => item.id)).size).toBe(items.length);
    expect(new Set(items.map((item: any) => item.path)).size).toBe(items.length);
    for (const item of items) expect(router.parseHash(router.companyHref("abc", item.path))).toEqual({ name: "company", companyId: "abc", path: item.path });
  });

  it("titular y administrador ven todas las pantallas", () => {
    const total = nav.NAV_SECTIONS.flatMap((section: any) => section.items).length;
    expect(paths(permissionsForRole("OWNER"))).toHaveLength(total);
    expect(paths(permissionsForRole("ADMIN"))).toHaveLength(total);
  });

  it("el facturador ve ventas y no compras, contabilidad ni usuarios", () => {
    const visible = paths(permissionsForRole("BILLING"));
    expect(visible).toEqual(expect.arrayContaining(["inicio", "ventas/emitir", "ventas/comprobantes", "ventas/envios", "ventas/resumenes", "reportes/descargas", "configuracion/credenciales"]));
    for (const hidden of ["compras/registro", "compras/sire", "contabilidad/libros", "contabilidad/cierre-anual", "reportes/pdt621", "configuracion/usuarios"]) {
      expect(visible).not.toContain(hidden);
    }
    expect(nav.visibleNavigation(permissionsForRole("BILLING")).map((section: any) => section.id)).not.toContain("compras");
  });

  it("el contador ve compras y contabilidad, pero no puede emitir", () => {
    const visible = paths(permissionsForRole("ACCOUNTANT"));
    expect(visible).toEqual(expect.arrayContaining(["compras/registro", "contabilidad/libros", "contabilidad/cierre-mensual", "contabilidad/cierre-anual", "reportes/pdt621"]));
    expect(visible).not.toContain("ventas/emitir");
    expect(visible).not.toContain("configuracion/usuarios");
  });

  it("consulta ve solo pantallas de lectura", () => {
    const visible = paths(permissionsForRole("VIEWER"));
    for (const hidden of ["ventas/emitir", "contabilidad/cierre-mensual", "contabilidad/cierre-anual", "configuracion/credenciales", "configuracion/usuarios"]) {
      expect(visible).not.toContain(hidden);
    }
    expect(visible).toContain("ventas/comprobantes");
  });

  it("sin permisos no hay menú ni pantalla inicial", () => {
    expect(nav.visibleNavigation([])).toEqual([]);
    expect(nav.firstAllowedPath([])).toBeNull();
    for (const role of COMPANY_ROLES) expect(nav.firstAllowedPath(permissionsForRole(role))).toBe("inicio");
  });
});

describe("rutas de la interfaz", () => {
  it("interpreta login, selección y pantallas de empresa", () => {
    expect(router.parseHash("#/login")).toEqual({ name: "login" });
    expect(router.parseHash("#/empresas")).toEqual({ name: "companies" });
    expect(router.parseHash("")).toEqual({ name: "unknown" });
    expect(router.parseHash("#/e/7f3c-11aa")).toEqual({ name: "company", companyId: "7f3c-11aa", path: "" });
    expect(router.parseHash("#/e/7f3c-11aa/ventas/emitir")).toEqual({ name: "company", companyId: "7f3c-11aa", path: "ventas/emitir" });
  });

  it("rechaza identificadores y rutas con caracteres no permitidos", () => {
    for (const hash of ["#/e/%3Cscript%3E", "#/e/a%2Fb", "#/e/%E0%A4%A", "#/e/abc/Ventas", "#/e/abc/../x", "#/e/abc/a/b/c/d/e", "#/otra"]) {
      expect(router.parseHash(hash), hash).toEqual({ name: "unknown" });
    }
  });
});

describe("empresa activa", () => {
  const list = [
    { companyId: "c2", ruc: "20100000002", legalName: "Zeta Comercial S.A.C.", role: "VIEWER", roleLabel: ROLE_LABELS.VIEWER, permissions: [] },
    { companyId: "c1", ruc: "10456789012", legalName: "Ángel Pérez Ríos", role: "OWNER", roleLabel: ROLE_LABELS.OWNER, permissions: [] },
    { companyId: "c3", ruc: "20600000003", legalName: "Bodega Andina E.I.R.L.", role: "BILLING", roleLabel: ROLE_LABELS.BILLING, permissions: [] },
  ];

  it("prioriza la empresa del enlace, luego la última usada y luego la primera por razón social", () => {
    expect(companies.resolveActiveCompany(list, "c3", "c2").companyId).toBe("c3");
    expect(companies.resolveActiveCompany(list, null, "c2").companyId).toBe("c2");
    expect(companies.resolveActiveCompany(list, null, null).companyId).toBe("c1");
  });

  it("nunca elige una empresa a la que el usuario no pertenece", () => {
    expect(companies.resolveActiveCompany(list, "ajena", "otra-ajena").companyId).toBe("c1");
    expect(companies.resolveActiveCompany([], "c1", "c1")).toBeNull();
  });

  it("busca por razón social sin tildes ni mayúsculas, o por RUC", () => {
    expect(companies.filterCompanies(list, "angel").map((c: any) => c.companyId)).toEqual(["c1"]);
    expect(companies.filterCompanies(list, "ANDINA").map((c: any) => c.companyId)).toEqual(["c3"]);
    expect(companies.filterCompanies(list, "20100").map((c: any) => c.companyId)).toEqual(["c2"]);
    expect(companies.filterCompanies(list, "  ").map((c: any) => c.companyId)).toEqual(["c1", "c3", "c2"]);
  });

  it("recuerda la empresa activa por usuario y tolera un almacenamiento bloqueado", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    companies.storeActiveCompany(storage, "u1", "c3");
    expect(companies.readStoredCompany(storage, "u1")).toBe("c3");
    expect(companies.readStoredCompany(storage, "u2")).toBeNull();
    const blocked = { getItem: () => { throw new Error("bloqueado"); }, setItem: () => { throw new Error("bloqueado"); } };
    expect(() => companies.storeActiveCompany(blocked, "u1", "c1")).not.toThrow();
    expect(companies.readStoredCompany(blocked, "u1")).toBeNull();
  });
});
