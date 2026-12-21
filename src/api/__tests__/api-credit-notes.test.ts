import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistence } from "../../database/persistence.js";
import { createApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "./api-test-client.js";

/** Nota de crédito a partir de las líneas que devuelve credit-note-source. */
function noteBody(source: any, over: Record<string, unknown> = {}) {
  const [series, number] = source.document.fullNumber.split("-");
  return {
    cpeType: "07",
    series: source.seriesPrefix === "F" ? "FC01" : "BC01",
    issueDate: source.document.issueDate,
    currency: source.document.currency,
    exchangeRate: source.document.exchangeRate,
    client: source.client,
    paymentMethod: "CONTADO",
    items: source.lines.map(({ lineNumber, original, ...line }: any) => line),
    creditNoteInfo: {
      discrepancyCode: "01", discrepancyReason: "ANULACION DE LA OPERACION",
      modifiedDocType: source.document.cpeType, modifiedDocSeries: series, modifiedDocCorrelative: Number(number),
    },
    ...over,
  };
}

describe("API: notas de crédito desde un comprobante emitido", () => {
  let api: ApiTestClient;
  let base: string;

  beforeEach(async () => {
    api = await startApi({ services: createApiServices(createPersistence({ allowMemory: true }), {}) });
    base = `/api/companies/${(await api.request("POST", "/api/companies", companyBody())).json.id}`;
  });
  afterEach(async () => api.close());

  async function emit(over: Record<string, unknown> = {}) {
    const response = await api.request("POST", `${base}/cpe`, invoiceBody(over));
    expect(response.status, JSON.stringify(response.json)).toBe(201);
    return response.json;
  }
  const source = async (cpeId: string) => (await api.request("GET", `${base}/cpe/${cpeId}/credit-note-source`)).json;

  it("reproduce exactamente los importes del original, aunque el precio se ingresara con IGV", async () => {
    const invoice = await emit({
      items: [
        { description: "Producto con IGV", quantity: "3", unitPrice: "10.00", priceIncludesIgv: true, affectationType: "10" },
        { description: "Servicio exonerado", quantity: "1", unitPrice: "33.33", priceIncludesIgv: false, affectationType: "20", discountAmount: "3.33" },
        { description: "Regalo", quantity: "2", unitPrice: "7.77", priceIncludesIgv: false, affectationType: "15" },
      ],
    });
    const src = await source(invoice.cpeId);
    expect(src).toMatchObject({ seriesPrefix: "F", creditedTotal: "0.00", remainingTotal: invoice.totals.totalPagar, blockers: [], creditNotes: [] });
    expect(src.lines).toHaveLength(3);
    expect(src.lines[2].original.isGratuitous).toBe(true);

    const preview = await api.request("POST", `${base}/cpe/preview`, noteBody(src));
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    for (const key of ["operacionesGravadas", "operacionesExoneradas", "operacionesGratuitas", "montoIgv", "totalPagar"]) {
      expect(preview.json.totals[key], key).toBe(invoice.totals[key]);
    }
    const note = await api.request("POST", `${base}/cpe`, noteBody(src));
    expect(note.status).toBe(201);
    expect(note.json.fullNumber).toBe("FC01-00000001");

    const after = await source(invoice.cpeId);
    expect(after).toMatchObject({ creditedTotal: invoice.totals.totalPagar, remainingTotal: "0.00" });
    expect(after.creditNotes).toEqual([expect.objectContaining({ fullNumber: "FC01-00000001", discrepancyCode: "01", counts: true })]);
    expect(after.blockers[0]).toMatch(/ya cubren el total/);

    const detail = await api.request("GET", `${base}/cpe/${invoice.cpeId}`);
    expect(detail.json.creditNotes.map((n: any) => n.fullNumber)).toEqual(["FC01-00000001"]);
  });

  it("acepta devoluciones parciales hasta el saldo y rechaza la que lo supera", async () => {
    const invoice = await emit(); // 1 × 2360.00 con IGV
    const src = await source(invoice.cpeId);
    const half = { ...src.lines[0], quantity: "0.5" };
    const partial = noteBody(src, { items: [half].map(({ lineNumber, original, ...line }: any) => line), creditNoteInfo: { ...noteBody(src).creditNoteInfo, discrepancyCode: "07", discrepancyReason: "DEVOLUCION" } });
    expect((await api.request("POST", `${base}/cpe`, partial)).status).toBe(201);
    expect((await source(invoice.cpeId)).remainingTotal).toBe("1180.00");

    const tooMuch = await api.request("POST", `${base}/cpe/preview`, noteBody(src));
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.json.error.code).toBe("CREDIT_NOTE_EXCEEDS_BALANCE");
    expect(tooMuch.json.error.message).toMatch(/le quedan 1180\.00/);
    const emitted = await api.request("POST", `${base}/cpe`, noteBody(src));
    expect(emitted.status).toBe(422);
    // La nota rechazada no consumió número.
    expect((await api.request("POST", `${base}/cpe`, partial)).json.fullNumber).toBe("FC01-00000002");
  });

  it("exige que el comprobante exista y coincidan cliente, moneda, serie y fecha", async () => {
    const invoice = await emit();
    const src = await source(invoice.cpeId);
    const cases: Array<[Record<string, unknown>, string, RegExp]> = [
      [{ creditNoteInfo: { ...noteBody(src).creditNoteInfo, modifiedDocCorrelative: 99 } }, "CREDIT_NOTE_ORIGIN_NOT_FOUND", /F001-00000099/],
      [{ creditNoteInfo: { ...noteBody(src).creditNoteInfo, modifiedDocType: "03" } }, "CREDIT_NOTE_ORIGIN_NOT_FOUND", /boleta/],
      [{ client: { docType: "6", docNumber: "20100070970", name: "OTRO CLIENTE SAC" } }, "CREDIT_NOTE_MISMATCH", /mismo/],
      [{ currency: "USD", exchangeRate: "3.750" }, "CREDIT_NOTE_MISMATCH", /moneda/],
      [{ series: "BC01" }, "CREDIT_NOTE_MISMATCH", /empieza con F/],
      [{ issueDate: "2026-03-01" }, "CREDIT_NOTE_MISMATCH", /anterior/],
    ];
    for (const [over, code, message] of cases) {
      const response = await api.request("POST", `${base}/cpe/preview`, noteBody(src, over));
      expect(response.status, JSON.stringify(over)).toBe(422);
      expect(response.json.error.code, JSON.stringify(over)).toBe(code);
      expect(response.json.error.message).toMatch(message);
    }
  });

  it("una boleta a clientes varios usa serie B y el mismo cliente no identificado", async () => {
    const boleta = await emit({ cpeType: "03", series: "B001", client: { docType: "0" }, items: [
      { description: "Venta mostrador", quantity: "1", unitPrice: "50.00", priceIncludesIgv: true, affectationType: "10" },
    ] });
    const src = await source(boleta.cpeId);
    expect(src).toMatchObject({ seriesPrefix: "B", client: { docType: "0", docNumber: "00000000" } });
    const note = await api.request("POST", `${base}/cpe`, noteBody(src));
    expect(note.status, JSON.stringify(note.json)).toBe(201);
    expect(note.json.fullNumber).toBe("BC01-00000001");
    expect(note.json.totals.totalPagar).toBe("50.00");
  });

  it("no ofrece nota de crédito de una nota de crédito ni de un comprobante de baja", async () => {
    const invoice = await emit();
    const src = await source(invoice.cpeId);
    const note = (await api.request("POST", `${base}/cpe`, noteBody(src))).json;
    expect((await source(note.cpeId)).blockers[0]).toMatch(/facturas y boletas/);

    const other = await emit();
    await api.services.cpe.updateStatus(other.cpeId, { status: "DE_BAJA" });
    const blocked = await source(other.cpeId);
    expect(blocked.blockers[0]).toMatch(/dado de baja/);
    const response = await api.request("POST", `${base}/cpe/preview`, noteBody(blocked));
    expect(response.json.error.code).toBe("CREDIT_NOTE_ORIGIN_NOT_ELIGIBLE");
  });

  it("una nota rechazada por SUNAT no descuenta del saldo", async () => {
    const invoice = await emit();
    const src = await source(invoice.cpeId);
    const note = (await api.request("POST", `${base}/cpe`, noteBody(src))).json;
    await api.services.cpe.updateStatus(note.cpeId, { status: "RECHAZADO" });
    const after = await source(invoice.cpeId);
    expect(after).toMatchObject({ creditedTotal: "0.00", remainingTotal: "2360.00", blockers: [] });
    expect(after.creditNotes[0]).toMatchObject({ status: "RECHAZADO", counts: false });
  });

  it("lista con búsqueda por número y avisa si hay más páginas", async () => {
    for (let i = 0; i < 3; i++) await emit();
    const page = await api.request("GET", `${base}/cpe?limit=2`);
    expect(page.json).toMatchObject({ limit: 2, offset: 0, hasMore: true });
    expect(page.json.data).toHaveLength(2);
    expect((await api.request("GET", `${base}/cpe?limit=2&offset=2`)).json).toMatchObject({ hasMore: false });
    const found = await api.request("GET", `${base}/cpe?fullNumber=f001-2`);
    expect(found.json.data.map((d: any) => d.fullNumber)).toEqual(["F001-00000002"]);
    expect((await api.request("GET", `${base}/cpe?fullNumber=F001`)).status).toBe(400);
  });

  it("la fuente de la nota exige permiso para emitir y no cruza empresas", async () => {
    const invoice = await emit();
    const viewer = await api.createUser("consulta@aysunat.test");
    const companyId = base.split("/").pop()!;
    await api.request("POST", `${base}/members`, { email: viewer.email, role: "VIEWER" });
    expect((await api.as(viewer).request("GET", `${base}/cpe/${invoice.cpeId}/credit-note-source`)).status).toBe(403);
    expect((await api.as(viewer).request("GET", `${base}/cpe/${invoice.cpeId}`)).status).toBe(200);

    const other = (await api.request("POST", "/api/companies", companyBody({ ruc: "20123456786" }))).json.id;
    expect(other).not.toBe(companyId);
    expect((await api.request("GET", `/api/companies/${other}/cpe/${invoice.cpeId}/credit-note-source`)).status).toBe(404);
  });
});

describe("API: notas de crédito simultáneas del mismo comprobante", () => {
  let api: ApiTestClient;
  let base: string;
  beforeEach(async () => {
    const services = createApiServices(createPersistence({ allowMemory: true }), {});
    // Emisión lenta, como con firma y envío reales: así las dos solicitudes se solapan.
    const emitDocument = services.emission.emitDocument.bind(services.emission);
    services.emission.emitDocument = (async (...args: Parameters<typeof emitDocument>) => {
      await new Promise((done) => setTimeout(done, 150));
      return emitDocument(...args);
    }) as typeof emitDocument;
    api = await startApi({ services });
    base = `/api/companies/${(await api.request("POST", "/api/companies", companyBody())).json.id}`;
  });
  afterEach(async () => api.close());

  it("de dos anulaciones enviadas a la vez solo una pasa el control de saldo", async () => {
    const invoice = (await api.request("POST", `${base}/cpe`, invoiceBody())).json;
    const src = (await api.request("GET", `${base}/cpe/${invoice.cpeId}/credit-note-source`)).json;
    const [a, b] = await Promise.all([api.request("POST", `${base}/cpe`, noteBody(src)), api.request("POST", `${base}/cpe`, noteBody(src))]);
    expect([a.status, b.status].sort()).toEqual([201, 422]);
    const after = (await api.request("GET", `${base}/cpe/${invoice.cpeId}/credit-note-source`)).json;
    expect(after.creditNotes).toHaveLength(1);
    expect(after.remainingTotal).toBe("0.00");
  });
});
