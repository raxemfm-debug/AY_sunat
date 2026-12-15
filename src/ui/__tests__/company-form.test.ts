import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { validateRuc } from "../../core/tax-engine/validators.js";

async function load(file: string): Promise<any> {
  return import(pathToFileURL(resolve(import.meta.dirname, "../app", file)).href);
}

let form: any;
let router: any;
beforeAll(async () => {
  [form, router] = await Promise.all([load("company-form.js"), load("router.js")]);
});

const company = {
  id: "c1",
  ruc: "20123456786",
  legalName: "AYSUNAT S.A.C.",
  tradeName: "AYSUNAT",
  taxRegime: "RMT",
  addressLine: "Av. Arequipa 123",
  ubigeo: "150101",
  department: "LIMA",
  province: "LIMA",
  district: "LIMA",
  establishmentCode: "0000",
  isActive: true,
  isHabido: true,
};

describe("formulario de empresa", () => {
  it("valida el RUC con el mismo dígito verificador que el motor tributario", () => {
    for (const ruc of ["20123456786", "10445533811", "20000000001", "20123456789", "30123456786", "2012345678", "abc", ""]) {
      expect(form.rucError(ruc) === null, ruc).toBe(validateRuc(ruc).length === 0 && ruc !== "");
    }
  });

  it("acepta una empresa completa y marca cada campo obligatorio vacío o mal formado", () => {
    const values = form.formFromCompany(company);
    expect(form.validateCompanyForm(values, "update")).toEqual({});
    expect(form.validateCompanyForm(values, "create")).toEqual({});

    const errors = form.validateCompanyForm({
      ...values, ruc: "20123456789", legalName: "  ", taxRegime: "RUS", addressLine: "", ubigeo: "1501", department: "",
      province: " ", district: "", establishmentCode: "1",
    }, "create");
    expect(Object.keys(errors).sort()).toEqual(
      ["addressLine", "department", "district", "establishmentCode", "legalName", "province", "ruc", "taxRegime", "ubigeo"].sort(),
    );
    // Al editar, el RUC no se valida porque no se puede cambiar.
    expect(form.validateCompanyForm({ ...values, ruc: "x" }, "update")).toEqual({});
    expect(form.validateCompanyForm({ ...values, legalName: "A".repeat(301) }, "update").legalName).toMatch(/300/);
  });

  it("envía solo lo que cambió, sin espacios, y borra el nombre comercial con null", () => {
    const original = form.formFromCompany(company);
    expect(form.changedFields(original, { ...original })).toEqual({});
    expect(form.changedFields(original, { ...original, legalName: " NUEVA S.A.C. ", district: "LIMA " })).toEqual({ legalName: "NUEVA S.A.C." });
    expect(form.changedFields(original, { ...original, tradeName: "  " })).toEqual({ tradeName: null });
    expect(form.changedFields(original, { ...original, isHabido: false, establishmentCode: "0002", taxRegime: "RG" }))
      .toEqual({ isHabido: false, establishmentCode: "0002", taxRegime: "RG" });
    // Nunca envía el RUC ni campos desconocidos.
    expect(form.changedFields(original, { ...original, ruc: "10445533811", extra: "x" })).toEqual({});
  });

  it("arma el cuerpo de registro sin estados ni campos vacíos", () => {
    const body = form.createBody({ ...form.formFromCompany(company), ruc: " 20123456786 ", tradeName: "" });
    expect(body).toEqual({
      ruc: "20123456786", legalName: "AYSUNAT S.A.C.", taxRegime: "RMT", addressLine: "Av. Arequipa 123",
      ubigeo: "150101", department: "LIMA", province: "LIMA", district: "LIMA", establishmentCode: "0000",
    });
  });

  it("usa un establecimiento 0000 por defecto en una empresa nueva", () => {
    expect(form.formFromCompany({}).establishmentCode).toBe("0000");
    expect(form.formFromCompany({}).isActive).toBe(true);
  });

  it("reconoce la ruta para registrar empresa", () => {
    expect(router.parseHash("#/empresas/nueva")).toEqual({ name: "new-company" });
    expect(router.parseHash("#/empresas/otra")).toEqual({ name: "unknown" });
    expect(router.NEW_COMPANY_HREF).toBe("#/empresas/nueva");
  });
});
