import { describe, expect, it } from "vitest";
// @ts-expect-error módulo JS del navegador sin tipos
import { balanceLabel, defaultEntryDate, emptyEntry, entryBody, entryStatus, entryTotals, filterAccounts, filterEntries, fromCents, isEntryDirty, journalSummary, parseRoute, toCents, validateEntry } from "../app/accounting-form.js";

const CATALOG = [
  { code: "10", name: "EFECTIVO Y EQUIVALENTES DE EFECTIVO", isMoveable: false },
  { code: "1041", name: "Cuentas corrientes operativas", isMoveable: true },
  { code: "40111", name: "IGV - Cuenta propia", isMoveable: true },
  { code: "4212", name: "Facturas emitidas", isMoveable: true },
  { code: "6011", name: "Mercaderías", isMoveable: true },
];
const line = (over: Record<string, string> = {}) => ({ accountCode: "", accountName: "", glosa: "", referenceDoc: "", debit: "", credit: "", ...over });
const form = (over: Record<string, unknown> = {}) => ({
  accountingPeriod: "2026-03", entryDate: "2026-03-08", glosa: "Compra de mercadería", post: true,
  lines: [line({ accountCode: "6011", debit: "500" }), line({ accountCode: "40111", debit: "90.00" }), line({ accountCode: "4212", credit: "590" })],
  ...over,
});

describe("Libros contables: rutas y estados", () => {
  it("reconoce las subrutas y rechaza las demás", () => {
    expect(parseRoute("")).toEqual({ view: "diario", isNew: false });
    expect(parseRoute("mayor")).toEqual({ view: "mayor", isNew: false });
    expect(parseRoute("Balance")).toEqual({ view: "balance", isNew: false });
    expect(parseRoute("diario/nuevo")).toEqual({ view: "diario", isNew: true });
    expect(parseRoute("mayor/nuevo")).toBeNull();
    expect(parseRoute("caja")).toBeNull();
  });

  it("un asiento sin estado es contabilizado", () => {
    expect(entryStatus(undefined).label).toBe("Contabilizado");
    expect(entryStatus("DRAFT")).toEqual({ label: "Borrador", tone: "neutral" });
    expect(entryStatus("PENDING").tone).toBe("pending");
  });
});

describe("Libros contables: importes", () => {
  it("convierte a céntimos sin errores de coma flotante", () => {
    expect(toCents("0.1") + toCents("0.2")).toBe(30);
    expect(toCents("1,180.5")).toBe(118050);
    expect(toCents("")).toBe(0);
    expect(toCents("1.234")).toBeNaN();
    expect(toCents("-5")).toBeNaN();
    expect(fromCents(118050)).toBe("1180.50");
    expect(fromCents(-905)).toBe("-9.05");
  });

  it("muestra el saldo del Mayor como deudor o acreedor", () => {
    expect(balanceLabel("1180.00")).toMatch(/1,180\.00 D$/);
    expect(balanceLabel("-90.00")).toMatch(/90\.00 A$/);
    expect(balanceLabel("0.00")).toBe("0.00");
  });
});

describe("Libros contables: Diario y búsqueda", () => {
  const entries = [
    { entryNumber: 1, glosa: "Venta F001-1", status: "POSTED", totalDebit: "1180.00", totalCredit: "1180.00", lines: [{ accountCode: "1212", accountName: "Emitidas en cartera" }, { accountCode: "70121", accountName: "Mercaderías" }] },
    { entryNumber: 2, glosa: "Compra", status: "DRAFT", totalDebit: "590.00", totalCredit: "590.00", lines: [{ accountCode: "6011", accountName: "Mercaderías", referenceDoc: "F001-77" }] },
    { entryNumber: 3, glosa: "Antiguo", totalDebit: "10.00", totalCredit: "10.00", lines: [] },
  ];

  it("suma solo lo contabilizado y cuenta lo pendiente", () => {
    expect(journalSummary(entries)).toEqual({ count: 3, posted: 2, unposted: 1, debit: "1190.00", credit: "1190.00" });
  });

  it("filtra por estado y busca en glosa, cuenta y documento", () => {
    expect(filterEntries(entries, { status: "UNPOSTED" }).map((e: any) => e.entryNumber)).toEqual([2]);
    expect(filterEntries(entries, { status: "POSTED" }).map((e: any) => e.entryNumber)).toEqual([1, 3]);
    expect(filterEntries(entries, { search: "f001-77" }).map((e: any) => e.entryNumber)).toEqual([2]);
    expect(filterEntries(entries, { search: "70121" }).map((e: any) => e.entryNumber)).toEqual([1]);
  });

  it("busca cuentas por prefijo de código o por denominación", () => {
    const accounts = [{ accountCode: "40111", accountName: "IGV" }, { accountCode: "4212", accountName: "Facturas emitidas" }, { accountCode: "6011", accountName: "Mercaderías" }];
    expect(filterAccounts(accounts, "4").map((a: any) => a.accountCode)).toEqual(["40111", "4212"]);
    expect(filterAccounts(accounts, "merca").map((a: any) => a.accountCode)).toEqual(["6011"]);
  });
});

describe("Libros contables: asiento manual", () => {
  it("propone una fecha dentro del período", () => {
    expect(defaultEntryDate("2026-03", "2026-03-15")).toBe("2026-03-15");
    expect(defaultEntryDate("2026-02", "2026-03-15")).toBe("2026-02-28");
    expect(defaultEntryDate("2024-02", "2026-03-15")).toBe("2024-02-29");
    expect(isEntryDirty(emptyEntry("2026-03", "2026-03-15"))).toBe(false);
  });

  it("acepta un asiento que cuadra y arma el cuerpo de la API", () => {
    const result = validateEntry(form(), CATALOG);
    expect(result.ok).toBe(true);
    expect(entryTotals(form().lines)).toEqual({ debit: 59000, credit: 59000, difference: 0 });
    const body = entryBody(form({ post: false, lines: [...form().lines, line()] }), CATALOG);
    expect(body).toMatchObject({ accountingPeriod: "2026-03", entryDate: "2026-03-08", status: "DRAFT", currency: "PEN" });
    expect(body.lines).toEqual([
      { accountCode: "6011", debit: "500.00" },
      { accountCode: "40111", debit: "90.00" },
      { accountCode: "4212", credit: "590.00" },
    ]);
  });

  it("rechaza descuadres, fecha fuera del período y líneas en Debe y Haber", () => {
    expect(validateEntry(form({ lines: [line({ accountCode: "6011", debit: "500" }), line({ accountCode: "4212", credit: "490" })] }), CATALOG).errors.lines).toMatch(/no cuadra.*10\.00 al Haber/);
    expect(validateEntry(form({ entryDate: "2026-04-01" }), CATALOG).errors.entryDate).toMatch(/dentro del período/);
    expect(validateEntry(form({ glosa: "  " }), CATALOG).errors.glosa).toBeTruthy();
    const both = validateEntry(form({ lines: [line({ accountCode: "6011", debit: "5", credit: "5" }), line({ accountCode: "4212", credit: "5" })] }), CATALOG);
    expect(both.ok).toBe(false);
    expect(both.lineErrors[0].credit).toMatch(/no a ambos/);
    expect(validateEntry(form({ lines: [line({ accountCode: "6011", debit: "5" })] }), CATALOG).errors.lines).toMatch(/dos líneas/);
  });

  it("no deja usar cuentas que agrupan y pide nombre a las que no están en el catálogo", () => {
    const grouped = validateEntry(form({ lines: [line({ accountCode: "10", debit: "5" }), line({ accountCode: "4212", credit: "5" })] }), CATALOG);
    expect(grouped.lineErrors[0].accountCode).toMatch(/no admite movimiento/);
    const unknown = validateEntry(form({ lines: [line({ accountCode: "104101", debit: "5" }), line({ accountCode: "4212", credit: "5" })] }), CATALOG);
    expect(unknown.lineErrors[0].accountName).toMatch(/denominación/);
    const named = form({ lines: [line({ accountCode: "104101", accountName: "BCP soles", debit: "5" }), line({ accountCode: "4212", credit: "5" })] });
    const ok = validateEntry(named, CATALOG);
    expect(ok.ok).toBe(true);
    expect(ok.notes[0]).toMatch(/catálogo inicial/);
    expect(entryBody(named, CATALOG).lines[0]).toEqual({ accountCode: "104101", accountName: "BCP soles", debit: "5.00" });
    expect(validateEntry(form({ lines: [line({ accountCode: "6O11", debit: "5" }), line({ accountCode: "4212", credit: "5" })] }), CATALOG).lineErrors[0].accountCode).toMatch(/Solo números/);
  });
});
