import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let q: any;
beforeAll(async () => {
  q = await import(pathToFileURL(resolve(import.meta.dirname, "../app/sunat-queue-form.js")).href);
});

const NOW = Date.parse("2026-12-20T20:00:00Z"); // 15:00 en Lima
const baseStatus = {
  sunatSendEnabled: true, sunatEnvironment: "beta", solCredentialsMissing: false, canSend: true, canVoid: true,
  counts: { pending: 0, running: 0, failed: 0, done: 0, overdue: 0 },
};
const job = (over: Record<string, unknown> = {}) => ({
  id: "j1", kind: "SEND_CPE", targetId: "c1", status: "FAILED", attempts: 7, maxAttempts: 7,
  runAt: "2026-12-20T19:59:00Z", createdAt: "2026-12-20T19:50:00Z", updatedAt: "2026-12-20T19:59:00Z", finishedAt: "2026-12-20T19:59:00Z",
  target: { kind: "CPE", label: "F001-00000001", type: "01", status: "ENVIADO_SUNAT", clientName: "ACME SAC" },
  ...over,
});

describe("Envíos a SUNAT: reglas de la pantalla", () => {
  it("arma la consulta de trabajos sin filtros inventados", () => {
    expect(q.jobsQuery({ status: "FAILED", kind: "POLL_BATCH" })).toBe("status=FAILED&kind=POLL_BATCH&limit=25");
    expect(q.jobsQuery({ status: "MAL", kind: "" }, 25)).toBe("limit=25&offset=25");
  });

  it("solo se vuelve a leer sola con trabajos pendientes o en curso", () => {
    expect(q.hasActiveJobs({ pending: 0, running: 0 })).toBe(false);
    expect(q.hasActiveJobs({ pending: 1, running: 0 })).toBe(true);
    expect(q.hasActiveJobs({ pending: 0, running: 2 })).toBe(true);
    expect(q.hasActiveJobs(undefined)).toBe(false);
  });

  it("muestra fechas y tiempos en hora de Lima", () => {
    expect(q.formatLimaDateTime("2026-12-20T05:30:00Z")).toBe("20/12/2026 00:30");
    expect(q.relativeTime("2026-12-20T20:00:30Z", NOW)).toBe("en 30 s");
    expect(q.relativeTime("2026-12-20T19:58:00Z", NOW)).toBe("hace 2 min");
    expect(q.relativeTime("2026-12-20T20:00:02Z", NOW)).toBe("ahora");
    expect(q.jobTiming(job({ status: "PENDING", runAt: "2026-12-20T20:01:00Z" }), NOW)).toBe("Próximo intento en 1 min");
    expect(q.jobTiming(job({ status: "PENDING", runAt: "2026-12-20T20:00:00Z" }), NOW)).toBe("Listo para correr");
    expect(q.jobTiming(job({ status: "PENDING", runAt: "2026-12-20T19:55:00Z" }), NOW)).toBe("Debía correr hace 5 min");
    expect(q.jobTiming(job(), NOW)).toBe("Falló 20/12/2026 14:59");
  });

  it("describe el progreso y el destino de cada trabajo", () => {
    expect(q.jobProgress(job())).toBe("Intento 7 de 7");
    expect(q.jobProgress(job({ status: "PENDING", attempts: 0 }))).toBe("Aún sin intentar");
    expect(q.jobProgress(job({ kind: "POLL_BATCH", status: "PENDING", attempts: 3, maxAttempts: 20 }))).toBe("Consulta 3 de 20");
    expect(q.targetSubtitle(job())).toBe("Envío de comprobante · ACME SAC");
    const poll = job({ kind: "POLL_BATCH", target: { kind: "BATCH", label: "RC-20261220-1", type: "RC", status: "EN_PROCESO", ticket: "1734" } });
    expect(q.targetSubtitle(poll)).toBe("Consulta de ticket · Resumen diario · ticket 1734");
    expect(q.targetLabel(job({ target: null }))).toBe("Comprobante eliminado");
  });

  it("ofrece Reintentar y Consultar ahora solo cuando la API lo aceptaría", () => {
    expect(q.jobActions(job(), baseStatus)).toEqual({ retry: true, pollNow: false });
    expect(q.jobActions(job({ status: "DONE" }), baseStatus).retry).toBe(false);
    expect(q.jobActions(job(), { ...baseStatus, canSend: false }).retry).toBe(false);
    expect(q.jobActions(job(), { ...baseStatus, sunatSendEnabled: false }).retry).toBe(false);
    expect(q.jobActions(job({ target: null }), baseStatus).retry).toBe(false);

    const ra = { kind: "BATCH", label: "RA-20261220-1", type: "RA", status: "EN_PROCESO", ticket: "99" };
    const poll = job({ kind: "POLL_BATCH", status: "PENDING", attempts: 1, target: ra });
    expect(q.jobActions(poll, baseStatus)).toEqual({ retry: false, pollNow: true });
    // La baja exige además poder dar de baja.
    expect(q.jobActions(poll, { ...baseStatus, canVoid: false }).pollNow).toBe(false);
    expect(q.jobActions(job({ ...poll, target: { ...ra, status: "ACEPTADO" } }), baseStatus).pollNow).toBe(false);
  });

  it("avisa envío apagado, beta, Clave SOL faltante, cola atascada y fallidos", () => {
    expect(q.queueNotices({ ...baseStatus, sunatSendEnabled: false }).map((n: any) => n.text)[0]).toContain("SUNAT_SEND_ENABLED=true");
    expect(q.queueNotices(baseStatus)).toEqual([expect.objectContaining({ tone: "info", text: expect.stringContaining("beta") })]);
    const prod = q.queueNotices({ ...baseStatus, sunatEnvironment: "production", solCredentialsMissing: true });
    expect(prod).toEqual([expect.objectContaining({ tone: "warn", link: "configuracion/credenciales" })]);
    const stuck = q.queueNotices({ ...baseStatus, sunatEnvironment: "production", counts: { ...baseStatus.counts, overdue: 3, failed: 1 } });
    expect(stuck.map((n: any) => n.text)).toEqual([
      expect.stringContaining("3 trabajos llevan más de 2 minutos"),
      expect.stringContaining("1 trabajo falló y no se reintentará solo."),
    ]);
  });

  it("por enviar: facturas y notas de factura firmadas que no están en la cola", () => {
    const docs = [
      { id: "a", cpeType: "01", series: "F001", fullNumber: "F001-00000002", issueDate: "2026-12-20", status: "FIRMADO_XML" },
      { id: "b", cpeType: "01", series: "F001", fullNumber: "F001-00000001", issueDate: "2026-12-19", status: "FIRMADO_XML" },
      { id: "c", cpeType: "07", series: "FC01", fullNumber: "FC01-00000001", issueDate: "2026-12-20", status: "FIRMADO_XML" },
      { id: "d", cpeType: "07", series: "BC01", fullNumber: "BC01-00000001", issueDate: "2026-12-20", status: "FIRMADO_XML" },
      { id: "e", cpeType: "03", series: "B001", fullNumber: "B001-00000001", issueDate: "2026-12-20", status: "FIRMADO_XML" },
      { id: "f", cpeType: "01", series: "F001", fullNumber: "F001-00000003", issueDate: "2026-12-20", status: "ACEPTADO" },
    ];
    expect(q.pendingToSend(docs, ["a"]).map((d: any) => d.id)).toEqual(["b", "c"]);
    expect(q.daysSince("2026-12-17", "2026-12-20")).toBe(3);
    expect(q.daysSince("mal", "2026-12-20")).toBeNull();
  });
});
