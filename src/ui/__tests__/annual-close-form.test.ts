import { describe, expect, it } from "vitest";
// @ts-expect-error módulo JS del navegador sin tipos
import { absAmount, annualChecklist, confirmBody, entryHeading, parseRoute, recordEntries, resultLabel } from "../app/annual-close-form.js";

const preview = (validation: Record<string, unknown> = {}) => ({
  validation: { totalEntries: 4, trialBalanceBalanced: true, unclosedPeriods: [], pendingEntries: [], unbalancedEntries: [], errors: [], warnings: [], ...validation },
});

describe("Cierre anual: reglas de la pantalla", () => {
  it("lee el año de la ruta", () => {
    expect(parseRoute("")).toEqual({ year: null });
    expect(parseRoute("2026")).toEqual({ year: "2026" });
    expect(parseRoute("/2025/")).toEqual({ year: "2025" });
    for (const bad of ["26", "1999", "2026-01", "dos mil"]) expect(parseRoute(bad), bad).toBeNull();
  });

  it("nombra el resultado del ejercicio", () => {
    expect(resultLabel("PROFIT")).toEqual({ label: "Utilidad", tone: "ok" });
    expect(resultLabel("LOSS").label).toBe("Pérdida");
    expect(resultLabel("ZERO").label).toBe("Sin resultado");
    expect(absAmount("-350.00")).toBe("350.00");
  });

  it("explica cada bloqueo y deja a la vista los errores que no reconoce", () => {
    expect(annualChecklist(preview()).every((i: { ok: boolean }) => i.ok)).toBe(true);
    const items = annualChecklist(preview({
      unclosedPeriods: ["2026-02", "2026-09"],
      pendingEntries: [{ entryId: "a" }],
      unbalancedEntries: [{ entryNumber: 7, difference: "0.10" }],
      trialBalanceBalanced: false,
      errors: [
        "No se puede cerrar el ejercicio fiscal 2026: existen períodos mensuales con movimientos sin cerrar (2026-02, 2026-09)",
        "No se puede cerrar el ejercicio fiscal 2026: existen 1 asiento(s) pendiente(s) de contabilizar: #3",
        "El período de cierre debe pertenecer al ejercicio",
      ],
    }));
    const byId = Object.fromEntries(items.map((i: { id: string }) => [i.id, i]));
    expect(byId.months.detail).toBe("Faltan cerrar: Febrero, Setiembre.");
    expect(byId.months.periods).toEqual(["2026-02", "2026-09"]);
    expect(byId.posted.detail).toBe("1 asiento en borrador o pendiente.");
    expect(byId.entries.detail).toContain("N.º 7 (diferencia 0.10)");
    expect(byId.balance.ok).toBe(false);
    expect(byId.other.detail).toBe("El período de cierre debe pertenecer al ejercicio");
    const opening = annualChecklist(preview({ errors: ["No se puede generar la apertura del ejercicio 2027: el período 2027-01 está cerrado. Reábrelo o cierra el ejercicio sin la apertura."] }));
    expect(opening.map((i: { id: string }) => i.id)).toEqual(["months", "posted", "entries", "balance", "notEmpty", "opening"]);
    expect(opening.at(-1).detail).toBe("Enero de 2027 ya está cerrado: reábrelo en Cierre mensual o cierra el ejercicio sin la apertura.");
    expect(annualChecklist(preview({ totalEntries: 0 })).find((i: { id: string }) => i.id === "notEmpty").ok).toBe(false);
  });

  it("arma la confirmación con la revisión de la vista previa", () => {
    expect(confirmBody({ companyId: "c1", fiscalYear: 2026, revision: 12 }))
      .toEqual({ companyId: "c1", fiscalYear: "2026", expectedRevision: 12, generateNextYearOpening: false });
    expect(confirmBody({ companyId: "c1", fiscalYear: "2026", revision: 0, notes: "  Revisado  ", opening: true }))
      .toEqual({ companyId: "c1", fiscalYear: "2026", expectedRevision: 0, generateNextYearOpening: true, notes: "Revisado" });
  });

  it("presenta los asientos guardados como los de la vista previa", () => {
    expect(entryHeading("Asiento 2: Cancelación de cuentas de gestión", 1)).toEqual({ number: 2, text: "Cancelación de cuentas de gestión" });
    const entry = (id: string, period: string) => ({ id, glosa: `Glosa ${id}`, entryDate: `${period}-31`, accountingPeriod: period, entryNumber: 9, lines: [], totalDebit: "1.00", totalCredit: "1.00", isBalanced: true });
    const views = recordEntries({ closingEntries: [entry("a", "2026-12")], nextYearOpeningEntry: entry("b", "2027-01") });
    expect(views.map((v: { glosa: string; isOpening: boolean }) => [v.glosa, v.isOpening])).toEqual([["Glosa a", false], ["Glosa b", true]]);
    expect(recordEntries({})).toEqual([]);
  });
});
