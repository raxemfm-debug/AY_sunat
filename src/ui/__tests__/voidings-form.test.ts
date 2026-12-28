import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let filterCandidates: any, planText: any, selectionWarnings: any, validateReason: any, voidAbility: any, voidDeadline: any,
  voidErrorText: any, voidingPlan: any, voidingRequests: any, batchStatusDetail: any, summariesQuery: any, summaryActions: any;

beforeAll(async () => {
  const v = await import(pathToFileURL(resolve(import.meta.dirname, "../app/voidings-form.js")).href);
  ({ filterCandidates, planText, selectionWarnings, validateReason, voidAbility, voidDeadline, voidErrorText, voidingPlan, voidingRequests } = v);
  const d = await import(pathToFileURL(resolve(import.meta.dirname, "../app/daily-summaries-form.js")).href);
  ({ batchStatusDetail, summariesQuery, summaryActions } = d);
});

const doc = (over: Record<string, unknown> = {}) => ({
  id: "c1", cpeType: "01", fullNumber: "F001-00000001", issueDate: "2026-12-03", clientName: "ACME SAC", clientDocNumber: "20123456786",
  currency: "PEN", totalPagar: "118.00", destination: "RA", daysLeft: 5, creditNotes: [] as string[], blockedReason: null, ...over,
});

describe("bajas: reglas de la pantalla", () => {
  it("valida el motivo: obligatorio, sin espacios sobrantes, hasta 100 caracteres", () => {
    expect(validateReason("   ")).toMatchObject({ ok: false, error: "Escribe el motivo de la baja." });
    expect(validateReason("  Error   en el RUC ")).toEqual({ ok: true, reason: "Error en el RUC", error: "" });
    expect(validateReason("x".repeat(101)).ok).toBe(false);
    expect(validateReason("x".repeat(100)).ok).toBe(true);
  });

  it("explica el plazo que queda", () => {
    expect(voidDeadline(doc({ daysLeft: 5 })).text).toBe("Quedan 5 días");
    expect(voidDeadline(doc({ daysLeft: 1 }))).toEqual({ tone: "warn", text: "Vence en 1 día" });
    expect(voidDeadline(doc({ daysLeft: 0 })).text).toBe("Vence hoy");
    expect(voidDeadline(doc({ daysLeft: -1 })).tone).toBe("error");
  });

  it("agrupa lo elegido como la API: un lote por destino y fecha", () => {
    const plan = voidingPlan([
      doc({ id: "a", issueDate: "2026-12-04", destination: "RC" }),
      doc({ id: "b" }),
      doc({ id: "c", fullNumber: "F001-00000002" }),
    ]);
    expect(plan).toEqual([{ kind: "RA", date: "2026-12-03", count: 2 }, { kind: "RC", date: "2026-12-04", count: 1 }]);
    expect(planText(plan)).toBe("Se generará una comunicación de baja del 03/12/2026 (2 comprobantes) y un resumen de anulación del 04/12/2026 (1 comprobante).");
    expect(planText([])).toBe("");
  });

  it("busca por número, cliente o documento", () => {
    const list = [doc(), doc({ id: "b", fullNumber: "B001-00000009", clientName: "María Pérez", clientDocNumber: "45678912" })];
    expect(filterCandidates(list, "b001").map((d: { id: string }) => d.id)).toEqual(["b"]);
    expect(filterCandidates(list, "acme").map((d: { id: string }) => d.id)).toEqual(["c1"]);
    expect(filterCandidates(list, "456789").map((d: { id: string }) => d.id)).toEqual(["b"]);
    expect(filterCandidates(list, " ")).toHaveLength(2);
  });

  it("arma los pedidos, en partes de hasta 500, y encola si el envío está encendido", () => {
    const many = Array.from({ length: 501 }, (_, i) => doc({ id: `c${i}` }));
    const reqs = voidingRequests(many, "Error", { maxLines: 500, send: true });
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({ send: true, async: true });
    expect(reqs[1].items).toEqual([{ cpeId: "c500", reason: "Error" }]);
    expect(voidingRequests([doc()], "Error")).toEqual([{ items: [{ cpeId: "c1", reason: "Error" }] }]);
  });

  it("según el rol y el servidor ofrece dar de baja y enviar, solo generar o nada", () => {
    expect(voidAbility({ canVoid: false })).toMatchObject({ ok: false });
    expect(voidAbility({ canVoid: true, canSend: true, sunatSendEnabled: true })).toMatchObject({ ok: true, send: true });
    expect(voidAbility({ canVoid: true, canSend: true, sunatSendEnabled: false })).toMatchObject({ ok: true, send: false });
    expect(voidAbility({ canVoid: true, canSend: false, sunatSendEnabled: true })).toMatchObject({ ok: true, send: false });
  });

  it("avisa de las notas vigentes y explica los errores de la API", () => {
    expect(selectionWarnings([doc({ creditNotes: ["FC01-00000001"] }), doc({ id: "x" })])).toEqual([
      "F001-00000001 tiene nota de crédito vigente (FC01-00000001). Revisa si corresponde darlas de baja primero.",
    ]);
    expect(voidErrorText({ message: "Hay comprobantes que no se pueden dar de baja.", details: { problems: [{ fullNumber: "F001-00000001", reason: "No aceptado." }] } }))
      .toBe("Hay comprobantes que no se pueden dar de baja. F001-00000001: No aceptado.");
    expect(voidErrorText({ message: "Pasaron 9 días.", details: { documents: ["F001-00000001"] } })).toBe("Pasaron 9 días. (F001-00000001)");
    expect(voidErrorText(null)).toBe("No se pudo generar la baja.");
  });

  it("las comunicaciones de baja usan su propia lista y exigen permiso de baja para enviarse", () => {
    expect(summariesQuery("", 0, 25, "RA")).toBe("kind=RA&limit=26");
    const ra = { id: "b", kind: "RA", status: "GENERADO" };
    expect(summaryActions(ra, { canSend: true, canVoid: false, sunatSendEnabled: true })).toMatchObject({ send: false, reason: "Tu rol no permite enviar esta baja." });
    expect(summaryActions(ra, { canSend: true, canVoid: true, sunatSendEnabled: true }).send).toBe(true);
    expect(batchStatusDetail({ ...ra, status: "RECHAZADO", sunatResponseCode: "2324", sunatDescription: "Ya fue dado de baja" }))
      .toBe("2324: Ya fue dado de baja. Los comprobantes siguen vigentes; puedes pedir la baja de nuevo.");
    expect(batchStatusDetail({ ...ra, status: "ACEPTADO" })).toBe("SUNAT aceptó la baja: los comprobantes quedaron dados de baja.");
  });
});
