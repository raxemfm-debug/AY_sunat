import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { generateRvieExport, serializeRvieLine, RVIE_FIELD_COUNT } from "../sire/rvie-generator.js";
import { generateRceExport, serializeRceLine } from "../sire/rce-generator.js";
import { resolveSireTxtOptions, sireExchangeRate } from "../sire/txt-format.js";
import type { SireRceLineData, SireRvieLineData } from "../sire/types.js";

/**
 * Estructuras de reemplazo de propuesta según las plantillas oficiales de SUNAT
 * (Estructura del Reemplazo RVIE: Anexo 3; RCE: Anexo 11).
 */
const rvie = (over: Partial<SireRvieLineData> = {}): SireRvieLineData => ({
  companyRuc: "10445533811",
  companyName: "JOSE BARRIENTOS",
  period: "202603",
  issueDate: "2026-03-10",
  cpeType: "01",
  series: "F001",
  correlative: "15",
  clientDocType: "6",
  clientDocNumber: "20123456786",
  clientName: "CLIENTE S.A.C.",
  taxableBase: "1000.00",
  igvAmount: "180.00",
  totalAmount: "1180.00",
  currency: "PEN",
  ...over,
});

const rce = (over: Partial<SireRceLineData> = {}): SireRceLineData => ({
  companyRuc: "10445533811",
  companyName: "JOSE BARRIENTOS",
  period: "202603",
  car: "2012345678601F0010000000890",
  issueDate: "2026-03-12",
  cpeType: "01",
  series: "F001",
  correlative: "890",
  supplierDocType: "6",
  supplierDocNumber: "20123456786",
  supplierName: "PROVEEDOR S.A.C.",
  baseGravadaExclusiva: "500.00",
  igvGravadoExclusivo: "90.00",
  totalAmount: "590.00",
  currency: "PEN",
  ...over,
});

describe("Formato TXT de SIRE (reemplazo de propuesta)", () => {
  it("por defecto: sin palote final y RCE con 41 campos", () => {
    expect(resolveSireTxtOptions()).toEqual({ trailingSeparator: false, rceFieldCount: 41 });
  });

  it("tipo de cambio con 3 decimales", () => {
    expect(sireExchangeRate("3.7456")).toBe("3.746");
    expect(sireExchangeRate("3.75")).toBe("3.750");
  });

  describe("RVIE", () => {
    it("33 campos, CAR vacío y fecha DD/MM/AAAA", () => {
      const f = serializeRvieLine(rvie()).split("|");
      expect(f).toHaveLength(RVIE_FIELD_COUNT);
      expect(f[3]).toBe("");
      expect(f[4]).toBe("10/03/2026");
      expect(f[14]).toBe("1000.00");
      expect(f[16]).toBe("180.00");
    });

    it("palote final configurable", () => {
      const line = serializeRvieLine(rvie(), { trailingSeparator: true });
      expect(line.endsWith("|")).toBe(true);
      expect(line.split("|")).toHaveLength(RVIE_FIELD_COUNT + 1);
    });

    it("NC del mismo período: negativa en los campos 15 y 17", () => {
      const f = serializeRvieLine(rvie({
        cpeType: "07", series: "FC01", modifiedIssueDate: "2026-03-01", modifiedCpeType: "01", modifiedSeries: "F001", modifiedCorrelative: "10",
      })).split("|");
      expect(f[14]).toBe("-1000.00");
      expect(f[15]).toBe("0.00");
      expect(f[16]).toBe("-180.00");
      expect(f[17]).toBe("0.00");
      expect(f.slice(28, 32)).toEqual(["01/03/2026", "01", "F001", "10"]);
    });

    it("NC de un período anterior: negativa en los campos 16 y 18 (descuentos)", () => {
      const f = serializeRvieLine(rvie({
        cpeType: "07", series: "FC01", modifiedIssueDate: "2026-01-20", modifiedCpeType: "01", modifiedSeries: "F001", modifiedCorrelative: "3",
      })).split("|");
      expect(f[14]).toBe("0.00");
      expect(f[15]).toBe("-1000.00");
      expect(f[16]).toBe("0.00");
      expect(f[17]).toBe("-180.00");
    });

    it("comprobante anulado: importes en 0.00", () => {
      const f = serializeRvieLine(rvie({ statusCode: "2" })).split("|");
      expect(f[14]).toBe("0.00");
      expect(f[25]).toBe("0.00");
    });

    it("moneda extranjera: tipo de cambio en el campo 28 con 3 decimales", () => {
      const f = serializeRvieLine(rvie({ currency: "USD", exchangeRate: "3.7" })).split("|");
      expect(f[26]).toBe("USD");
      expect(f[27]).toBe("3.700");
    });

    it("sin comprobantes: indicadores de operaciones y contenido en 0 en el nombre", async () => {
      const result = await generateRvieExport("10445533811", "2026-03", []);
      expect(result.fileName).toBe("LE1044553381120260300140400020012.txt");
      expect(result.txtContent).toBe("");
    });

    it("advierte NC sin fecha del comprobante modificado", async () => {
      const result = await generateRvieExport("10445533811", "2026-03", [rvie({ cpeType: "07", series: "FC01" })], { zip: false });
      expect((result.warnings ?? []).join(" ")).toMatch(/comprobante modificado/);
    });
  });

  describe("RCE", () => {
    it("37 campos de datos con CAR y CAR original vacíos", () => {
      const f = serializeRceLine(rce(), { rceFieldCount: 37 }).split("|");
      expect(f).toHaveLength(37);
      expect(f[3]).toBe("");
      expect(f[9]).toBe("00000890");
      expect(f[14]).toBe("500.00");
      expect(f[15]).toBe("90.00");
      expect(f[24]).toBe("590.00");
      expect(f[36]).toBe("");
    });

    it("41 campos: del 38 al 41 vacíos", () => {
      const f = serializeRceLine(rce(), { rceFieldCount: 41 }).split("|");
      expect(f).toHaveLength(41);
      expect(f.slice(36)).toEqual(["", "", "", "", ""]);
    });

    it("palote final con 37 y con 41 campos", () => {
      expect(serializeRceLine(rce(), { rceFieldCount: 37, trailingSeparator: true }).split("|")).toHaveLength(38);
      expect(serializeRceLine(rce(), { rceFieldCount: 41, trailingSeparator: true }).split("|")).toHaveLength(42);
    });

    it("NC en negativo con el documento modificado en los campos 28 a 32", () => {
      const f = serializeRceLine(rce({
        cpeType: "07", series: "FC01", modifiedIssueDate: "2026-02-15", modifiedCpeType: "01", modifiedSeries: "F001", modifiedCorrelative: "800",
      })).split("|");
      expect(f[14]).toBe("-500.00");
      expect(f[24]).toBe("-590.00");
      expect(f.slice(27, 32)).toEqual(["15/02/2026", "01", "F001", "", "800"]);
    });

    it("el ZIP lleva el TXT con el formato elegido", async () => {
      const result = await generateRceExport("10445533811", "2026-03", [rce()], { rceFieldCount: 37, trailingSeparator: true });
      const zip = await JSZip.loadAsync(result.zipBuffer!);
      const text = await zip.file(result.fileName)!.async("string");
      expect(text.trim().split("|")).toHaveLength(38);
      expect(result.txtOptions).toEqual({ trailingSeparator: true, rceFieldCount: 37 });
    });
  });
});
