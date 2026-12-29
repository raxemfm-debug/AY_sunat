import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPersistence, type Persistence } from "../../database/persistence.js";
import { createTestDatabase, TestDatabase, truncateAll } from "../../database/__tests__/helpers/pg-test-database.js";
import { generateSelfSignedCertificate } from "../../modules/signing/certificate.service.js";
import { FakeSunat } from "../../modules/sunat-batch/__tests__/fake-sunat.js";
import { ReportsService } from "../../modules/reports/reports.service.js";
import { createApiServices, type ApiServices } from "../app-services.js";
import { ApiTestClient, companyBody, entryBody, invoiceBody, purchaseBody, startApi } from "./api-test-client.js";

/**
 * Reportes del período y descargas: contenido de los registros, formatos CSV/ZIP/PDF,
 * permisos por rol y aislamiento entre empresas. En memoria y, si hay TEST_DATABASE_URL, en PostgreSQL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const NOW = Date.parse("2026-12-05T15:00:00Z");
const PERIOD = "2026-12";
const CERT = generateSelfSignedCertificate("SERVIDOR PRUEBA").certData;

const invoice = (over: Record<string, unknown> = {}) => invoiceBody({ issueDate: "2026-12-03", ...over });
const boleta = (over: Record<string, unknown> = {}) =>
  invoiceBody({
    cpeType: "03",
    series: "B001",
    issueDate: "2026-12-04",
    client: { docType: "1", docNumber: "45678912", name: "MARIA PEREZ" },
    items: [{ code: "P1", description: "Producto", quantity: "1", unitPrice: "118.00", priceIncludesIgv: true, affectationType: "10" }],
    ...over,
  });
const creditNote = () =>
  invoice({
    cpeType: "07",
    series: "FC01",
    issueDate: "2026-12-04",
    creditNoteInfo: { discrepancyCode: "07", discrepancyReason: "Devolución parcial", modifiedDocType: "01", modifiedDocSeries: "F001", modifiedDocCorrelative: 1 },
    items: [{ code: "SERV-001", description: "Devolución", quantity: "1", unitPrice: "590.00", priceIncludesIgv: true, affectationType: "10" }],
  });

interface Backend {
  name: string;
  enabled: boolean;
  setup(): Promise<{ make(): Persistence; reset(): Promise<void>; teardown(): Promise<void> }>;
}
const backends: Backend[] = [
  { name: "memoria", enabled: true, async setup() { return { make: () => createPersistence({ allowMemory: true }), reset: async () => undefined, teardown: async () => undefined }; } },
  {
    name: "PostgreSQL",
    enabled: Boolean(adminUrl),
    async setup() {
      const db: TestDatabase = await createTestDatabase(adminUrl!);
      return { make: () => createPersistence({ pool: db.pool }), reset: () => truncateAll(db.pool), teardown: () => db.drop() };
    },
  },
];

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`Reportes y descargas (${backend.name})`, () => {
    let env: Awaited<ReturnType<Backend["setup"]>>;
    let api: ApiTestClient;
    let services: ApiServices;
    let persistence: Persistence;
    let sunat: FakeSunat;
    let companyId: string;
    const C = (path: string) => `/api/companies/${companyId}${path}`;

    async function emit(body: Record<string, unknown>, sendToSunat = true) {
      const res = await api.request("POST", C("/cpe"), { ...body, options: { sendToSunat } });
      expect(res.status, JSON.stringify(res.json)).toBe(201);
      return res.json as { cpeId: string; status: string };
    }

    beforeAll(async () => { env = await backend.setup(); });
    afterAll(async () => { await api?.close(); await env?.teardown(); });

    beforeEach(async () => {
      await api?.close();
      await env.reset();
      sunat = new FakeSunat();
      persistence = env.make();
      services = createApiServices(persistence, { sunatSendEnabled: true, sunatFetch: sunat.fetch, certificate: CERT }, {}, { now: () => new Date(NOW) });
      api = await startApi({ services });
      const company = await api.request("POST", "/api/companies", companyBody());
      companyId = company.json.id;
    });

    it("registro de ventas: la nota de crédito resta, los borradores no cuentan y el CSV abre en Excel", async () => {
      await emit(invoice()); // 2000 + 360
      await emit(creditNote()); // -500 - 90
      await emit(boleta(), false); // firmada, sin enviar: pendiente
      const res = await api.request("GET", C(`/reports/sales?period=${PERIOD}`));
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.rows).toHaveLength(3);
      expect(res.json.totals).toMatchObject({ documents: 3, taxableBase: "1600.00", igv: "288.00", total: "1888.00" });
      expect(res.json.pendingSunat).toBe(1);
      const nc = res.json.rows.find((r: any) => r.cpeType === "07");
      expect(nc).toMatchObject({ total: "-590.00", modified: { cpeType: "01", series: "F001", issueDate: "2026-12-03" } });
      expect(res.json.warnings.join(" ")).toMatch(/sin respuesta/i);

      const csv = await api.download(C(`/reports/sales?period=${PERIOD}&format=csv`));
      expect(csv.status).toBe(200);
      expect(csv.headers.get("content-type")).toContain("text/csv");
      expect(csv.headers.get("content-disposition")).toContain(`attachment; filename="10445533811-ventas-${PERIOD}.csv"`);
      const text = csv.body.toString("utf8");
      expect(text.charCodeAt(0)).toBe(0xfeff);
      expect(text.split("\r\n").filter(Boolean)).toHaveLength(4);

      const rvie = await api.download(C(`/reports/sales?period=${PERIOD}&format=rvie`));
      expect(rvie.status).toBe(200);
      expect(rvie.headers.get("content-type")).toBe("application/zip");
      const zip = await JSZip.loadAsync(rvie.body);
      const [name] = Object.keys(zip.files);
      expect(name).toMatch(/^LE10445533811202612/);
      const rvieLines = (await zip.file(name)!.async("string")).trim().split(/\r?\n/);
      expect(rvieLines).toHaveLength(3);
      for (const line of rvieLines) expect(line.split("|")).toHaveLength(33);
      expect((await api.request("GET", C(`/reports/sales?period=${PERIOD}&format=rvie&rceFields=37`))).status).toBe(400);
    });

    it("un nombre de cliente con fórmula no se ejecuta al abrir el CSV", async () => {
      await emit(invoice({ client: { docType: "6", docNumber: "20123456789", name: "=HYPERLINK(\"http://x\")" } }));
      const csv = (await api.download(C(`/reports/sales?period=${PERIOD}&format=csv`))).body.toString("utf8");
      expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    });

    it("registro de compras con totales en soles y archivo RCE", async () => {
      expect((await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: PERIOD, issueDate: "2026-12-02" }))).status).toBe(201);
      expect((await api.request("POST", C("/purchases"), purchaseBody({
        accountingPeriod: PERIOD, issueDate: "2026-12-02", correlative: 99, currency: "USD", exchangeRate: "3.750",
        items: [{ description: "Licencia", quantity: 1, unitValue: 100, taxDestination: "GRAVADO_EXCLUSIVO" }],
      }))).status).toBe(201);
      const res = await api.request("GET", C(`/reports/purchases?period=${PERIOD}`));
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      // 1180 + 118 × 3,75 = 1622,50 ; crédito 180 + 18 × 3,75 = 247,50
      expect(res.json.totals).toMatchObject({ documents: 2, total: "1622.50", creditoFiscal: "247.50" });

      const rce = await api.download(C(`/reports/purchases?period=${PERIOD}&format=rce`));
      expect(rce.status).toBe(200);
      expect(rce.headers.get("content-disposition")).toMatch(/filename="LE10445533811202612.*\.zip"/);
      const rceLine = async (query: string) => {
        const res = await api.download(C(`/reports/purchases?period=${PERIOD}&format=rce${query}`));
        expect(res.status).toBe(200);
        const zip = await JSZip.loadAsync(res.body);
        const [name] = Object.keys(zip.files);
        return (await zip.file(name)!.async("string")).trim().split(/\r?\n/)[0];
      };
      expect((await rceLine("")).split("|")).toHaveLength(41);
      expect((await rceLine("&rceFields=37")).split("|")).toHaveLength(37);
      const trailing = await rceLine("&rceFields=37&trailingSeparator=true");
      expect(trailing.endsWith("|")).toBe(true);
      expect(trailing.split("|")).toHaveLength(38);
      expect((await api.request("GET", C(`/reports/purchases?period=${PERIOD}&format=rce&rceFields=40`))).status).toBe(400);
      expect((await api.request("GET", C(`/reports/purchases?period=${PERIOD}&format=rce&trailingSeparator=si`))).status).toBe(400);
      const csv = await api.download(C(`/reports/purchases?period=${PERIOD}&format=csv`));
      expect(csv.body.toString("utf8")).toContain("PROVEEDOR CENTRAL S.A.C.");
    });

    describe("revisión del TXT de SIRE", () => {
      it("RVIE: muestra cada línea con sus 33 campos, igual que el archivo", async () => {
        await emit(invoice());
        await emit(creditNote());
        await emit(boleta(), false);
        const res = await api.request("GET", C(`/reports/sire?book=rvie&period=${PERIOD}`));
        expect(res.status, JSON.stringify(res.json)).toBe(200);
        const p = res.json;
        expect(p).toMatchObject({ book: "rvie", bookCode: "140400", period: PERIOD, hasInformation: true, lineCount: 3, fieldCount: 33, pendingSunat: 1, truncated: false });
        expect(p.fieldLabels).toHaveLength(33);
        expect(p.fileName).toMatch(/^LE10445533811202612.*140400.*\.txt$/);
        expect(p.zipFileName).toBe(p.fileName.replace(/\.txt$/, ".zip"));
        expect(p.totals).toMatchObject({ documents: 3, total: "1888.00" });
        expect(p.serverDefaults).toEqual({ trailingSeparator: false, rceFieldCount: 41 });
        expect(p.warnings.join(" ")).toMatch(/sin respuesta/i);
        for (const line of p.lines) {
          expect(line.fields).toHaveLength(33);
          expect(line.raw).toBe(line.fields.join("|"));
        }
        const nc = p.lines.find((l: any) => l.docType === "07");
        expect(nc).toMatchObject({ ref: "FC01-00000001", total: "-590.00" });
        expect(nc.fields[25]).toBe("-590.00"); // campo 26: total
        expect(nc.fields.slice(29, 32)).toEqual(["01", "F001", "00000001"]); // campos 30 a 32

        // Lo mismo que lleva el ZIP.
        const zip = await JSZip.loadAsync((await api.download(C(`/reports/sales?period=${PERIOD}&format=rvie`))).body);
        const [name] = Object.keys(zip.files);
        expect(name).toBe(p.fileName);
        expect((await zip.file(name)!.async("string")).trim().split(/\r?\n/)).toEqual(p.lines.map((l: any) => l.raw));
      });

      it("RCE: 37 o 41 campos y palote final según lo pedido; las excluidas no van", async () => {
        expect((await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: PERIOD, issueDate: "2026-12-02" }))).status).toBe(201);
        const second = await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: PERIOD, issueDate: "2026-12-02", correlative: 77 }));
        expect(second.status).toBe(201);
        expect((await api.request("PATCH", C(`/purchases/${second.json.car}/sire-status`), { status: "EXCLUIDO" })).status).toBe(200);

        const base = await api.request("GET", C(`/reports/sire?book=rce&period=${PERIOD}`));
        expect(base.status, JSON.stringify(base.json)).toBe(200);
        expect(base.json).toMatchObject({ book: "rce", bookCode: "080400", lineCount: 1, fieldCount: 41, left: { count: 1 } });
        expect(base.json.lines[0].fields).toHaveLength(41);
        expect(base.json.lines[0]).toMatchObject({ counterpartName: "PROVEEDOR CENTRAL S.A.C.", state: "PROPUESTA_PENDIENTE" });

        const short = await api.request("GET", C(`/reports/sire?book=rce&period=${PERIOD}&rceFields=37&trailingSeparator=true`));
        expect(short.json).toMatchObject({ fieldCount: 37, txtOptions: { trailingSeparator: true, rceFieldCount: 37 } });
        expect(short.json.fieldLabels).toHaveLength(37);
        const line = short.json.lines[0];
        expect(line.fields).toHaveLength(37);
        expect(line.raw).toBe(`${line.fields.join("|")}|`);
      });

      it("período sin comprobantes: archivo con indicador 0 y sin líneas", async () => {
        const res = await api.request("GET", C(`/reports/sire?book=rce&period=2026-11`));
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ hasInformation: false, lineCount: 0, lines: [] });
        expect(res.json.fileName).toMatch(/^LE10445533811202611.*080400.*\.txt$/);
      });

      it("valida libro, período y ajustes", async () => {
        for (const query of ["book=lmv&period=2026-12", "period=2026-12", "book=rce&period=2026-13", "book=rvie&period=2026-12&rceFields=37", "book=rce&period=2026-12&rceFields=40", "book=rce&period=2026-12&trailingSeparator=si"]) {
          const res = await api.request("GET", C(`/reports/sire?${query}`));
          expect(res.status, query).toBe(400);
        }
      });

      it("cada libro exige el permiso de su registro", async () => {
        const billing = await api.createUser("caja-sire@aysunat.test");
        await api.request("POST", C("/members"), { email: billing.email, role: "BILLING" });
        expect((await api.as(billing).request("GET", C(`/reports/sire?book=rvie&period=${PERIOD}`))).status).toBe(200);
        expect((await api.as(billing).request("GET", C(`/reports/sire?book=rce&period=${PERIOD}`))).status).toBe(403);
        const outsider = await api.createUser("ajeno-sire@aysunat.test");
        const res = await api.as(outsider).request("GET", C(`/reports/sire?book=rce&period=${PERIOD}`));
        expect(res.status).toBe(404);
        expect(res.json.error.code).toBe("COMPANY_NOT_FOUND");
      });
    });

    it("descarga XML, ZIP, CDR, PDF y ticket de un comprobante", async () => {
      const { cpeId } = await emit(invoice());
      const xml = await api.download(C(`/cpe/${cpeId}/files/xml`));
      expect(xml.status).toBe(200);
      expect(xml.headers.get("content-disposition")).toContain('filename="10445533811-01-F001-1.xml"');
      expect(xml.body.toString("utf8")).toMatch(/<(\w+:)?Signature[ >]/);
      expect(xml.headers.get("x-content-type-options")).toBe("nosniff");

      const zipped = await JSZip.loadAsync((await api.download(C(`/cpe/${cpeId}/files/zip`))).body);
      expect(Object.keys(zipped.files)).toEqual(["10445533811-01-F001-1.xml"]);

      const cdr = await api.download(C(`/cpe/${cpeId}/files/cdr`));
      expect(cdr.status).toBe(200);
      expect(cdr.headers.get("content-disposition")).toContain('filename="R-10445533811-01-F001-1.xml"');
      expect(cdr.body.toString("utf8")).toContain("ApplicationResponse");

      for (const kind of ["pdf", "ticket"]) {
        const pdf = await api.download(C(`/cpe/${cpeId}/files/${kind}`));
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get("content-type")).toBe("application/pdf");
        expect(pdf.body.subarray(0, 5).toString()).toBe("%PDF-");
      }
      const inline = await api.download(C(`/cpe/${cpeId}/files/pdf?inline=true`));
      expect(inline.headers.get("content-disposition")).toMatch(/^inline;/);
    });

    it("explica cuándo un archivo no está disponible y valida el tipo pedido", async () => {
      const { cpeId } = await emit(boleta(), false);
      const cdr = await api.download(C(`/cpe/${cpeId}/files/cdr`));
      expect(cdr.status).toBe(404);
      expect(cdr.json.error.code).toBe("CDR_NOT_AVAILABLE");
      const bad = await api.download(C(`/cpe/${cpeId}/files/exe`));
      expect(bad.status).toBe(400);
      const missing = await api.download(C(`/cpe/00000000-0000-4000-8000-000000000000/files/xml`));
      expect(missing.status).toBe(404);
      expect(missing.json.error.code).toBe("CPE_NOT_FOUND");
    });

    it("ZIP del período con XML, CDR e índice", async () => {
      await emit(invoice());
      await emit(boleta(), false);
      const res = await api.download(C(`/reports/cpe-archive?period=${PERIOD}`));
      expect(res.status).toBe(200);
      const zip = await JSZip.loadAsync(res.body);
      const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
      expect(names).toEqual(["cdr/R-10445533811-01-F001-1.xml", "indice.csv", "xml/10445533811-01-F001-1.xml", "xml/10445533811-03-B001-1.xml"]);
      const index = await zip.file("indice.csv")!.async("string");
      expect(index).toContain("B001-00000001");
      expect((await api.download(C(`/reports/cpe-archive?period=${PERIOD}&include=xml,doc`))).status).toBe(400);
      const withPdf = await JSZip.loadAsync((await api.download(C(`/reports/cpe-archive?period=${PERIOD}&include=pdf`))).body);
      expect(Object.keys(withPdf.files).filter((n) => n.startsWith("pdf/") && !withPdf.files[n].dir)).toHaveLength(2);
    });

    it("rechaza un ZIP del período que supera el máximo", async () => {
      await emit(invoice());
      await emit(boleta(), false);
      const company = (await services.companies.findById(companyId))!;
      const limited = new ReportsService({
        cpe: persistence.cpe, artifacts: persistence.cpeArtifacts, batches: persistence.sunatBatches, jobs: persistence.sunatJobs,
        purchases: services.purchases, accounting: services.accounting,
      }, { archiveMaxDocuments: 1, archiveMaxPdfDocuments: 1 });
      await expect(limited.periodArchive(company, PERIOD, new Set(["xml"]))).rejects.toMatchObject({ code: "ARCHIVE_TOO_LARGE" });
    });

    it("descarga el XML del resumen diario", async () => {
      await emit(boleta(), false);
      const created = await api.request("POST", C("/sunat/daily-summaries"), { referenceDate: "2026-12-04" });
      expect(created.status, JSON.stringify(created.json)).toBe(201);
      const xml = await api.download(C(`/sunat/batches/${created.json.id}/files/xml`));
      expect(xml.status).toBe(200);
      expect(xml.body.toString("utf8")).toContain("SummaryDocuments");
      const cdr = await api.download(C(`/sunat/batches/${created.json.id}/files/cdr`));
      expect(cdr.json.error.code).toBe("CDR_NOT_AVAILABLE");
    });

    it("preliquidación 621 desde lo emitido y lo comprado", async () => {
      await emit(invoice());
      await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: PERIOD, issueDate: "2026-12-02" }));
      const res = await api.request("GET", C(`/reports/pdt621?period=${PERIOD}&accumulatedNetRevenueBeforePeriod=50000`));
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json).toMatchObject({ isPreliminary: true, accumulatedSource: "INFORMADO" });
      expect(res.json.igv).toMatchObject({ debitoFiscal: "360.00", creditoFiscal: "180.00" });
      const computed = await api.request("GET", C(`/reports/pdt621?period=${PERIOD}`));
      expect(computed.json.accumulatedSource).toBe("CALCULADO");
      expect((await api.request("GET", C(`/reports/pdt621?period=${PERIOD}&igvRetentions=-5`))).status).toBe(400);
      const csv = await api.download(C(`/reports/pdt621?period=${PERIOD}&format=csv`));
      expect(csv.body.toString("utf8")).toContain("Casilla,Importe");
    });

    it("libros contables en CSV", async () => {
      const entry = await api.request("POST", C("/journal-entries"), entryBody({ accountingPeriod: PERIOD, entryDate: "2026-12-05" }));
      expect(entry.status, JSON.stringify(entry.json)).toBe(201);
      const journal = (await api.download(C(`/reports/journal?period=${PERIOD}`))).body.toString("utf8");
      expect(journal.split("\r\n").filter(Boolean)).toHaveLength(4);
      expect(journal).toContain("1180.00");
      const ledger = await api.download(C(`/reports/general-ledger?period=${PERIOD}`));
      expect(ledger.status).toBe(200);
      const balance = (await api.download(C(`/reports/trial-balance?period=${PERIOD}`))).body.toString("utf8");
      expect(balance).toMatch(/TOTALES,1180\.00,1180\.00/);
    });

    it("resumen del período", async () => {
      await emit(invoice());
      await api.request("POST", C("/purchases"), purchaseBody({ accountingPeriod: PERIOD, issueDate: "2026-12-02" }));
      const res = await api.request("GET", C(`/reports/dashboard?period=${PERIOD}`));
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.sales.data).toMatchObject({ documents: 1, igv: "360.00", byStatus: { ACEPTADO: 1 } });
      // Mismo cálculo que la preliquidación 621 (casillas 140 y 184).
      expect(res.json.igvEstimate.data).toEqual({ debito: "360.00", credito: "180.00", prorrata: "1.0000", resultado: "180.00", casilla140: "180.00", casilla184: "180.00" });
      expect(res.json.accounting.data.status).toBe("OPEN");
    });

    describe("permisos y aislamiento", () => {
      it("otra empresa no puede descargar ni listar archivos ajenos", async () => {
        const { cpeId } = await emit(invoice());
        const outsider = await api.createUser("otro@aysunat.test");
        const own = await api.as(outsider).request("POST", "/api/companies", companyBody({ ruc: "20100066603", legalName: "OTRA SAC" }));
        expect(own.status, JSON.stringify(own.json)).toBe(201);
        const other = (path: string) => `/api/companies/${own.json.id}${path}`;
        // Con su propia empresa en la ruta, el comprobante ajeno no existe.
        for (const kind of ["xml", "cdr", "pdf"]) {
          const res = await api.as(outsider).download(other(`/cpe/${cpeId}/files/${kind}`));
          expect(res.status).toBe(404);
          expect(res.json.error.code).toBe("CPE_NOT_FOUND");
        }
        // Con la empresa ajena en la ruta, la empresa no existe para él.
        for (const path of [`/cpe/${cpeId}/files/xml`, `/reports/sales?period=${PERIOD}`, `/reports/cpe-archive?period=${PERIOD}`, `/reports/dashboard?period=${PERIOD}`]) {
          const res = await api.as(outsider).download(C(path));
          expect(res.status, path).toBe(404);
          expect(res.json.error.code).toBe("COMPANY_NOT_FOUND");
        }
        const theirs = await api.as(outsider).request("GET", other(`/reports/sales?period=${PERIOD}`));
        expect(theirs.json.rows).toEqual([]);
        expect((await api.as(null).download(C(`/cpe/${cpeId}/files/xml`))).status).toBe(401);
      });

      it("cada rol ve solo los reportes de su área", async () => {
        await emit(invoice());
        const billing = await api.createUser("caja@aysunat.test");
        await api.request("POST", C("/members"), { email: billing.email, role: "BILLING" });
        const viewer = await api.createUser("lector@aysunat.test");
        await api.request("POST", C("/members"), { email: viewer.email, role: "VIEWER" });

        expect((await api.as(billing).download(C(`/reports/sales?period=${PERIOD}&format=csv`))).status).toBe(200);
        expect((await api.as(billing).request("GET", C(`/reports/purchases?period=${PERIOD}`))).status).toBe(403);
        expect((await api.as(billing).request("GET", C(`/reports/pdt621?period=${PERIOD}`))).status).toBe(403);
        expect((await api.as(billing).download(C(`/reports/journal?period=${PERIOD}`))).status).toBe(403);
        const dash = await api.as(billing).request("GET", C(`/reports/dashboard?period=${PERIOD}`));
        expect(dash.json.sales.available).toBe(true);
        expect(dash.json.purchases).toEqual({ available: false });
        expect(dash.json.igvEstimate).toEqual({ available: false });
        expect(dash.json.accounting).toEqual({ available: false });

        for (const path of [`/reports/purchases?period=${PERIOD}`, `/reports/pdt621?period=${PERIOD}`, `/reports/trial-balance?period=${PERIOD}`, `/reports/cpe-archive?period=${PERIOD}`]) {
          expect((await api.as(viewer).download(C(path))).status, path).toBe(200);
        }
      });
    });
  });
}
