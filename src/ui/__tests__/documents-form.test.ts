import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { createTestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { createApiServices } from "../../api/app-services.js";
import { ApiTestClient, companyBody, invoiceBody, startApi } from "../../api/__tests__/api-test-client.js";

let f: any;
beforeAll(async () => {
  f = await import(pathToFileURL(resolve(import.meta.dirname, "../app/documents-form.js")).href);
});

describe("rutas de Comprobantes", () => {
  it("el detalle y la nota de crédito se resuelven dentro de Comprobantes", async () => {
    const nav = await import(pathToFileURL(resolve(import.meta.dirname, "../app/navigation.js")).href);
    const router = await import(pathToFileURL(resolve(import.meta.dirname, "../app/router.js")).href);
    expect(nav.findNavItem("ventas/comprobantes")).toMatchObject({ item: { id: "comprobantes" }, rest: "" });
    expect(nav.findNavItem("ventas/comprobantes/cpe_1797_ab12/nota-credito")).toMatchObject({ item: { id: "comprobantes" }, rest: "cpe_1797_ab12/nota-credito" });
    expect(nav.findNavItem("ventas/emitir/otra")).toBeNull();
    expect(router.parseHash("#/e/abc/ventas/comprobantes/cpe_1797_ab12")).toEqual({ name: "company", companyId: "abc", path: "ventas/comprobantes/cpe_1797_ab12" });
    expect(router.parseHash("#/e/abc/ventas/comprobantes/CPE_1")).toEqual({ name: "unknown" });
  });
});

describe("lista de comprobantes", () => {
  it("arma el mes completo, incluido febrero bisiesto", () => {
    expect(f.monthRange("2028-02")).toEqual({ startDate: "2028-02-01", endDate: "2028-02-29" });
    expect(f.monthRange("2026-12")).toEqual({ startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(f.monthRange("")).toBeNull();
    expect(f.monthRange("2026-13")).toBeNull();
  });

  it("distingue número de comprobante y documento del cliente", () => {
    expect(f.parseSearch(" f001 - 25 ")).toEqual({ fullNumber: "F001-00000025" });
    expect(f.parseSearch("20123456789")).toEqual({ clientDocNumber: "20123456789" });
    expect(f.parseSearch("ab12345")).toEqual({ clientDocNumber: "AB12345" });
    expect(f.parseSearch("Juan Pérez").error).toMatch(/Busca por número/);
    expect(f.parseSearch("")).toEqual({});
  });

  it("con un número busca en todos los meses; con cliente respeta el mes", () => {
    const byNumber = new URLSearchParams(f.listQuery({ period: "2026-12", cpeType: "01", status: "", search: "F001-7" }, 0));
    expect(Object.fromEntries(byNumber)).toEqual({ fullNumber: "F001-00000007", cpeType: "01", limit: "25" });
    const byClient = new URLSearchParams(f.listQuery({ period: "2026-12", cpeType: "", status: "ACEPTADO", search: "10456789012" }, 50));
    expect(Object.fromEntries(byClient)).toEqual({ startDate: "2026-12-01", endDate: "2026-12-31", clientDocNumber: "10456789012", status: "ACEPTADO", limit: "25", offset: "50" });
    const allMonths = new URLSearchParams(f.listQuery({ period: "", cpeType: "", status: "", search: "" }));
    expect(Object.fromEntries(allMonths)).toEqual({ limit: "25" });
  });

  it("ofrece archivos solo si el comprobante está firmado y la CDR solo si SUNAT respondió", () => {
    expect(f.availableFiles({ xmlHash: null })).toEqual([]);
    expect(f.availableFiles({ xmlHash: "abc" }).map((file: any) => file.kind)).toEqual(["pdf", "ticket", "xml", "zip"]);
    expect(f.availableFiles({ xmlHash: "abc", cdrReceivedAt: "2026-12-20T10:00:00Z" }).map((file: any) => file.kind)).toContain("cdr");
    expect(f.fileName("F001-00000001", "cdr")).toBe("R-F001-00000001.xml");
  });

  it("lee la referencia de una nota de crédito", () => {
    const note = { rawPayload: { creditNoteInfo: { modifiedDocType: "01", modifiedDocSeries: "f001", modifiedDocCorrelative: 12, discrepancyCode: "07", discrepancyReason: "DEVOLUCION" } } };
    expect(f.modifiedReference(note)).toEqual({ cpeType: "01", fullNumber: "F001-00000012", code: "07", reason: "DEVOLUCION" });
    expect(f.modifiedReference({ rawPayload: {} })).toBeNull();
  });

  it("todos los estados guardados tienen etiqueta", () => {
    for (const status of ["BORRADOR", "CALCULADO", "FIRMADO_XML", "ENVIADO_SUNAT", "ACEPTADO", "ACEPTADO_CON_OBSERVACIONES", "RECHAZADO", "DE_BAJA"]) {
      expect(f.DOC_STATUS_LABELS[status], status).toBeTruthy();
    }
  });
});

const fakeSource = (over: any = {}) => ({
  document: { cpeType: "01", fullNumber: "F001-00000003", issueDate: "2026-12-01", currency: "PEN", totalPagar: "236.00" },
  client: { docType: "6", docNumber: "20123456789", name: "CLIENTE SAC" },
  seriesPrefix: "F",
  lines: [
    { lineNumber: 1, description: "A", quantity: "2.0000", unitPrice: "100", affectationType: "10", original: { quantity: "2.0000", baseAmount: "200.00", totalAmount: "236.00", isGratuitous: false } },
    { lineNumber: 2, description: "Regalo", quantity: "1.0000", unitPrice: "5", affectationType: "15", original: { quantity: "1.0000", baseAmount: "5.00", totalAmount: "0.00", isGratuitous: true } },
  ],
  creditedTotal: "0.00",
  remainingTotal: "236.00",
  globalDiscountAmount: undefined,
  blockers: [],
  ...over,
});

describe("formulario de nota de crédito", () => {
  it("con saldo ya acreditado no ofrece anulación ni devolución total; el 02 es solo para facturas", () => {
    expect(f.reasonsFor(fakeSource()).map((r: any) => r.code)).toEqual(["01", "02", "06", "07", "09"]);
    expect(f.reasonsFor(fakeSource({ creditedTotal: "10.00" })).map((r: any) => r.code)).toEqual(["07", "09"]);
    const boleta = fakeSource({ document: { ...fakeSource().document, cpeType: "03" }, seriesPrefix: "B" });
    expect(f.reasonsFor(boleta).map((r: any) => r.code)).not.toContain("02");
  });

  it("filtra las series de nota por la letra del comprobante", () => {
    const series = [
      { cpeType: "07", series: "FC01", isActive: true }, { cpeType: "07", series: "BC01", isActive: true },
      { cpeType: "07", series: "FC02", isActive: false }, { cpeType: "01", series: "F001", isActive: true },
    ];
    expect(f.creditNoteSeries(series, "F")).toEqual(["FC01"]);
    expect(f.creditNoteSeries(series, "B")).toEqual(["BC01"]);
  });

  it("valida cantidades, rebajas, serie, motivo y fecha", () => {
    const source = fakeSource();
    const form = { ...f.emptyCreditNoteForm(source, { series: "FC01", today: "2026-12-10" }), code: "07" };
    expect(f.validateCreditNoteForm(form, source, { knownSeries: ["FC01"] }).lines).toMatch(/al menos una línea/);
    form.lines[0] = { selected: true, quantity: "3", amount: "" };
    expect(f.validateCreditNoteForm(form, source, { knownSeries: ["FC01"] })["lines.0.quantity"]).toMatch(/Máximo 2/);
    form.lines[0].quantity = "1,5";
    expect(f.validateCreditNoteForm(form, source, { knownSeries: ["FC01"] })).toEqual({});

    const value = { ...form, code: "09", lines: [{ selected: true, quantity: "2", amount: "250" }, { selected: false, quantity: "1", amount: "" }] };
    expect(f.validateCreditNoteForm(value, source, { knownSeries: ["FC01"] })["lines.0.amount"]).toMatch(/Máximo 200.00/);
    value.lines[0].amount = "10.555";
    expect(f.validateCreditNoteForm(value, source, { knownSeries: ["FC01"] })["lines.0.amount"]).toMatch(/2 decimales/);
    expect(f.lineSelectable("value", source.lines[1])).toBe(false);

    const bad = { ...form, series: "", reason: " ", issueDate: "2026-11-30" };
    const errors = f.validateCreditNoteForm(bad, source, { knownSeries: [] });
    expect(errors.series).toMatch(/FC01/);
    expect(errors.reason).toBeTruthy();
    expect(errors.issueDate).toMatch(/anterior/);
  });

  it("la rebaja de valor conserva la cantidad y reparte el importe por unidad", () => {
    const source = fakeSource({ lines: [{ ...fakeSource().lines[0], quantity: "3.0000", original: { ...fakeSource().lines[0].original, quantity: "3.0000" } }] });
    const form = { ...f.emptyCreditNoteForm(source, { series: "FC01" }), code: "09", reason: "REBAJA" };
    form.lines[0] = { selected: true, quantity: "3", amount: "10" };
    const body = f.creditNoteBody(form, source);
    expect(body.items).toEqual([expect.objectContaining({ quantity: "3.0000", unitPrice: "3.3333333333" })]);
    expect(body.creditNoteInfo).toEqual({ discrepancyCode: "09", discrepancyReason: "REBAJA", modifiedDocType: "01", modifiedDocSeries: "F001", modifiedDocCorrelative: 3 });
  });
});

const adminUrl = process.env.TEST_DATABASE_URL;
const backends = [
  { name: "memoria", enabled: true, setup: async () => ({ make: (): Persistence => createPersistence({ allowMemory: true }), reset: async () => undefined, teardown: async () => undefined }) },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    setup: async () => {
      const db = await createTestDatabase(adminUrl!);
      return { make: (): Persistence => createPersistence({ pool: db.pool }), reset: () => truncateAll(db.pool), teardown: () => db.drop() };
    },
  },
];

for (const backend of backends) describe.skipIf(!backend.enabled)(`nota de crédito armada por la pantalla, emitida contra la API (${backend.name})`, () => {
  let env: Awaited<ReturnType<(typeof backends)[number]["setup"]>>;
  let api: ApiTestClient;
  let base: string;
  beforeAll(async () => { env = await backend.setup(); });
  afterAll(async () => { await env?.teardown(); });
  beforeEach(async () => {
    await env.reset();
    api = await startApi({ services: createApiServices(env.make(), {}) });
    base = `/api/companies/${(await api.request("POST", "/api/companies", companyBody())).json.id}`;
  });
  afterEach(async () => api.close());

  async function original(items: unknown[]) {
    const response = await api.request("POST", `${base}/cpe`, invoiceBody({ items }));
    expect(response.status, JSON.stringify(response.json)).toBe(201);
    const source = (await api.request("GET", `${base}/cpe/${response.json.cpeId}/credit-note-source`)).json;
    return { invoice: response.json, source };
  }
  const formFor = (source: any, over: any) => ({ ...f.emptyCreditNoteForm(source, { series: "FC01", today: source.document.issueDate }), ...over });

  it("anulación: repite el comprobante con sus mismos importes", async () => {
    const { invoice, source } = await original([
      { description: "Con IGV", quantity: "3", unitPrice: "10.00", priceIncludesIgv: true, affectationType: "10", discountAmount: "1.00" },
      { description: "Exonerado", quantity: "1", unitPrice: "50", priceIncludesIgv: false, affectationType: "20" },
      { description: "Regalo", quantity: "1", unitPrice: "8", priceIncludesIgv: false, affectationType: "15" },
    ]);
    const body = f.creditNoteBody(formFor(source, { code: "01" }), source);
    const preview = await api.request("POST", `${base}/cpe/preview`, body);
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    for (const key of ["operacionesGravadas", "operacionesExoneradas", "operacionesGratuitas", "totalDescuentos", "montoIgv", "totalPagar"]) {
      expect(preview.json.totals[key], key).toBe(invoice.totals[key]);
    }
    expect((await api.request("POST", `${base}/cpe`, body)).status).toBe(201);
  });

  it("devolución parcial y luego rebaja: el saldo baja y no deja pasar más del total", async () => {
    const { source } = await original([
      { description: "Caja", quantity: "4", unitPrice: "118", priceIncludesIgv: true, affectationType: "10", discountAmount: "20.00" },
      { description: "Servicio", quantity: "1", unitPrice: "100", priceIncludesIgv: false, affectationType: "10" },
    ]);
    expect(source.document.totalPagar).toBe("566.40");
    const devolucion = formFor(source, { code: "07", reason: "DEVOLUCION DE 1 CAJA", lines: [{ selected: true, quantity: "1", amount: "" }, { selected: false, quantity: "1", amount: "" }] });
    expect(f.validateCreditNoteForm(devolucion, source, { knownSeries: ["FC01"] })).toEqual({});
    const first = await api.request("POST", `${base}/cpe`, f.creditNoteBody(devolucion, source));
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    // 1 de 4 cajas: base (400 - 20) / 4 = 95.00, IGV 17.10
    expect(first.json.totals.totalPagar).toBe("112.10");

    const after = (await api.request("GET", `${base}/cpe/${source.document.id}/credit-note-source`)).json;
    expect(after.remainingTotal).toBe("454.30");
    expect(f.reasonsFor(after).map((r: any) => r.code)).toEqual(["07", "09"]);

    const rebaja = formFor(after, { code: "09", reason: "DESCUENTO POSTERIOR", lines: [{ selected: false, quantity: "4", amount: "" }, { selected: true, quantity: "1", amount: "10" }] });
    const second = await api.request("POST", `${base}/cpe`, f.creditNoteBody(rebaja, after));
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(second.json.totals).toMatchObject({ operacionesGravadas: "10.00", montoIgv: "1.80", totalPagar: "11.80" });

    const all = (await api.request("GET", `${base}/cpe/${source.document.id}/credit-note-source`)).json;
    const tooMuch = formFor(all, { code: "09", reason: "OTRA", lines: [{ selected: true, quantity: "4", amount: "380" }, { selected: true, quantity: "1", amount: "100" }] });
    const rejected = await api.request("POST", `${base}/cpe/preview`, f.creditNoteBody(tooMuch, all));
    expect(rejected.status).toBe(422);
  });
});
