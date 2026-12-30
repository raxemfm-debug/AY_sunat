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
import type { CompanyBranding } from "../printing/types.js";
import { calculatePdt621 } from "../pdt621/pdt621-calculator.js";
import type { Pdt621Input, Pdt621Result } from "../pdt621/types.js";
import { buildSireFileName, generateRvieExport } from "../sire/rvie-generator.js";
import { generateRceExport } from "../sire/rce-generator.js";
import { resolveSireTxtOptions, type SireTxtOptions } from "../sire/txt-format.js";
import { RCE_FIELD_LABELS, RVIE_FIELD_LABELS } from "../sire/field-labels.js";
import type { SireBookCode, SireExportResult } from "../sire/types.js";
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
  | "PDT621_NOT_APPLICABLE"
  | "SIRE_DUPLICATES";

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
  /** El coeficiente sale de un PDT 625: se aplica aunque sea menor a 1.5% (de mayo a diciembre). */
  coefficientFromPdt625?: boolean;
  prorrataCoefficient?: string;
}

export interface Pdt621Report extends Pdt621Result {
  /** De dónde salió el acumulado de ingresos: lo informaste o se sumó de los comprobantes del año. */
  accumulatedSource: "INFORMADO" | "CALCULADO";
}

export interface DashboardSection<T> {
  available: boolean;
  data?: T;
  /** La sección aplica pero no se pudo calcular (por ejemplo, una compra en dólares sin tipo de cambio). */
  error?: string;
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
  /**
   * Mismo cálculo que la preliquidación 621 (con prorrata), sin saldos ni percepciones informados:
   * resultado = casilla 140 (débito − crédito); negativo es saldo a favor del mes.
   */
  igvEstimate: DashboardSection<{ debito: string; credito: string; prorrata: string; resultado: string; casilla140: string; casilla184: string }>;
  sunat: DashboardSection<{ failedJobs: number; pendingJobs: number; batchesInProcess: number }>;
  accounting: DashboardSection<{ status: string; totalEntries: number; isBalanced: boolean }>;
}

export interface DashboardAccess {
  sales: boolean;
  purchases: boolean;
  accounting: boolean;
}

const pad8 = (n: number | string) => String(n).padStart(8, "0");

export type SireBook = "rvie" | "rce";
export const SIRE_BOOKS: readonly SireBook[] = ["rvie", "rce"];
/** Líneas que trae la vista previa; el archivo siempre lleva todas. */
export const SIRE_PREVIEW_MAX_LINES = 500;

export interface SirePreviewLine {
  /** Número completo, p. ej. F001-00000025. */
  ref: string;
  docType: string;
  issueDate: string;
  counterpartDocType: string;
  counterpartDocNumber: string;
  counterpartName: string;
  currency: string;
  total: string;
  /** RVIE: VALIDO, PENDIENTE_SUNAT o ANULADO. RCE: estado en SIRE. */
  state: string;
  /** Los campos tal como van en el TXT, en orden (sin el palote final). */
  fields: string[];
  /** La línea completa del TXT. */
  raw: string;
}

/** Revisión del TXT de reemplazo antes de descargarlo. */
export interface SirePreview {
  book: SireBook;
  bookCode: string;
  bookName: string;
  period: string;
  fileName: string;
  zipFileName: string;
  /** false: período sin comprobantes; el nombre lleva el indicador 0 y el TXT va vacío. */
  hasInformation: boolean;
  lineCount: number;
  fieldCount: number;
  fieldLabels: readonly string[];
  /** Opciones con que se armó esta vista y las que usa el servidor si no se piden. */
  txtOptions: SireTxtOptions;
  serverDefaults: SireTxtOptions;
  /** Totales del registro en soles (como en Reportes). */
  totals: Record<string, string | number>;
  /** Comprobantes del período que no van en el archivo. */
  left: { count: number; reason: string };
  /** RVIE: comprobantes sin respuesta de SUNAT (van en el archivo) y anulados (van en cero). */
  pendingSunat?: number;
  voided?: number;
  warnings: string[];
  /** Mensaje si el archivo no se puede generar (comprobantes repetidos). */
  blocked?: string;
  lines: SirePreviewLine[];
  truncated: boolean;
}

/** Los generadores avisan de repetidos con un Error genérico: se convierte en un error de reporte. */
async function guardDuplicates(run: () => Promise<SireExportResult>): Promise<SireExportResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Comprobante duplicado")) {
      throw new ReportError("SIRE_DUPLICATES", error.message);
    }
    throw error;
  }
}

function splitTxtLines(result: SireExportResult): string[] {
  return result.txtContent.split("\r\n").filter((line) => line !== "");
}

function lineFields(raw: string, options: SireTxtOptions): string[] {
  const fields = raw.split("|");
  if (options.trailingSeparator) fields.pop();
  return fields;
}

export interface ReportSettings {
  /** Formato por defecto de los TXT de SIRE (palote final, 37 o 41 campos en el RCE). */
  sireTxt?: Partial<SireTxtOptions>;
}

export class ReportsService {
  private readonly printer = new CpePrintService();
  private readonly sireTxt: SireTxtOptions;

  constructor(
    private readonly deps: {
      cpe: ICpeRepository;
      artifacts: ICpeArtifactRepository;
      batches: ISunatBatchRepository;
      jobs: ISunatJobRepository;
      purchases: PersistentPurchaseService;
      accounting: PersistentAccountingService;
      /** Logo y datos comerciales de la empresa para el PDF y el ticket. */
      brandingFor?: (companyId: string) => Promise<CompanyBranding | undefined>;
    },
    private readonly limits: ReportLimits = DEFAULT_REPORT_LIMITS,
    settings: ReportSettings = {},
  ) {
    this.sireTxt = resolveSireTxtOptions(settings.sireTxt);
  }

  /** Formato de los TXT de SIRE con que responde por defecto este servidor. */
  get sireTxtDefaults(): SireTxtOptions {
    return { ...this.sireTxt };
  }

  private async periodDocuments(company: CompanyEntity, period: string): Promise<CpeDocumentEntity[]> {
    return this.deps.cpe.listByCompany(company.id, periodRange(period));
  }

  // ---------- Registros ----------

  async salesRegister(company: CompanyEntity, period: string): Promise<SalesRegister> {
    const documents = await this.periodDocuments(company, period);
    return buildSalesRegister(period, documents, await this.modifiedIssueDates(company, documents));
  }

  /** Fecha de los comprobantes que modifican las notas de crédito (pueden ser de otro período). */
  private async modifiedIssueDates(company: CompanyEntity, documents: readonly CpeDocumentEntity[]): Promise<Map<string, string>> {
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
    return dates;
  }

  async purchaseRegister(company: CompanyEntity, period: string): Promise<PurchaseRegister> {
    return buildPurchaseRegister(period, await this.deps.purchases.listByPeriod(company.ruc, period));
  }

  /**
   * Archivo de reemplazo de propuesta del RVIE (TXT dentro de ZIP, nombre LE...140400...).
   * `txt` cambia, solo para esta descarga, el palote final.
   */
  async rvieFile(company: CompanyEntity, period: string, txt: Partial<SireTxtOptions> = {}): Promise<FileDownload> {
    const register = await this.salesRegister(company, period);
    const result = await guardDuplicates(() => generateRvieExport(company.ruc, period, salesToRvieLines(register, company), { ...this.sireTxt, ...txt, zip: true }));
    return { body: Buffer.from(result.zipBuffer!), contentType: "application/zip", fileName: result.zipFileName! };
  }

  /**
   * Archivo de reemplazo de propuesta del RCE (TXT dentro de ZIP, nombre LE...080400...).
   * `txt` cambia, solo para esta descarga, el palote final y si van 37 o 41 campos.
   */
  async rceFile(company: CompanyEntity, period: string, txt: Partial<SireTxtOptions> = {}): Promise<FileDownload> {
    const register = await this.purchaseRegister(company, period);
    const result = await guardDuplicates(() => generateRceExport(company.ruc, period, purchasesToRceLines(register, company), { ...this.sireTxt, ...txt, zip: true }));
    return { body: Buffer.from(result.zipBuffer!), contentType: "application/zip", fileName: result.zipFileName! };
  }

  /**
   * Revisión del TXT de SIRE del período: nombre del archivo, líneas con sus campos, totales,
   * comprobantes que quedan fuera y advertencias. Arma lo mismo que la descarga, sin el ZIP.
   */
  async sirePreview(company: CompanyEntity, book: SireBook, period: string, txt: Partial<SireTxtOptions> = {}): Promise<SirePreview> {
    const options = resolveSireTxtOptions({ ...this.sireTxt, ...txt });
    const shared = { period, txtOptions: options, serverDefaults: { ...this.sireTxt } };
    if (book === "rvie") {
      const register = await this.salesRegister(company, period);
      const base = {
        ...shared,
        book, bookCode: "140400", bookName: "Registro de Ventas e Ingresos Electrónico (RVIE)",
        fieldCount: RVIE_FIELD_LABELS.length, fieldLabels: RVIE_FIELD_LABELS,
        totals: { ...register.totals },
        left: { count: register.excluded, reason: "borradores o rechazados por SUNAT" },
        pendingSunat: register.pendingSunat,
        voided: register.voided,
      };
      return this.previewFrom(base, register.warnings, () => generateRvieExport(company.ruc, period, salesToRvieLines(register, company), { ...options, zip: false }),
        register.rows.map((r) => ({
          ref: `${r.series}-${pad8(r.correlative)}`, docType: r.cpeType, issueDate: r.issueDate,
          counterpartDocType: r.clientDocType, counterpartDocNumber: r.clientDocNumber, counterpartName: r.clientName,
          currency: r.currency, total: r.total, state: r.state,
        })), company.ruc);
    }
    const register = await this.purchaseRegister(company, period);
    const rows = register.rows.filter((r) => r.sireStatus !== "EXCLUIDO");
    const labels = options.rceFieldCount === 37 ? RCE_FIELD_LABELS.slice(0, 37) : RCE_FIELD_LABELS;
    const base = {
      ...shared,
      book, bookCode: "080400", bookName: "Registro de Compras Electrónico (RCE)",
      fieldCount: labels.length, fieldLabels: labels,
      totals: { ...register.totals },
      left: { count: register.excludedFromSire, reason: "marcadas como excluidas de SIRE" },
    };
    return this.previewFrom(base, register.warnings, () => generateRceExport(company.ruc, period, purchasesToRceLines(register, company), { ...options, zip: false }),
      rows.map((r) => ({
        ref: `${r.series}-${r.correlative}`, docType: r.docType, issueDate: r.issueDate,
        counterpartDocType: r.supplierDocType, counterpartDocNumber: r.supplierDocNumber, counterpartName: r.supplierName,
        currency: r.currency, total: r.total, state: r.sireStatus,
      })), company.ruc);
  }

  private async previewFrom(
    base: Omit<SirePreview, "fileName" | "zipFileName" | "hasInformation" | "lineCount" | "warnings" | "blocked" | "lines" | "truncated">,
    registerWarnings: readonly string[],
    generate: () => Promise<SireExportResult>,
    rows: Omit<SirePreviewLine, "fields" | "raw">[],
    ruc: string,
  ): Promise<SirePreview> {
    const [year, month] = base.period.split("-");
    const hasInformation = rows.length > 0;
    const name = (extension: "txt" | "zip") =>
      buildSireFileName({ ruc, year, month, bookCode: base.bookCode as SireBookCode, hasInformation, extension });
    let result: SireExportResult;
    try {
      result = await guardDuplicates(generate);
    } catch (error) {
      if (!(error instanceof ReportError)) throw error;
      return {
        ...base, fileName: name("txt"), zipFileName: name("zip"), hasInformation, lineCount: rows.length,
        warnings: [...registerWarnings], blocked: error.message, lines: [], truncated: false,
      };
    }
    const raws = splitTxtLines(result);
    const shown = Math.min(raws.length, SIRE_PREVIEW_MAX_LINES);
    const lines: SirePreviewLine[] = [];
    for (let i = 0; i < shown; i++) lines.push({ ...rows[i], raw: raws[i], fields: lineFields(raws[i], base.txtOptions) });
    return {
      ...base,
      fileName: result.fileName,
      zipFileName: name("zip"),
      hasInformation,
      lineCount: result.lineCount,
      warnings: [...new Set([...registerWarnings, ...(result.warnings ?? [])])],
      lines,
      truncated: raws.length > shown,
    };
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
    const dates = await this.modifiedIssueDates(company, documents);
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
      sales: documents.map((doc) => saleFromStoredCpe(doc, dates)).filter((s): s is NonNullable<typeof s> => s !== null),
      purchases: purchases.filter((p) => p.sireStatus !== "EXCLUIDO"),
      accumulatedNetRevenueBeforePeriod: accumulated,
      previousIgvCreditBalance: overrides.previousIgvCreditBalance,
      previousIncomeTaxCreditBalance: overrides.previousIncomeTaxCreditBalance,
      igvPerceptions: overrides.igvPerceptions,
      igvRetentions: overrides.igvRetentions,
      incomeTaxCoefficient: overrides.incomeTaxCoefficient,
      coefficientFromPdt625: overrides.coefficientFromPdt625,
      prorrataCoefficient: overrides.prorrataCoefficient,
    };
    const result = calculatePdt621(input);
    if (accumulatedSource === "CALCULADO") {
      result.warnings.push("Ingresos acumulados del año sumados de los comprobantes emitidos en el sistema; si emitiste por otro medio, infórmalos en accumulatedNetRevenueBeforePeriod.");
    }
    return { ...result, accumulatedSource };
  }

  /** Ingresos netos (gravados + exonerados + inafectos + exportación, menos notas) de enero al mes anterior. */
  private async accumulatedRevenueBefore(company: CompanyEntity, period: string): Promise<string> {
    const [year, month] = period.split("-").map(Number);
    if (month === 1) return "0.00";
    const end = periodRange(`${year}-${String(month - 1).padStart(2, "0")}`).endDate;
    const docs = await this.deps.cpe.listByCompany(company.id, { startDate: `${year}-01-01`, endDate: end });
    let total = new Decimal(0);
    for (let m = 1; m < month; m++) {
      const p = `${year}-${String(m).padStart(2, "0")}`;
      const t = buildSalesRegister(p, docs).totals;
      total = total.plus(t.taxableBase).plus(t.exonerated).plus(t.unaffected).plus(t.exported);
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
      const branding = await this.deps.brandingFor?.(company.id);
      const body = await this.printer.render(printableFromStored(company, doc, items), kind === "pdf" ? "a4" : "ticket-80mm", { branding });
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
    const branding = kinds.has("pdf") ? await this.deps.brandingFor?.(company.id) : undefined;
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
        zip.file(`pdf/${base}.pdf`, await this.printer.render(printableFromStored(company, doc, items), "a4", { branding }));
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
      if (company.taxRegime === "NRUS") {
        result.igvEstimate = { available: false };
      } else {
        // El mismo cálculo de la preliquidación 621, para que ambos números nunca se contradigan.
        let pdt: Pdt621Report | undefined;
        try {
          pdt = await this.pdt621(company, period);
        } catch (error) {
          result.igvEstimate.error = error instanceof Error ? error.message : String(error);
        }
        if (pdt) result.igvEstimate.data = {
          debito: pdt.igv.debitoFiscal,
          credito: pdt.igv.creditoFiscal,
          prorrata: pdt.compras.prorrataAplicada,
          resultado: pdt.igv.impuestoResultante,
          casilla140: pdt.casillas["140"],
          casilla184: pdt.casillas["184"],
        };
      }
    }
    if (access.accounting) {
      const record = await this.deps.accounting.getPeriodRecord(company.id, period);
      result.accounting.data = { status: record.status, totalEntries: record.totalEntries, isBalanced: record.isBalanced };
    }
    return result;
  }
}
