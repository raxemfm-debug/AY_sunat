import { describe, expect, it } from "vitest";
// @ts-expect-error módulo JS del navegador sin tipos
import { canClose, closeBody, closingChecklist, monthDetail, monthName, monthPhrase, monthState, parseRoute, validateNotes, validateReason, yearOptions, yearSummary } from "../app/monthly-close-form.js";

const summary = (over: Record<string, unknown> = {}) => ({ period: "2026-03", status: "OPEN", totalEntries: 0, postedEntries: 0, pendingEntries: 0, ...over });
const check = (over: { validation?: Record<string, unknown>; [key: string]: unknown } = {}) => ({
  period: { status: "OPEN" },
  fiscalYearClosed: false,
  trialBalance: { isBalanced: true },
  ...over,
  validation: { isValid: true, totalEntries: 2, pendingEntries: [], unbalancedEntries: [], warnings: [], errors: [], ...(over.validation ?? {}) },
});

describe("Cierre mensual: reglas de la pantalla", () => {
  it("lee el mes de la ruta y rechaza lo que no es un mes", () => {
    expect(parseRoute("")).toEqual({ period: null });
    expect(parseRoute(undefined)).toEqual({ period: null });
    expect(parseRoute("2026-03")).toEqual({ period: "2026-03" });
    expect(parseRoute("/2026-12/")).toEqual({ period: "2026-12" });
    for (const bad of ["2026-13", "2026-00", "2026-3", "marzo", "1999-01", "2026-03/extra"]) expect(parseRoute(bad), bad).toBeNull();
  });

  it("nombra los meses como en Perú y ofrece años, incluido uno elegido fuera del rango", () => {
    expect(monthName("2026-03")).toBe("Marzo de 2026");
    expect(monthName("2026-09", { withYear: false })).toBe("Setiembre");
    expect(monthPhrase("2026-03")).toBe("marzo de 2026");
    expect(yearOptions(2026, 2026)).toEqual([2027, 2026, 2025, 2024, 2023]);
    expect(yearOptions(2026, 2019)).toEqual([2027, 2026, 2025, 2024, 2023, 2019]);
  });

  it("da a cada mes su estado y resume el ejercicio", () => {
    expect(monthState(summary({ status: "CLOSED", totalEntries: 3 }))).toEqual({ label: "Cerrado", tone: "ok" });
    expect(monthState(summary({ totalEntries: 3, pendingEntries: 1 })).label).toBe("Por contabilizar");
    expect(monthState(summary({ totalEntries: 3 })).label).toBe("Abierto");
    expect(monthState(summary()).label).toBe("Sin asientos");
    expect(monthDetail(summary({ totalEntries: 3, pendingEntries: 1 }))).toBe("3 asientos · 1 por contabilizar");
    expect(monthDetail(summary({ totalEntries: 1 }))).toBe("1 asiento");
    expect(monthDetail(summary())).toBe("—");
    expect(yearSummary([summary({ status: "CLOSED", totalEntries: 1 }), summary({ totalEntries: 2, pendingEntries: 1 }), summary()]))
      .toEqual({ closed: 1, openWithEntries: 1, pending: 1, total: 3 });
  });

  it("la revisión explica lo que falta y solo permite cerrar si todo está listo", () => {
    expect(closingChecklist(check()).every((i: { ok: boolean }) => i.ok)).toBe(true);
    expect(canClose(check())).toBe(true);

    const pending = check({ validation: { isValid: false, pendingEntries: [{ entryNumber: 3 }] } });
    const [posted] = closingChecklist(pending);
    expect(posted.ok).toBe(false);
    expect(posted.detail).toContain("1 asiento en borrador");
    expect(canClose(pending)).toBe(false);

    const unbalanced = closingChecklist(check({ validation: { unbalancedEntries: [{ entryNumber: 4, difference: "0.50" }] }, trialBalance: { isBalanced: false } }));
    expect(unbalanced.find((i: { id: string }) => i.id === "entries").detail).toContain("N.º 4 (diferencia 0.50)");
    expect(unbalanced.find((i: { id: string }) => i.id === "balance").ok).toBe(false);

    const empty = check({ validation: { isValid: false, totalEntries: 0 } });
    expect(closingChecklist(empty).find((i: { id: string }) => i.id === "notEmpty").ok).toBe(false);
    expect(closingChecklist(empty, { allowEmpty: true }).find((i: { id: string }) => i.id === "notEmpty").ok).toBe(true);

    expect(closingChecklist(check({ fiscalYearClosed: true })).at(-1).id).toBe("year");
    expect(canClose(check({ fiscalYearClosed: true }))).toBe(false);
    expect(canClose(check({ period: { status: "CLOSED" } }))).toBe(false);
    expect(canClose(null)).toBe(false);
  });

  it("valida notas y motivo y arma el cuerpo del cierre", () => {
    expect(validateNotes("")).toBeNull();
    expect(validateNotes("x".repeat(1001))).toMatch(/1000/);
    expect(validateReason("  no ")).toMatch(/al menos 5/);
    expect(validateReason("Falta la factura de luz")).toBeNull();
    expect(validateReason("x".repeat(1001))).toMatch(/1000/);
    expect(closeBody()).toEqual({});
    expect(closeBody({ notes: "  Conciliado  ", allowEmpty: true })).toEqual({ notes: "Conciliado", allowEmptyPeriod: true });
  });
});
