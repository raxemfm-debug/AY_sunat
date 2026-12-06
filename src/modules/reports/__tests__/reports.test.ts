import { describe, expect, it } from "vitest";
import { createPersistence } from "../../../database/persistence.js";
import type { CompanyEntity, CpeDocumentEntity } from "../../../database/repositories/types.js";
import { PersistentAccountingService } from "../../accounting/persistent-accounting-service.js";
import { PersistentPurchaseService } from "../../purchases/persistent-purchase-service.js";
import { csvCell, toCsv } from "../csv.js";
import { ReportError, ReportsService } from "../reports.service.js";
import { buildSalesRegister, periodRange } from "../sales-register.js";

const doc = (over: Partial<CpeDocumentEntity>): CpeDocumentEntity => ({
  id: over.id ?? crypto.randomUUID(),
  companyId: "c1",
  cpeType: "01",
  series: "F001",
  correlative: 1,
  fullNumber: "F001-00000001",
  issueDate: "2026-12-03",
  currency: "PEN",
  clientDocType: "6",
  clientDocNumber: "20123456789",
  clientName: "CLIENTE SAC",
  operacionesGravadas: "100.00",
  operacionesExoneradas: "0.00",
  operacionesInafectas: "0.00",
  operacionesGratuitas: "0.00",
  montoIgv: "18.00",
  totalPagar: "118.00",
  status: "ACEPTADO",
  rawPayload: {},
  ...over,
}) as CpeDocumentEntity;

describe("CSV", () => {
  it("neutraliza fórmulas en textos pero no toca importes", () => {
    expect(csvCell("=1+1")).toBe("'=1+1");
    expect(csvCell("+51 999")).toBe("'+51 999");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-590.00", true)).toBe("-590.00");
    expect(csvCell('Dice "hola", y sigue')).toBe('"Dice ""hola"", y sigue"');
    expect(csvCell(undefined)).toBe("");
  });

  it("escribe BOM, encabezado y CRLF", () => {
    const text = toCsv([{ a: "x" }], [{ header: "A", value: (r) => r.a }]);
    expect(text).toBe("\uFEFFA\r\nx\r\n");
  });
});

describe("Registro de ventas", () => {
  it("resta notas, anula bajas en cero, excluye rechazados y convierte dólares", () => {
    const register = buildSalesRegister("2026-12", [
      doc({}),
      doc({ cpeType: "07", series: "FC01", fullNumber: "FC01-00000001", operacionesGravadas: "50.00", montoIgv: "9.00", totalPagar: "59.00" }),
      doc({ correlative: 2, fullNumber: "F001-00000002", status: "DE_BAJA" }),
      doc({ correlative: 3, fullNumber: "F001-00000003", status: "RECHAZADO" }),
      doc({ correlative: 4, fullNumber: "F001-00000004", status: "BORRADOR" }),
      doc({ correlative: 5, fullNumber: "F001-00000005", currency: "USD", exchangeRate: "3.800" }),
      doc({ correlative: 6, fullNumber: "F001-00000006", issueDate: "2026-11-30" }),
    ]);
    expect(register.rows.map((r) => r.fullNumber)).toEqual(["F001-00000001", "F001-00000002", "F001-00000005", "FC01-00000001"]);
    expect(register.voided).toBe(1);
    // 100 − 50 + 380
    expect(register.totals.taxableBase).toBe("430.00");
    expect(register.rows.find((r) => r.status === "DE_BAJA")!.total).toBe("0.00");
  });

  it("avisa cuando una venta en dólares no tiene tipo de cambio", () => {
    const register = buildSalesRegister("2026-12", [doc({ currency: "USD" })]);
    expect(register.warnings.join(" ")).toMatch(/tipo de cambio/);
  });

  it("calcula el rango del mes", () => {
    expect(periodRange("2026-02")).toEqual({ startDate: "2026-02-01", endDate: "2026-02-28" });
    expect(periodRange("2028-02").endDate).toBe("2028-02-29");
  });
});

describe("ReportsService", () => {
  const company = { id: "c1", ruc: "10445533811", legalName: "X", taxRegime: "NRUS" } as CompanyEntity;
  const make = (limits = { archiveMaxDocuments: 1, archiveMaxPdfDocuments: 1 }) => {
    const p = createPersistence({ allowMemory: true });
    return {
      p,
      reports: new ReportsService({
        cpe: p.cpe, artifacts: p.cpeArtifacts, batches: p.sunatBatches, jobs: p.sunatJobs,
        purchases: new PersistentPurchaseService(p.purchases), accounting: new PersistentAccountingService(p.ledger),
      }, limits),
    };
  };

  it("el Nuevo RUS no tiene preliquidación 621", async () => {
    await expect(make().reports.pdt621(company, "2026-12")).rejects.toMatchObject({ code: "PDT621_NOT_APPLICABLE" });
  });

  it("un comprobante de otra empresa responde como inexistente", async () => {
    const error = await make().reports.cpeFile(company, crypto.randomUUID(), "xml").catch((e) => e);
    expect(error).toBeInstanceOf(ReportError);
    expect(error.code).toBe("CPE_NOT_FOUND");
  });

  it("un período vacío entrega un ZIP solo con el índice", async () => {
    const { reports } = make();
    const file = await reports.periodArchive(company, "2026-12", new Set(["xml"]));
    expect(file.fileName).toBe("10445533811-comprobantes-2026-12.zip");
    expect(file.body.subarray(0, 2).toString()).toBe("PK");
  });
});
