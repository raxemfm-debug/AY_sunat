import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let q: any;
beforeAll(async () => {
  q = await import(pathToFileURL(resolve(import.meta.dirname, "../app/daily-summaries-form.js")).href);
});

const status = { sunatSendEnabled: true, sunatEnvironment: "beta", canSend: true, canVoid: true, counts: { pending: 0, running: 0 } };
const batch = (over: Record<string, unknown> = {}) => ({
  id: "b1", identifier: "RC-20261205-1", kind: "RC", status: "GENERADO", referenceDate: "2026-12-04", issueDate: "2026-12-05",
  lineCount: 3, informCount: 3, voidCount: 0, sendAttempts: 0, createdAt: "2026-12-05T15:00:00Z", ...over,
});
const day = (over: Record<string, unknown> = {}) => ({
  referenceDate: "2026-12-04", count: 3, receipts: 2, creditNotes: 1, totals: [{ currency: "PEN", total: "118.00" }],
  daysElapsed: 1, daysLeft: 6, expired: false, future: false, missingReference: [],
  documents: [{ id: "c1" }, { id: "c2" }, { id: "c3" }], ...over,
});

describe("Resúmenes diarios: reglas de la pantalla", () => {
  it("pide solo resúmenes diarios, con un elemento extra para saber si hay otra página", () => {
    expect(q.summariesQuery("")).toBe("kind=RC&limit=26");
    expect(q.summariesQuery("EN_PROCESO", 25)).toBe("kind=RC&status=EN_PROCESO&limit=26&offset=25");
    expect(q.summariesQuery("INVENTADO")).toBe("kind=RC&limit=26");
  });

  it("lee el identificador y resume lo que informa cada lote", () => {
    expect(q.parseIdentifier("RC-20261205-2")).toEqual({ kind: "RC", issueDate: "2026-12-05", correlative: 2 });
    expect(q.parseIdentifier("X")).toBeNull();
    expect(q.linesSummary(batch())).toBe("3 comprobantes");
    expect(q.linesSummary(batch({ lineCount: 1, informCount: 1 }))).toBe("1 comprobante");
    expect(q.linesSummary(batch({ lineCount: 2, informCount: 0, voidCount: 2 }))).toBe("2 anulaciones");
    expect(q.linesSummary(batch({ lineCount: 3, informCount: 2, voidCount: 1 }))).toBe("2 informados · 1 anulado");
  });

  it("explica el estado de envío en palabras", () => {
    expect(q.batchStatusDetail(batch())).toMatch(/Aún no se envió/);
    expect(q.batchStatusDetail(batch({ status: "EN_PROCESO", ticket: "1700000000001" }))).toMatch(/ticket 1700000000001/);
    expect(q.batchStatusDetail(batch({ status: "RECHAZADO", sunatResponseCode: "2220", sunatDescription: "El ID debe ser único" })))
      .toBe("2220: El ID debe ser único. Los comprobantes quedaron libres para un nuevo resumen.");
    expect(q.batchStatusDetail(batch({ status: "ERROR_ENVIO", lastError: "0109: servicio no disponible" }))).toMatch(/^0109: servicio no disponible\. Se puede volver a enviar/);
    expect(q.batchStatusTone("ACEPTADO")).toBe("ok");
    expect(q.batchStatusTone("ERROR_ENVIO")).toBe("error");
    expect(q.batchStatusTone("EN_PROCESO")).toBe("pending");
  });

  it("ofrece Enviar, Consultar y CDR solo cuando la API lo aceptaría", () => {
    expect(q.summaryActions(batch(), status)).toMatchObject({ send: true, poll: false, cdr: false });
    expect(q.summaryActions(batch({ status: "ERROR_ENVIO" }), status).send).toBe(true);
    expect(q.summaryActions(batch(), status, { queuedIds: ["b1"] })).toMatchObject({ send: false, reason: "Ya está en la cola de envío." });
    expect(q.summaryActions(batch(), { ...status, sunatSendEnabled: false })).toMatchObject({ send: false, reason: "El envío a SUNAT está apagado en este servidor." });
    expect(q.summaryActions(batch(), { ...status, canSend: false }).send).toBe(false);
    // Un resumen que anula boletas exige además poder dar de baja.
    expect(q.summaryActions(batch({ voidCount: 1 }), { ...status, canVoid: false }).send).toBe(false);
    expect(q.summaryActions(batch({ status: "EN_PROCESO", ticket: "1" }), status)).toMatchObject({ send: false, poll: true });
    expect(q.summaryActions(batch({ status: "EN_PROCESO" }), status).poll).toBe(false);
    expect(q.summaryActions(batch({ status: "ACEPTADO" }), status)).toMatchObject({ send: false, poll: false, cdr: true });
  });

  it("muestra el plazo y bloquea lo que la API rechazaría", () => {
    expect(q.deadlineInfo(day())).toEqual({ tone: "muted", text: "Quedan 6 días" });
    expect(q.deadlineInfo(day({ daysLeft: 1 }))).toEqual({ tone: "warn", text: "Vence en 1 día" });
    expect(q.deadlineInfo(day({ daysLeft: 0 }))).toEqual({ tone: "warn", text: "Vence hoy" });
    expect(q.deadlineInfo(day({ daysLeft: -2, expired: true }))).toEqual({ tone: "error", text: "Plazo vencido hace 2 días" });
    expect(q.dayCountLabel(day())).toBe("2 boletas · 1 nota de crédito");
    expect(q.canGenerate(day(), status)).toEqual({ ok: true, reason: "" });
    expect(q.canGenerate(day(), { ...status, canSend: false }).ok).toBe(false);
    expect(q.canGenerate(day({ expired: true, daysLeft: -1 }), status).ok).toBe(false);
    expect(q.canGenerate(day({ missingReference: ["BC01-00000002"] }), status).reason).toMatch(/BC01-00000002/);
  });

  it("genera un resumen por día o varios si pasa el máximo de líneas", () => {
    expect(q.generateRequests(day())).toEqual([{ referenceDate: "2026-12-04" }]);
    expect(q.generateRequests(day(), { send: true })).toEqual([{ referenceDate: "2026-12-04", send: true, async: true }]);
    const big = q.generateRequests(day(), { maxLines: 2 });
    expect(big).toEqual([{ referenceDate: "2026-12-04", cpeIds: ["c1", "c2"] }, { referenceDate: "2026-12-04", cpeIds: ["c3"] }]);
  });

  it("explica los errores al generar con los comprobantes que los causan", () => {
    expect(q.generateErrorText({ message: "Hay comprobantes que no pueden ir en este resumen.", details: { problems: [{ fullNumber: "B001-1", reason: "Estado ACEPTADO." }] } }))
      .toBe("Hay comprobantes que no pueden ir en este resumen. B001-1: Estado ACEPTADO.");
    expect(q.generateErrorText({ message: "Conflicto.", details: { conflicts: [{ fullNumber: "B001-1", identifier: "RC-20261205-1" }] } }))
      .toBe("Conflicto. Ya están en: B001-1 (RC-20261205-1).");
  });

  it("se vuelve a leer sola mientras SUNAT procesa un ticket o la cola trabaja", () => {
    expect(q.needsRefresh([batch()], { pending: 0, running: 0 })).toBe(false);
    expect(q.needsRefresh([batch({ status: "EN_PROCESO" })], { pending: 0, running: 0 })).toBe(true);
    expect(q.needsRefresh([], { pending: 1, running: 0 })).toBe(true);
  });
});
