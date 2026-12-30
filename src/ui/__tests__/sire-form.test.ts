import { describe, expect, it } from "vitest";
// @ts-expect-error módulo JS del navegador sin tipos
import { availableBooks, downloadPath, downloadState, fieldRows, filterLines, optionsNote, pickBook, previewPath, txtQuery } from "../app/sire-form.js";

const DEFAULTS = { trailingSeparator: false, rceFieldCount: 41 };
const preview = (over: Record<string, unknown> = {}) => ({
  book: "rce", warnings: [], blocked: undefined, txtOptions: { ...DEFAULTS }, serverDefaults: { ...DEFAULTS }, ...over,
});

describe("Compras › SIRE: reglas de la pantalla", () => {
  it("cada rol ve solo los libros de su permiso", () => {
    expect(availableBooks(["cpe:read", "purchases:read"]).map((b: any) => b.code)).toEqual(["rvie", "rce"]);
    expect(availableBooks(["purchases:read"]).map((b: any) => b.code)).toEqual(["rce"]);
    expect(pickBook("rce", ["cpe:read", "purchases:read"]).code).toBe("rce");
    expect(pickBook(undefined, ["cpe:read", "purchases:read"]).code).toBe("rvie");
    expect(pickBook("rvie", ["purchases:read"]).code).toBe("rce");
    expect(pickBook("rce", [])).toBeNull();
  });

  it("solo envía los ajustes que difieren del servidor, y rceFields solo en el RCE", () => {
    expect(txtQuery("rce", { trailingSeparator: false, rceFieldCount: 41 }, DEFAULTS).toString()).toBe("");
    expect(txtQuery("rce", { trailingSeparator: true, rceFieldCount: 37 }, DEFAULTS).toString()).toBe("trailingSeparator=true&rceFields=37");
    expect(txtQuery("rvie", { trailingSeparator: false, rceFieldCount: 37 }, DEFAULTS).toString()).toBe("");
    // Sin conocer aún lo del servidor, envía lo elegido.
    expect(txtQuery("rce", { rceFieldCount: 41 }, null).toString()).toBe("rceFields=41");
  });

  it("arma la vista previa y la descarga con el mismo formato", () => {
    const opts = { trailingSeparator: true, rceFieldCount: 37 };
    expect(previewPath("/api/companies/x", "rce", "2026-12", opts, DEFAULTS)).toBe("/api/companies/x/reports/sire?book=rce&period=2026-12&trailingSeparator=true&rceFields=37");
    expect(downloadPath("/api/companies/x", "rce", "2026-12", opts, DEFAULTS)).toBe("/api/companies/x/reports/purchases?period=2026-12&format=rce&trailingSeparator=true&rceFields=37");
    expect(downloadPath("/api/companies/x", "rvie", "2026-12", {}, DEFAULTS)).toBe("/api/companies/x/reports/sales?period=2026-12&format=rvie");
  });

  it("descarga: bloqueada con repetidos y con advertencias pide confirmar", () => {
    expect(downloadState(null).canDownload).toBe(false);
    expect(downloadState(preview({ blocked: "Comprobante duplicado" }), true)).toMatchObject({ canDownload: false, reason: "Comprobante duplicado" });
    expect(downloadState(preview({ warnings: ["sin tipo de cambio"] }))).toMatchObject({ canDownload: false, needsAck: true });
    expect(downloadState(preview({ warnings: ["sin tipo de cambio"] }), true)).toMatchObject({ canDownload: true, needsAck: true });
    expect(downloadState(preview())).toMatchObject({ canDownload: true, needsAck: false });
  });

  it("numera los campos y marca los vacíos", () => {
    const rows = fieldRows(["RUC", "Razón social"], ["10445533811", "", "X"]);
    expect(rows).toEqual([
      { number: 1, label: "RUC", value: "10445533811", empty: false },
      { number: 2, label: "Razón social", value: "", empty: true },
      { number: 3, label: "Campo 3", value: "X", empty: false },
    ]);
  });

  it("busca por número, documento o nombre", () => {
    const lines = [
      { ref: "F001-00000001", counterpartDocNumber: "20123456786", counterpartName: "PROVEEDOR CENTRAL" },
      { ref: "E001-00000077", counterpartDocNumber: "20100070970", counterpartName: "SUPERMERCADOS" },
    ];
    expect(filterLines(lines, "e001")).toHaveLength(1);
    expect(filterLines(lines, "2010007")).toHaveLength(1);
    expect(filterLines(lines, "central")).toHaveLength(1);
    expect(filterLines(lines, " ")).toHaveLength(2);
  });

  it("explica el formato y avisa si difiere del servidor", () => {
    expect(optionsNote(preview())).toEqual({ text: "sin «|» al final de la línea, 41 campos por línea", custom: false });
    expect(optionsNote(preview({ txtOptions: { trailingSeparator: true, rceFieldCount: 41 } })).custom).toBe(true);
    expect(optionsNote(preview({ book: "rvie", txtOptions: { trailingSeparator: false, rceFieldCount: 37 } }))).toEqual({ text: "sin «|» al final de la línea", custom: false });
  });
});
