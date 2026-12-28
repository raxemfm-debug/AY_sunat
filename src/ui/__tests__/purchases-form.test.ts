import { beforeAll, describe, expect, it } from "vitest";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

let p: any;
beforeAll(async () => {
  p = await import(pathToFileURL(resolve(import.meta.dirname, "../app/purchases-form.js")).href);
});

const TODAY = "2026-12-28";
const filled = (over: Record<string, unknown> = {}) => ({
  ...p.emptyPurchaseForm(TODAY),
  series: "f001",
  correlative: "1234",
  issueDate: "2026-12-05",
  accountingPeriod: "2026-12",
  supplier: { docType: "6", docNumber: "20123456786", name: "PROVEEDOR CENTRAL S.A.C." },
  items: [{ description: "Mercadería", quantity: "10", unitValue: "100", taxDestination: "GRAVADO_EXCLUSIVO", classification: "1" }],
  ...over,
});

describe("Compras › formulario de registro", () => {
  it("un formulario completo no tiene errores y arma el cuerpo de la API", () => {
    const form = filled();
    expect(p.validatePurchaseForm(form, TODAY)).toEqual({});
    expect(p.purchaseBody(form)).toEqual({
      supplier: { docType: "6", docNumber: "20123456786", name: "PROVEEDOR CENTRAL S.A.C." },
      docType: "01", series: "F001", correlative: 1234, issueDate: "2026-12-05", accountingPeriod: "2026-12",
      currency: "PEN", paymentMethod: "CONTADO", isBancarizado: false,
      items: [{ description: "Mercadería", quantity: "10", unitValue: "100", taxDestination: "GRAVADO_EXCLUSIVO", classification: "1" }],
    });
  });

  it("el formulario vacío pide proveedor, número e ítems, y no está sucio", () => {
    const form = p.emptyPurchaseForm(TODAY);
    expect(p.isPurchaseFormDirty(form)).toBe(false);
    const errors = p.validatePurchaseForm(form, TODAY);
    expect(Object.keys(errors)).toEqual(expect.arrayContaining(["supplier.docNumber", "supplier.name", "series", "correlative", "items.0.description", "items.0.unitValue"]));
    expect(p.isPurchaseFormDirty({ ...form, series: "F001" })).toBe(true);
  });

  it("valida RUC, series y fechas como la API", () => {
    expect(p.validatePurchaseForm(filled({ supplier: { docType: "6", docNumber: "20123456780", name: "X" } }), TODAY)["supplier.docNumber"]).toMatch(/no existe/);
    expect(p.validatePurchaseForm(filled({ supplier: { docType: "1", docNumber: "45678912", name: "X" } }), TODAY)["supplier.docNumber"]).toMatch(/solo a RUC/);
    expect(p.validatePurchaseForm(filled({ docType: "03", series: "B001", supplier: { docType: "1", docNumber: "45678912", name: "X" } }), TODAY)).toEqual({});
    expect(p.seriesError("03", "F001")).toMatch(/empieza con B/);
    expect(p.seriesError("01", "E001")).toBe("");
    expect(p.seriesError("01", "0001")).toBe("");
    expect(p.seriesError("01", "F01")).toMatch(/4 letras/);
    expect(p.validatePurchaseForm(filled({ issueDate: "2026-12-29", accountingPeriod: "2026-12" }), TODAY).issueDate).toMatch(/posterior a hoy/);
    expect(p.validatePurchaseForm(filled({ accountingPeriod: "2026-11" }), TODAY).accountingPeriod).toMatch(/anterior al mes/);
    expect(p.validatePurchaseForm(filled({ dueDate: "2026-12-01" }), TODAY).dueDate).toMatch(/anterior a la emisión/);
    expect(p.validatePurchaseForm(filled({ currency: "USD", exchangeRate: "" }), TODAY).exchangeRate).toBeTruthy();
    expect(p.validatePurchaseForm(filled({ currency: "USD", exchangeRate: "3,745" }), TODAY)).toEqual({});
  });

  it("las notas exigen el comprobante que modifican y lo envían", () => {
    const note = filled({ docType: "07", series: "FC01" });
    expect(Object.keys(p.validatePurchaseForm(note, TODAY))).toEqual(["modifiedDocument.series", "modifiedDocument.correlative", "modifiedDocument.issueDate"]);
    const ok = { ...note, modifiedDocument: { docType: "01", series: "f001", correlative: "9", issueDate: "2026-12-01" } };
    expect(p.validatePurchaseForm(ok, TODAY)).toEqual({});
    expect(p.purchaseBody(ok).modifiedDocument).toEqual({ docType: "01", series: "F001", correlative: 9, issueDate: "2026-12-01" });
    expect(p.validatePurchaseForm({ ...ok, modifiedDocument: { ...ok.modifiedDocument, issueDate: "2026-12-06" } }, TODAY)["modifiedDocument.issueDate"]).toMatch(/posterior/);
    expect(p.purchaseBody(filled()).modifiedDocument).toBeUndefined();
  });

  it("envía la detracción solo si se marcó, con importes normalizados", () => {
    const detraction = { hasDetraction: true, detractionCode: "037", detractionPercentage: "12", detractionAmount: "141,6", depositDate: "2026-12-06", depositProofNumber: " 123 " };
    expect(p.purchaseBody(filled({ detraction })).detraction).toEqual({ hasDetraction: true, detractionCode: "037", detractionPercentage: "12", detractionAmount: "141.6", depositDate: "2026-12-06", depositProofNumber: "123" });
    expect(p.purchaseBody(filled()).detraction).toBeUndefined();
    expect(p.validatePurchaseForm(filled({ detraction: { ...detraction, depositDate: "2026-12-01" } }), TODAY)["detraction.depositDate"]).toMatch(/anterior/);
  });

  it("el período sigue a la fecha de emisión hasta que se elige a mano", () => {
    const form = p.emptyPurchaseForm(TODAY);
    expect(p.withIssueDate(form, "2026-11-30").accountingPeriod).toBe("2026-11");
    expect(p.withIssueDate({ ...form, periodTouched: true, accountingPeriod: "2026-12" }, "2026-11-30").accountingPeriod).toBe("2026-12");
  });

  it("umbral de bancarización y filtros del registro", () => {
    expect(p.needsBancarization("2000.00", "PEN")).toBe(true);
    expect(p.needsBancarization("1999.99", "PEN")).toBe(false);
    expect(p.needsBancarization("500", "USD")).toBe(true);
    const rows = [
      { supplierName: "ALFA SAC", supplierDocNumber: "20123456786", series: "F001", correlative: "25", sireStatus: "ACEPTADO", canUseFiscalCredit: true },
      { supplierName: "BETA EIRL", supplierDocNumber: "20100070970", series: "E001", correlative: "7", sireStatus: "PROPUESTA_PENDIENTE", canUseFiscalCredit: false },
    ];
    expect(p.filterRegisterRows(rows, { search: "beta" })).toHaveLength(1);
    expect(p.filterRegisterRows(rows, { search: "F001-00000025" })).toHaveLength(1);
    expect(p.filterRegisterRows(rows, { search: "20100" })).toHaveLength(1);
    expect(p.filterRegisterRows(rows, { sireStatus: "ACEPTADO" })).toHaveLength(1);
    expect(p.filterRegisterRows(rows, { onlyWithoutCredit: true })[0].supplierName).toBe("BETA EIRL");
    expect(p.purchaseNumber("f001", "25")).toBe("F001-00000025");
  });

  it("solo muestra los totales con importe", () => {
    expect(p.purchaseTotalRows({ baseGravadaExclusiva: "100.00", igvGravadoExclusivo: "18.00", adquisicionesNoGravadas: "0.00" }).map((r: any) => r.key))
      .toEqual(["baseGravadaExclusiva", "igvGravadoExclusivo"]);
  });
});
