import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let f: any;
beforeAll(async () => {
  f = await import(pathToFileURL(resolve(import.meta.dirname, "../app/emission-form.js")).href);
});

const RUC = "20100070970";
function invoice(overrides: Record<string, unknown> = {}) {
  const form = f.emptyEmissionForm("2026-12-19", "01");
  form.series = "F001";
  form.client = { ...form.client, docType: "6", docNumber: RUC, name: "SUPERMERCADOS PERUANOS S.A." };
  form.items = [{ ...f.emptyItem(), description: "Servicio de soporte", unitPrice: "118" }];
  return Object.assign(form, overrides);
}

describe("formulario de emisión", () => {
  it("una factura completa no tiene errores y arma el cuerpo de la API", () => {
    const form = invoice();
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"] })).toEqual({});
    expect(f.emissionBody(form)).toEqual({
      cpeType: "01", series: "F001", issueDate: "2026-12-19", currency: "PEN", paymentMethod: "CONTADO",
      client: { docType: "6", docNumber: RUC, name: "SUPERMERCADOS PERUANOS S.A." },
      items: [{ description: "Servicio de soporte", unitCode: "NIU", quantity: "1", unitPrice: "118", priceIncludesIgv: true, affectationType: "10" }],
    });
  });

  it("valida el RUC con su dígito verificador y exige RUC en factura", () => {
    expect(f.validRuc(RUC)).toBe(true);
    expect(f.validRuc("20100070971")).toBe(false);
    expect(f.validateEmissionForm(invoice({ client: { docType: "6", docNumber: "20100070971", name: "ABC SAC", address: "", email: "", countryCode: "" } }), { knownSeries: ["F001"] })["client.docNumber"]).toMatch(/no existe/);
    expect(f.validateEmissionForm(invoice({ client: { docType: "1", docNumber: "12345678", name: "Ana", address: "", email: "", countryCode: "" } }), { knownSeries: ["F001"] })["client.docType"]).toMatch(/RUC/);
  });

  it("boleta a clientes varios: sin número ni nombre", () => {
    const form = f.emptyEmissionForm("2026-12-19", "03");
    form.series = "B001";
    form.client.docType = "0";
    form.items = [{ ...f.emptyItem(), description: "Menú", unitPrice: "15" }];
    expect(f.validateEmissionForm(form, { knownSeries: ["B001"] })).toEqual({});
    expect(f.emissionBody(form).client).toEqual({ docType: "0" });
  });

  it("marca serie, cantidad, precio y tipo de cambio inválidos", () => {
    const form = invoice({ currency: "USD", exchangeRate: "3,7505" });
    form.items[0].quantity = "0";
    form.items[0].unitPrice = "1.250,00";
    const errors = f.validateEmissionForm({ ...form, series: "F099" }, { knownSeries: ["F001"] });
    expect(Object.keys(errors).sort()).toEqual(["exchangeRate", "items.0.quantity", "items.0.unitPrice", "series"]);
    expect(f.canPreview(errors)).toBe(false);
  });

  it("acepta coma decimal", () => {
    const form = invoice({ currency: "USD", exchangeRate: "3,750" });
    form.items[0].unitPrice = "99,90";
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"] })).toEqual({});
    const body = f.emissionBody(form);
    expect(body.exchangeRate).toBe("3.750");
    expect(body.items[0].unitPrice).toBe("99.90");
  });

  it("gratuitas: el valor es referencial y va sin IGV incluido", () => {
    const form = invoice();
    form.items.push({ ...f.emptyItem(), description: "Muestra", unitPrice: "", affectationType: "15" });
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"] })["items.1.unitPrice"]).toMatch(/valor referencial/);
    form.items[1].unitPrice = "10";
    expect(f.emissionBody(form).items[1].priceIncludesIgv).toBe(false);
  });

  it("exportación: no mezcla líneas, pide cliente no domiciliado y país del servicio", () => {
    const form = invoice();
    form.items[0].affectationType = "40";
    form.items.push({ ...f.emptyItem(), description: "Otro", unitPrice: "5" });
    form.operationType = "0201";
    let errors = f.validateEmissionForm(form, { knownSeries: ["F001"] });
    expect(errors.items).toMatch(/todas las líneas/);
    expect(errors["client.docType"]).toMatch(/no domiciliado/);
    expect(errors.serviceUseCountry).toBeDefined();
    form.items.pop();
    form.client = { docType: "0", docNumber: "TAX-123", name: "ACME INC", address: "", email: "", countryCode: "us" };
    form.serviceUseCountry = "US";
    errors = f.validateEmissionForm(form, { knownSeries: ["F001"] });
    expect(errors).toEqual({});
    const body = f.emissionBody(form);
    expect(body).toMatchObject({ operationType: "0201", serviceUseCountry: "US", client: { docType: "0", docNumber: "TAX-123", countryCode: "US" } });
    expect(f.emissionBody({ ...form, operationType: "0200" }).serviceUseCountry).toBeUndefined();
  });

  it("crédito: exige cuotas que venzan después y sumen el total", () => {
    const form = invoice({ paymentMethod: "CREDITO", issueDate: "2026-01-31" });
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"] }).installments).toMatch(/al menos una cuota/);
    form.installments = f.splitInstallments("1000.00", 3, "2026-01-31");
    expect(form.installments).toEqual([
      { amount: "333.33", dueDate: "2026-02-28" },
      { amount: "333.33", dueDate: "2026-03-31" },
      { amount: "333.34", dueDate: "2026-04-30" },
    ]);
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"], totalPagar: "1000.00" })).toEqual({});
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"], totalPagar: "1180.00" }).installments).toMatch(/faltan 180.00/);
    form.installments[0].dueDate = "2026-01-31";
    expect(f.validateEmissionForm(form, { knownSeries: ["F001"] })["installments.0.dueDate"]).toMatch(/después/);
    expect(f.emissionBody(form).installments).toHaveLength(3);
    expect(f.emissionBody({ ...form, cpeType: "03" }).paymentMethod).toBe("CONTADO");
  });

  it("detecta si hay algo escrito que se perdería", () => {
    expect(f.isEmissionFormDirty(f.emptyEmissionForm())).toBe(false);
    expect(f.isEmissionFormDirty(invoice())).toBe(true);
  });

  it("presenta errores del motor y totales", () => {
    expect(f.splitServerMessage("Errores de validación del comprobante:\n- uno\n- dos")).toEqual({ title: "Errores de validación del comprobante", items: ["uno", "dos"] });
    expect(f.totalRows({ operacionesGravadas: "100.00", operacionesExoneradas: "0.00", montoIgv: "18.00" }).map((r: any) => r.key)).toEqual(["operacionesGravadas", "montoIgv"]);
    expect(f.formatMoney("1234.5", "USD")).toBe("US$ 1,234.50");
    expect(f.fieldLabel("items.1.unitPrice")).toBe("Ítem 2: Precio");
    expect(f.todayLima(new Date("2026-12-20T03:30:00Z"))).toBe("2026-12-19");
  });
});
