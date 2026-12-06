import JSZip from "jszip";
import { Decimal } from "decimal.js";
import type { ICpeRepository } from "../../database/repositories/cpe.repository.js";
import type { ICpeArtifactRepository } from "../../database/repositories/cpe-artifact.repository.js";
import type { ISunatBatchRepository } from "../../database/repositories/sunat-batch.repository.js";
import type { ISunatJobRepository } from "../../database/repositories/sunat-job.repository.js";
import type { CompanyEntity, CpeDocumentEntity } from "../../database/repositories/types.js";
import type { PersistentPurchaseService } from "../purchases/persistent-purchase-service.js";
import type { PersistentAccountingService } from "../accounting/persistent-accounting-service.js";
import { CpePrintService } from "../printing/pdf-renderer.js";
import { calculatePdt621 } from "../pdt621/pdt621-calculator.js";
import type { Pdt621Input, Pdt621Result } from "../pdt621/types.js";
import { generateRvieExport } from "../sire/rvie-generator.js";
import { generateRceExport } from "../sire/rce-generator.js";
import { buildSalesRegister, periodRange, salesToRvieLines, type SalesRegister } from "./sales-register.js";
import { buildPurchaseRegister, purchasesToRceLines, type PurchaseRegister } from "./purchase-register.js";
import { cpeBaseName, printableFromStored, saleFromStoredCpe } from "./cpe-files.js";

export type CpeFileKind = "xml" | "zip" | "cdr" | "pdf" | "ticket";
export const CPE_FILE_KINDS: readonly CpeFileKind[] = ["xml", "zip", "cdr", "pdf", "ticket"];
export type BatchFileKind = "xml" | "cdr";
export const BATCH_FILE_KINDS: readonly BatchFileKind[] = ["xml", "cdr"];
export type ArchiveKind = "xml" | "cdr" | "pdf";
export const ARCHIVE_KINDS: readonly ArchiveKind[] = ["xml", "cdr", "pdf"];

export interface FileDownload {
  body: Buffer;
  contentType: string;
  fileName: string;
}

export type ReportErrorCode =
  | "CPE_NOT_FOUND"
  | "BATCH_NOT_FOUND"
  | "CPE_XML_MISSING"
  | "CDR_NOT_AVAILABLE"
  | "CPE_NOT_SIGNED"
  | "ARCHIVE_TOO_LARGE"
  | "PDT621_NOT_APPLICABLE";

export class ReportError extends Error {
  constructor(public readonly code: ReportErrorCode, message: string) {
    super(message);
    this.name = "ReportError";
  }
}

export interface ReportLimits {
  /** Máximo de comprobantes en un ZIP del período (XML/CDR). */
  archiveMaxDocuments: number;
  /** Máximo cuando el ZIP incluye PDF (generarlos cuesta más). */
  archiveMaxPdfDocuments: number;
}
export const DEFAULT_REPORT_LIMITS: ReportLimits = { archiveMaxDocuments: 2000, archiveMaxPdfDocuments: 300 };

export interface Pdt621Overrides {
  accumulatedNetRevenueBeforePeriod?: string;
  previousIgvCreditBalance?: string;
  previousIncomeTaxCreditBalance?: string;
  igvPerceptions?: string;
  igvRetentions?: string;
  incomeTaxCoefficient?: string;
  prorrataCoefficient?: string;
}

export interface Pdt621Report extends Pdt621Result {
  /** De dónde salió el acumulado de ingresos: lo informaste o se sumó de los comprobantes del año. */
  accumulatedSource: "INFORMADO" | "CALCULADO";
}

export interface DashboardSection<T> {
  available: boolean;
  data?: T;
}

export interface PeriodDashboard {
  period: string;
  sales: DashboardSection<{
    documents: number;
    taxableBase: string;
    igv: string;
    total: string;
    pendingSunat: number;
    voided: number;
    rejected: number;
    byStatus: Record<string, number>;
  }>;
  purchases: DashboardSection<{ documents: number; total: string; creditoFiscal: string; withoutFiscalCredit: number }>;
  /** Débito − crédito del período, antes de saldos a favor, percepciones y prorrata. Referencial. */
  igvEstimate: DashboardSection<{ debito: string; credito: string; resultado: string }>;
  sunat: DashboardSection<{ failedJobs: number; pendingJobs: number; batchesInProcess: number }>;
  accounting: DashboardSection<{ status: string; totalEntries: number; isBalanced: boolean }>;
}

export interface DashboardAccess {
  sales: boolean;
  purchases: boolean;
  accounting: boolean;
}

const pad8 = (n: number | string) => String(n).padStart(8, "0");

export class ReportsService {
  private readonly printer = new CpePrintService();

  constructor(
    private readonly deps: {
      cpe: ICpeRepository;
      artifacts: ICpeArtifactRepository;
      batches: ISunatBatchRepository;
      jobs: ISunatJobRepository;
      purchases: PersistentPurchaseService;
      accounting: PersistentAccountingService;
    },
    private readonly limits: ReportLimits = DEFAULT_REPORT_LIMITS,
  ) {}

  private async periodDocuments(company: CompanyEntity, period: string): Promise<CpeDocumentEntity[]> {
    return this.deps.cpe.listByCompany(company.id, periodRange(period));
  }

  // ---------- Registros ----------

  async salesRegister(company: CompanyEntity, period: string): Promise<SalesRegister> {
    const documents = await this.periodDocuments(company, period);
    // Fecha de los comprobantes que modifican las notas de crédito (pueden ser de otro período).
    const inPeriod = new Map(documents.map((d) => [d.fullNumber, d.issueDate]));
    const dates = new Map<string, string>();
    for (const doc of documents) {
      if (doc.cpeType !== "07") continue;
      const info = (doc.rawPayload as { creditNoteInfo?: { modifiedDocSeries?: string; modifiedDocCorrelative?: number | string } }).creditNoteInfo;
      if (!info?.modifiedDocSeries || info.modifiedDocCorrelative === undefined) continue;
      const key = `${info.modifiedDocSeries}-${pad8(info.modifiedDocCorrelative)}`;
      if (dates.has(key)) continue;
      const date = inPeriod.get(key) ?? (await this.deps.cpe.findByFullNumber(company.id, key))?.document.issueDate;
      if (date) dates.set(key, date);
    }
    return buildSalesRegister(period, documents, dates);
  }

  async purchaseRegister(company: CompanyEntity, period: string): Promise<PurchaseRegister> {
    return buildPurchaseRegister(period, await this.deps.purchases.listByPeriod(company.ruc, period));
  }

  /** Archivo del RVIE (TXT dentro de ZIP, nombre LE...). Formato referencial. */
  async rvieFile(company: CompanyEntity, period: string): Promise<FileDownload> {
    const register = await this.salesRegister(company, period);
    const result = await generateRvieExport(company.ruc, period, salesToRvieLines(register, company), { zip: true });
    return { body: Buffer.from(result.zipBuffer!), contentType: "application/zip", fileName: result.zipFileName! };
  }

  /** Archivo del RCE (TXT dentro de ZIP, nombre LE...). Formato referencial. */
  async rceFile(company: CompanyEntity, period: string): Promise<FileDownload> {
    const register = await this.purchaseRegister(company, period);
    const result = await generateRceExport(company.ruc, period, purchasesToRceLines(register, company), { zip: true });
    return { body: Buffer.from(result.zipBuffer!), contentType: "application/zip", fileName: result.zipFileName! };
  }

  // ---------- Preliquidación 621 ----------

  async pdt621(company: CompanyEntity, period: string, overrides: Pdt621Overrides = {}): Promise<Pdt621Report> {
    if (company.taxRegime === "NRUS") {
      throw new ReportError("PDT621_NOT_APPLICABLE", "El Nuevo RUS no declara con el Formulario 621.");
    }
    const [documents, purchases] = await Promise.all([
      this.periodDocuments(company, period),
      this.deps.purchases.listByPeriod(company.ruc, period),
    ]);
    let accumulatedSource: Pdt621Report["accumulatedSource"] = "INFORMADO";
    let accumulated = overrides.accumulatedNetRevenueBeforePeriod;
    if (accumulated === undefined) {
      accumulatedSource = "CALCULADO";
      accumulated = await this.accumulatedRevenueBefore(company, period);
    }
    const input: Pdt621Input = {
      companyRuc: company.ruc,
      regime: company.taxRegime,
      period,
      sales: documents.map(saleFromStoredCpe).filter((s): s is NonNullable<typeof s> => s !== null),
      purchases: purchases.filter((p) => p.sireStatus !== "EXCLUIDO"),
      accumulatedNetRevenueBeforePeriod: accumulated,
      previousIgvCreditBalance: overrides.previousIgvCreditBalance,
      previousIncomeTaxCreditBalance: overrides.previousIncomeTaxCreditBalance,
      igvPerceptions: overrides.igvPerceptions,
      igvRetentions: overrides.igvRetentions,
      incomeTaxCoefficient: overrides.incomeTaxCoefficient,
      prorrataCoefficient: overrides.prorrataCoefficient,
    };
    const result = calculatePdt621(input);
    if (accumulatedSource === "CALCULADO") {
      result.warnings.push("Ingresos acumulados del año sumados de los comprobantes emitidos en el sistema; si emitiste por otro medio, infórmalos en accumulatedNetRevenueBeforePeriod.");
    }
    return { ...result, accumulatedSource };
  }

  /** Ingresos netos (gravados + exonerados + inafectos, menos notas) de enero al mes anterior. */
  private async accumulatedRevenueBefore(company: CompanyEntity, period: string): Promise<string> {
    const [year, month] = period.split("-").map(Number);
    if (month === 1) return "0.00";
    const end = periodRange(`${year}-${String(month - 1).padStart(2, "0")}`).endDate;
    const docs = await this.deps.cpe.listByCompany(company.id, { startDate: `${year}-01-01`, endDate: end });
    let total = new Decimal(0);
    for (let m = 1; m < month; m++) {
      const p = `${year}-${String(m).padStart(2, "0")}`;
      const t = buildSalesRegister(p, docs).totals;
      total = total.plus(t.taxableBase).plus(t.exonerated).plus(t.unaffected);
    }
    return total.toFixed(2);
  }

  // ---------- Descargas ----------

  private async loadCpe(company: CompanyEntity, cpeId: string) {
    const aggregate = await this.deps.cpe.findById(cpeId);
    // Uno de otra empresa se responde igual que uno inexistente.
    if (!aggregate || aggregate.document.companyId !== company.id) throw new ReportError("CPE_NOT_FOUND", "Comprobante no encontrado.");
    return aggregate;
  }

  async cpeFile(company: CompanyEntity, cpeId: string, kind: CpeFileKind): Promise<FileDownload> {
    const { document: doc, items } = await this.loadCpe(company, cpeId);
    const base = cpeBaseName(company.ruc, doc);
    if (kind === "pdf" || kind === "ticket") {
      if (!doc.xmlHash) throw new ReportError("CPE_NOT_SIGNED", "El comprobante no llegó a firmarse: no tiene representación impresa.");
      const body = await this.printer.render(printableFromStored(company, doc, items), kind === "pdf" ? "a4" : "ticket-80mm");
      return { body, contentType: "application/pdf", fileName: kind === "pdf" ? `${base}.pdf` : `${base}-ticket.pdf` };
    }
    const artifact = await this.deps.artifacts.find(doc.id);
    if (!artifact || artifact.companyId !== company.id) {
      throw new ReportError("CPE_XML_MISSING", "No hay XML firmado guardado para este comprobante (emitido antes de que se guardaran los archivos).");
    }
    if (kind === "xml") return { body: Buffer.from(artifact.xmlSigned, "utf8"), contentType: "application/xml; charset=utf-8", fileName: `${base}.xml` };
    if (kind === "zip") {
      const zip = new JSZip();
      zip.file(`${base}.xml`, artifact.xmlSigned, { date: new Date(doc.createdAt) });
      const body = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      return { body, contentType: "application/zip", fileName: `${base}.zip` };
    }
    if (!artifact.cdrXml) throw new ReportError("CDR_NOT_AVAILABLE", "SUNAT aún no entregó la constancia (CDR) de este comprobante.");
    return { body: Buffer.from(artifact.cdrXml, "utf8"), contentType: "application/xml; charset=utf-8", fileName: `R-${base}.xml` };
  }

  async batchFile(company: CompanyEntity, batchId: string, kind: BatchFileKind): Promise<FileDownload> {
    const batch = await this.deps.batches.findById(batchId);
    if (!batch || batch.companyId !== company.id) throw new ReportError("BATCH_NOT_FOUND", "Lote no encontrado.");
    const base = `${company.ruc}-${batch.identifier}`;
    if (kind === "xml") return { body: Buffer.from(batch.xmlSigned, "utf8"), contentType: "application/xml; charset=utf-8", fileName: `${base}.xml` };
    if (!batch.cdrXml) throw new ReportError("CDR_NOT_AVAILABLE", "SUNAT aún no entregó la constancia (CDR) de este lote.");
    return { body: Buffer.from(batch.cdrXml, "utf8"), contentType: "application/xml; charset=utf-8", fileName: `R-${base}.xml` };
  }

  /**
   * ZIP con los archivos de los comprobantes del período (para el contador o un respaldo).
   * Incluye un indice.csv con lo que se agregó y lo que faltó.
   */
  async periodArchive(company: CompanyEntity, period: string, kinds: ReadonlySet<ArchiveKind>): Promise<FileDownload> {
    const documents = (await this.periodDocuments(company, period))
      .filter((d) => d.xmlHash)
      .sort((a, b) => a.cpeType.localeCompare(b.cpeType) || a.series.localeCompare(b.series) || a.correlative - b.correlative);
    const max = kinds.has("pdf") ? this.limits.archiveMaxPdfDocuments : this.limits.archiveMaxDocuments;
    if (documents.length > max) {
      throw new ReportError("ARCHIVE_TOO_LARGE", `El período tiene ${documents.length} comprobantes; el máximo por descarga es ${max}${kinds.has("pdf") ? " con PDF (descarga solo XML y CDR, o filtra por tipo)" : ""}.`);
    }
    const zip = new JSZip();
    const index: string[] = ["\uFEFFComprobante,Estado,XML,CDR,PDF"];
    for (const doc of documents) {
      const base = cpeBaseName(company.ruc, doc);
      const artifact = kinds.has("xml") || kinds.has("cdr") ? await this.deps.artifacts.find(doc.id) : null;
      const row = [doc.fullNumber, doc.status, "", "", ""];
      if (kinds.has("xml")) {
        row[2] = artifact ? "SI" : "FALTA";
        if (artifact) zip.file(`xml/${base}.xml`, artifact.xmlSigned);
      }
      if (kinds.has("cdr")) {
        row[3] = artifact?.cdrXml ? "SI" : "NO";
        if (artifact?.cdrXml) zip.file(`cdr/R-${base}.xml`, artifact.cdrXml);
      }
      if (kinds.has("pdf")) {
        const { items } = await this.loadCpe(company, doc.id);
        zip.file(`pdf/${base}.pdf`, await this.printer.render(printableFromStored(company, doc, items), "a4"));
        row[4] = "SI";
      }
      index.push(row.join(","));
    }
    zip.file("indice.csv", `${index.join("\r\n")}\r\n`);
    const body = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    return { body, contentType: "application/zip", fileName: `${company.ruc}-comprobantes-${period}.zip` };
  }

  // ---------- Resumen del período ----------

  async dashboard(company: CompanyEntity, period: string, access: DashboardAccess): Promise<PeriodDashboard> {
    const result: PeriodDashboard = {
      period,
      sales: { available: access.sales },
      purchases: { available: access.purchases },
      igvEstimate: { available: access.sales && access.purchases },
      sunat: { available: access.sales },
      accounting: { available: access.accounting },
    };
    let sales: SalesRegister | undefined;
    let purchases: PurchaseRegister | undefined;
    if (access.sales) {
      const documents = await this.periodDocuments(company, period);
      sales = buildSalesRegister(period, documents);
      const byStatus: Record<string, number> = {};
      for (const doc of documents) byStatus[doc.status] = (byStatus[doc.status] ?? 0) + 1;
      result.sales.data = {
        documents: sales.totals.documents,
        taxableBase: sales.totals.taxableBase,
        igv: sales.totals.igv,
        total: sales.totals.total,
        pendingSunat: sales.pendingSunat,
        voided: sales.voided,
        rejected: byStatus.RECHAZADO ?? 0,
        byStatus,
      };
      const [failed, pending, inProcess] = await Promise.all([
        this.deps.jobs.list(company.id, { status: "FAILED", limit: 1000 }),
        this.deps.jobs.list(company.id, { status: "PENDING", limit: 1000 }),
        this.deps.batches.list(company.id, { status: "EN_PROCESO" }),
      ]);
      result.sunat.data = { failedJobs: failed.length, pendingJobs: pending.length, batchesInProcess: inProcess.length };
    }
    if (access.purchases) {
      purchases = await this.purchaseRegister(company, period);
      result.purchases.data = {
        documents: purchases.totals.documents,
        total: purchases.totals.total,
        creditoFiscal: purchases.totals.creditoFiscal,
        withoutFiscalCredit: purchases.withoutFiscalCredit,
      };
    }
    if (sales && purchases) {
      const debito = new Decimal(sales.totals.igv);
      const credito = new Decimal(purchases.totals.creditoFiscal);
      result.igvEstimate.data = { debito: debito.toFixed(2), credito: credito.toFixed(2), resultado: debito.minus(credito).toFixed(2) };
    }
    if (access.accounting) {
      const record = await this.deps.accounting.getPeriodRecord(company.id, period);
      result.accounting.data = { status: record.status, totalEntries: record.totalEntries, isBalanced: record.isBalanced };
    }
    return result;
  }
}
