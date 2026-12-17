import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let form: any;
beforeAll(async () => {
  form = await import(pathToFileURL(resolve(import.meta.dirname, "../app/series-form.js")).href);
});

const existing = [
  { id: "1", cpeType: "01", series: "F001", currentCorrelative: 123, isActive: true },
  { id: "2", cpeType: "07", series: "FC01", currentCorrelative: 0, isActive: true },
];

describe("formulario de series", () => {
  it("ofrece solo factura, boleta y nota de crédito", () => {
    expect(form.SERIES_TYPES.map((type: any) => type.code)).toEqual(["01", "03", "07"]);
  });

  it("muestra el último número emitido y el siguiente con 8 dígitos", () => {
    expect(form.lastNumber(existing[0])).toBe("F001-00000123");
    expect(form.nextNumber(existing[0])).toBe("F001-00000124");
    expect(form.lastNumber(existing[1])).toBe("Ninguno");
    expect(form.nextNumber(existing[1])).toBe("FC01-00000001");
  });

  it("ordena por tipo y serie", () => {
    const sorted = form.sortSeries([
      { cpeType: "07", series: "BC01" }, { cpeType: "01", series: "F002" }, { cpeType: "03", series: "B001" }, { cpeType: "01", series: "F001" },
    ]);
    expect(sorted.map((row: any) => row.series)).toEqual(["F001", "F002", "B001", "BC01"]);
  });

  it("acepta series válidas y arma el cuerpo en mayúsculas sin campos vacíos", () => {
    const values = { cpeType: "03", series: " b002 ", description: "  Caja 2 ", initialCorrelative: "" };
    expect(form.validateSeriesForm(values, existing)).toEqual({});
    expect(form.seriesBody(values)).toEqual({ cpeType: "03", series: "B002", description: "Caja 2" });
    expect(form.seriesBody({ cpeType: "01", series: "F003", description: "", initialCorrelative: "0450" })).toEqual({ cpeType: "01", series: "F003", initialCorrelative: 450 });
    expect(form.validateSeriesForm({ cpeType: "07", series: "BC01", description: "", initialCorrelative: "" }, existing)).toEqual({});
  });

  it("exige la letra inicial de SUNAT según el tipo", () => {
    const check = (cpeType: string, series: string) => form.validateSeriesForm({ cpeType, series, description: "", initialCorrelative: "" }, existing).series;
    expect(check("01", "B001")).toMatch(/empieza con F/);
    expect(check("03", "F001")).toMatch(/empieza con B/);
    expect(check("07", "X001")).toMatch(/F \(de facturas\) o B/);
    expect(check("01", "F01")).toMatch(/4 letras o números/);
    expect(check("01", "F-01")).toMatch(/4 letras o números/);
    expect(check("01", "")).toMatch(/Escribe la serie/);
  });

  it("detecta una serie repetida del mismo tipo, pero no de otro tipo", () => {
    const check = (cpeType: string, series: string) => form.validateSeriesForm({ cpeType, series, description: "", initialCorrelative: "" }, existing).series;
    expect(check("01", "f001")).toMatch(/ya existe para factura/);
    expect(check("07", "F001")).toBeUndefined();
  });

  it("valida el último número emitido y la descripción", () => {
    const base = { cpeType: "01", series: "F005" };
    const errorsFor = (extra: object) => form.validateSeriesForm({ ...base, description: "", initialCorrelative: "", ...extra }, existing);
    expect(errorsFor({ initialCorrelative: "12.5" }).initialCorrelative).toBeDefined();
    expect(errorsFor({ initialCorrelative: "-3" }).initialCorrelative).toBeDefined();
    expect(errorsFor({ initialCorrelative: "100000000" }).initialCorrelative).toBeDefined();
    expect(errorsFor({ initialCorrelative: "99999999" })).toEqual({});
    expect(errorsFor({ description: "x".repeat(201) }).description).toMatch(/200/);
    expect(errorsFor({ description: "a\nb" }).description).toMatch(/una sola línea/);
  });

  it("solo marca cambios sin guardar cuando hay algo escrito", () => {
    expect(form.isSeriesFormDirty(form.emptySeriesForm())).toBe(false);
    expect(form.isSeriesFormDirty({ ...form.emptySeriesForm(), series: " " })).toBe(false);
    expect(form.isSeriesFormDirty({ ...form.emptySeriesForm(), series: "F" })).toBe(true);
    expect(form.isSeriesFormDirty({ ...form.emptySeriesForm(), cpeType: "03" })).toBe(true);
  });

  it("explica la serie de la nota de crédito", () => {
    expect(form.seriesHint("07")).toMatch(/FC01.*BC01/);
    expect(form.seriesHint("03")).toMatch(/B001/);
  });
});
