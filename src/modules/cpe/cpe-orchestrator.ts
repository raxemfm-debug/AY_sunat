import { calculateCpe } from "../../core/tax-engine/cpe-calculator.js";
import { buildCreditTerms } from "../../core/tax-engine/credit-terms.js";
import { printableCredit } from "../printing/credit-terms.js";
import { getTaxRegimeConfig } from "../../core/tax-engine/tax-config.js";
import {
  CpeDocumentCalculationResult,
  CpeDocumentInput,
  CurrencyCode,
} from "../../core/tax-engine/types.js";
import { CompanyRepository, ICompanyRepository } from "../../database/repositories/company.repository.js";
import { CpeRepository, ICpeRepository } from "../../database/repositories/cpe.repository.js";
import type { ICpeArtifactRepository } from "../../database/repositories/cpe-artifact.repository.js";
import { AuditLogger } from "../audit/audit-logger.js";
import { CompanyService } from "../company/company.service.js";
import { createCpeZip } from "../packaging/zip-packager.js";
import { CpePrintService } from "../printing/pdf-renderer.js";
import { buildSunatQrPayload } from "../printing/sunat-qr.js";
import { CompanyBranding, PrintableCpe } from "../printing/types.js";
import { CertificateData } from "../signing/types.js";
import { generateSelfSignedCertificate } from "../signing/certificate.service.js";
import { signUblXml } from "../signing/xml-signer.js";
import { SunatSoapClient } from "../sunat-soap/sunat-soap-client.js";
import { SendBillResult, SendBillStatus } from "../sunat-soap/types.js";
import { generateUblXml } from "../ubl/ubl-builder.js";
import { classifySunatCode } from "../sunat-queue/retry-policy.js";
import { validateUblXmlAgainstXsd } from "../ubl/xsd-validator.js";
import {
  CpeLifecycleStatus,
  CpePreviewResult,
  EmitCpeOptions,
  EmitCpeRequest,
  EmitCpeResult,
} from "./types.js";

export function mapCalculationToPrintableCpe(params: {
  input: CpeDocumentInput;
  calculation: CpeDocumentCalculationResult;
  hashCpe: string;
  qrPayload?: string;
  branding?: CompanyBranding;
}): PrintableCpe {
  const { input, calculation, hashCpe, qrPayload, branding } = params;

  return {
    type: input.cpeType,
    series: input.series,
    number: String(input.correlative).padStart(8, "0"),
    issueDate: input.issueDate,
    issueTime: input.issueTime,
    paymentMethod: input.paymentMethod,
    credit: printableCredit(buildCreditTerms(input, calculation.totals.totalPagar)),
    issuer: {
      ruc: input.company.ruc,
      legalName: input.company.legalName,
      tradeName: input.company.tradeName,
      address: input.company.address.addressLine,
    },
    customer: {
      documentType: input.client.docType,
      documentNumber: input.client.docNumber,
      name: input.client.name,
      address: input.client.address,
      countryCode: input.client.countryCode,
    },
    lines: calculation.items.map((item) => ({
      quantity: Number(item.quantity),
      unitCode: item.unitCode,
      description: item.description,
      unitValue: Number(item.unitValue),
      unitPrice: Number(item.unitPrice),
      lineExtensionAmount: Number(item.baseAmount),
      igvAmount: Number(item.igvAmount),
      totalAmount: Number(item.totalAmount),
      free: item.isGratuitous || undefined,
    })),
    totals: {
      taxable: Number(calculation.totals.operacionesGravadas),
      exempt: Number(calculation.totals.operacionesExoneradas),
      unaffected: Number(calculation.totals.operacionesInafectas),
      free: Number(calculation.totals.operacionesGratuitas),
      export: Number(calculation.totals.operacionesExportacion ?? 0),
      igv: Number(calculation.totals.montoIgv),
      total: Number(calculation.totals.totalPagar),
      currency: input.currency,
      amountInWords: calculation.totals.totalEnLetras,
    },
    hashCpe,
    qrPayload,
    modifiedDocument: input.creditNoteInfo
      ? {
          documentType: input.creditNoteInfo.modifiedDocType,
          series: input.creditNoteInfo.modifiedDocSeries,
          number: String(input.creditNoteInfo.modifiedDocCorrelative).padStart(8, "0"),
          reasonCode: input.creditNoteInfo.discrepancyCode,
          reasonDescription: input.creditNoteInfo.discrepancyReason,
        }
      : undefined,
    branding,
  };
}

export interface CpeEmissionOrchestratorConfig {
  companyRepo?: ICompanyRepository;
  companyService?: CompanyService;
  cpeRepo?: ICpeRepository;
  auditLogger?: AuditLogger;
  printService?: CpePrintService;
  defaultCertData?: CertificateData;
  defaultEnvironment?: "beta" | "production";
  /** Guarda el XML firmado y la CDR para reenviar desde la cola sin volver a firmar. */
  artifactRepo?: ICpeArtifactRepository;
}

/** Fecha (YYYY-MM-DD) y hora (HH:mm:ss) en America/Lima. */
export function limaDateTime(instant: Date): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Lima",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

export class CpeEmissionOrchestrator {
  private companyRepo: ICompanyRepository;
  private companyService?: CompanyService;
  private cpeRepo: ICpeRepository;
  private auditLogger: AuditLogger;
  private printService: CpePrintService;
  private defaultCertData?: CertificateData;
  private defaultEnvironment: "beta" | "production";
  private artifactRepo?: ICpeArtifactRepository;

  constructor(config: CpeEmissionOrchestratorConfig = {}) {
    this.companyRepo = config.companyRepo || new CompanyRepository();
    this.companyService = config.companyService;
    this.cpeRepo = config.cpeRepo || new CpeRepository();
    this.auditLogger = config.auditLogger || new AuditLogger();
    this.printService = config.printService || new CpePrintService();
    this.defaultCertData = config.defaultCertData;
    this.defaultEnvironment = config.defaultEnvironment || "beta";
    this.artifactRepo = config.artifactRepo;
  }

  /**
   * Ejecuta el ciclo integral de emisión de comprobantes electrónicos:
   * 1. Validación de empresa y reglas tributarias SUNAT.
   * 2. Asignación secuencial de serie y correlativo.
   * 3. Determinación de importes, base imponible e IGV (motor de cálculo decimal).
   * 4. Registro inicial en capa de persistencia (Base de Datos).
   * 5. Construcción de XML UBL 2.1 oficial (y validación XSD opcional).
   * 6. Firma digital XMLDSig y extracción del Hash CPE (DigestValue).
   * 7. Empaquetado oficial en archivo ZIP {RUC}-{TIPO}-{SERIE}-{CORRELATIVO}.zip.
   * 8. Envío a SUNAT vía SOAP sendBill y procesamiento del CDR de respuesta.
   * 9. Generación de representación impresa (PDF A4 y Ticket 80mm con QR y Hash).
   * 10. Bitácora inmutable de auditoría.
   */
  public async emitDocument(
    request: EmitCpeRequest,
    options: EmitCpeOptions = {},
  ): Promise<EmitCpeResult> {
    // 1. Resolver y validar datos de la empresa emisora
    const companyData = await this.resolveCompany(request.companyId);

    // Validación temprana de régimen tributario y tipo de CPE permitido
    const regimeConfig = getTaxRegimeConfig(companyData.taxRegime);
    if (!regimeConfig.allowedCpeTypes.includes(request.cpeType)) {
      throw new Error(`El régimen ${regimeConfig.name} no permite emitir comprobantes tipo ${request.cpeType}.`);
    }

    // 2. Obtener correlativo secuencial garantizado
    const { correlative, fullNumber } = await this.resolveCorrelative(
      companyData.id,
      request.cpeType,
      request.series,
    );

    // Fecha y hora oficiales de Perú (UTC-5), independientes de la zona horaria del servidor.
    const limaNow = limaDateTime(new Date());
    const issueDate = request.issueDate || limaNow.date;
    const issueTime = request.issueTime || limaNow.time;

    // 3. Preparar payload normativo para el motor de cálculo
    const cpeInput = this.buildInput(request, companyData, correlative, issueDate, issueTime);

    // 4. Ejecución del cálculo tributario determinista con validaciones
    const calculation = calculateCpe(cpeInput);
    const creditTerms = buildCreditTerms(cpeInput, calculation.totals.totalPagar);

    // 5. Persistencia inicial en Base de Datos (Estado: CALCULADO)
    const aggregate = await this.cpeRepo.create(
      {
        companyId: companyData.id,
        cpeType: request.cpeType,
        series: request.series,
        correlative,
        fullNumber,
        issueDate,
        issueTime,
        currency: cpeInput.currency,
        exchangeRate: cpeInput.exchangeRate ? String(cpeInput.exchangeRate) : undefined,
        paymentMethod: request.paymentMethod,
        clientDocType: request.client.docType,
        clientDocNumber: request.client.docNumber,
        clientName: request.client.name,
        clientAddress: request.client.address,
        clientEmail: request.client.email,
        operacionesGravadas: calculation.totals.operacionesGravadas,
        operacionesExoneradas: calculation.totals.operacionesExoneradas,
        operacionesInafectas: calculation.totals.operacionesInafectas,
        operacionesGratuitas: calculation.totals.operacionesGratuitas,
        operacionesExportacion: calculation.totals.operacionesExportacion,
        totalDescuentos: calculation.totals.totalDescuentos,
        montoIgv: calculation.totals.montoIgv,
        subtotal: calculation.totals.subTotal,
        totalPagar: calculation.totals.totalPagar,
        totalLetras: calculation.totals.totalEnLetras,
        pendingAmount: creditTerms?.pendingAmount,
        installments: creditTerms?.installments,
        status: "CALCULADO",
        // La referencia de la nota de crédito se guarda para el resumen diario y las bajas.
        rawPayload: request.creditNoteInfo
          ? { ...calculation.sunatXmlReadyPayload, creditNoteInfo: request.creditNoteInfo }
          : calculation.sunatXmlReadyPayload,
      },
      calculation.items.map((it, idx) => ({
        lineNumber: idx + 1,
        itemCode: it.code,
        description: it.description,
        unitCode: it.unitCode,
        quantity: it.quantity,
        unitValue: it.unitValue,
        unitPrice: it.unitPrice,
        affectationType: it.affectationType,
        discountAmount: it.discountAmount,
        igvAmount: it.igvAmount,
        totalAmount: it.totalAmount,
      })),
    );
    const cpeId = aggregate.document.id;

    // 6. Generación de XML UBL 2.1
    const rawXml = generateUblXml(calculation, cpeInput);

    // Validación opcional contra esquemas XSD oficiales
    if (options.validateXsd) {
      const xsdResult = await validateUblXmlAgainstXsd(rawXml, request.cpeType);
      if (!xsdResult.valid) {
        throw new Error(
          `Error de validación contra esquema XSD de SUNAT:\n- ${xsdResult.errors.join("\n- ")}`,
        );
      }
    }

    // 7. Firma digital XMLDSig
    const certData = this.resolveCertificate(options.certificateData);
    const signResult = signUblXml(rawXml, certData);
    const signedXml = signResult.signedXml;
    const hashCpe = (signResult as any).hashCpe || (signResult as any).digestValue;

    await this.cpeRepo.updateStatus(cpeId, {
      status: "FIRMADO_XML",
      xmlHash: hashCpe,
    });

    // 8. Empaquetado ZIP oficial {RUC}-{TIPO}-{SERIE}-{CORRELATIVO}.zip
    const zipResult = await createCpeZip(
      {
        ruc: companyData.ruc,
        cpeType: request.cpeType,
        series: request.series,
        correlative,
      },
      signedXml,
    );
    const zipBuffer = zipResult.zipBuffer;
    const zipFileName = zipResult.zipFileName;
    await this.artifactRepo?.save({ cpeId, companyId: companyData.id, zipFileName, xmlSigned: signedXml });

    // 9. Envío a SUNAT y procesamiento de CDR (si sendToSunat no fue desactivado)
    let currentStatus: CpeLifecycleStatus = "FIRMADO";
    let sunatResponseSummary: EmitCpeResult["sunatResponse"] = undefined;

    if (options.sendToSunat !== false) {
      const environment = options.sunatEnvironment || this.defaultEnvironment;
      const explicitSol = options.solCredentials ?? (companyData.solUser && companyData.solPass
        ? { usuarioSol: companyData.solUser, claveSol: companyData.solPass }
        : undefined);
      if (!explicitSol && environment === "production") {
        throw new Error("La empresa no tiene credenciales SOL configuradas para enviar a SUNAT en producción.");
      }
      // MODDATOS/moddatos es el usuario genérico de homologación: solo se usa en beta.
      const solUser = explicitSol?.usuarioSol ?? "MODDATOS";
      const solPass = explicitSol?.claveSol ?? "moddatos";

      const sunatClient = new SunatSoapClient({
        credentials: {
          ruc: companyData.ruc,
          username: solUser,
          password: solPass,
        },
        environment,
        fetchFn: options.customFetchFn,
      });

      const sendResult: SendBillResult = await sunatClient.sendBillZip(zipFileName, zipBuffer);


      sunatResponseSummary = {
        status: sendResult.status,
        httpStatusCode: sendResult.httpStatusCode,
        cdrResponseCode: sendResult.cdr?.responseCode,
        cdrDescription: sendResult.cdr?.description,
        notes: sendResult.cdr?.notes,
        cdrRawXml: sendResult.cdr?.xmlContent,
        faultMessage: sendResult.fault?.faultString,
      };

      if (sendResult.cdr?.xmlContent) {
        await this.artifactRepo?.attachCdr(cpeId, sendResult.cdr.xmlContent);
      }
      const faultClass = sendResult.status === "SOAP_FAULT" ? classifySunatCode(sendResult.fault?.sunatErrorCode) : undefined;

      if (sendResult.status === "ACCEPTED") {
        currentStatus = "ACEPTADO";
        await this.cpeRepo.attachCdr(cpeId, {
          cdrReceivedAt: new Date().toISOString(),
          sunatResponseCode: sendResult.cdr?.responseCode || "0",
          sunatDescription: sendResult.cdr?.description || "Comprobante aceptado por SUNAT.",
          xmlHash: hashCpe,
        });
      } else if (sendResult.status === "ACCEPTED_WITH_OBSERVATIONS") {
        currentStatus = "ACEPTADO_CON_OBSERVACIONES";
        await this.cpeRepo.attachCdr(cpeId, {
          cdrReceivedAt: new Date().toISOString(),
          sunatResponseCode: sendResult.cdr?.responseCode || "0",
          sunatDescription: sendResult.cdr?.description || "Aceptado con observaciones.",
          xmlHash: hashCpe,
        });
        await this.cpeRepo.updateStatus(cpeId, {
          status: "ACEPTADO_CON_OBSERVACIONES",
        });
      } else if (sendResult.status === "REJECTED" || faultClass === "REJECTED") {
        currentStatus = "RECHAZADO";
        await this.cpeRepo.updateStatus(cpeId, {
          status: "RECHAZADO",
          sunatResponseCode: sendResult.cdr?.responseCode || sendResult.fault?.faultCode,
          sunatDescription: sendResult.cdr?.description || sendResult.fault?.faultString,
        });
      } else if (faultClass === "NEEDS_ATTENTION") {
        // SUNAT no procesó el archivo por algo a corregir (credenciales, nombre, duplicado...):
        // el comprobante sigue firmado y se puede reenviar después.
        currentStatus = "FIRMADO";
        await this.cpeRepo.updateStatus(cpeId, {
          status: "FIRMADO_XML",
          sunatResponseCode: sendResult.fault?.sunatErrorCode,
          sunatDescription: sendResult.message,
        });
      } else {
        // Red o servicio de SUNAT caído: se reintenta desde la cola.
        currentStatus = "ERROR_COMUNICACION";
        await this.cpeRepo.updateStatus(cpeId, {
          status: "ENVIADO_SUNAT",
          sunatResponseCode: sendResult.fault?.sunatErrorCode,
          sunatDescription: sendResult.message,
        });
      }
    }

    // 10. Representación Impresa (PDF A4 y Ticket 80mm) con QR y Hash CPE
    const printableCpe = mapCalculationToPrintableCpe({
      input: cpeInput,
      calculation,
      hashCpe,
      branding: options.branding,
    });
    const qrPayload = buildSunatQrPayload(printableCpe);

    let pdfA4: Buffer | undefined;
    let ticket80mm: Buffer | undefined;

    if (options.generatePdf !== false) {
      pdfA4 = await this.printService.render(printableCpe, "a4", { branding: options.branding });
    }
    if (options.generateTicket !== false) {
      ticket80mm = await this.printService.render(printableCpe, "ticket-80mm", {
        branding: options.branding,
      });
    }

    // 11. Registro inmutable en la bitácora de auditoría
    this.auditLogger.log({
      companyId: companyData.id,
      action: "EMISION_CPE",
      entityType: "CPE",
      entityId: cpeId,
      payloadHash: hashCpe,
      details: {
        fullNumber,
        cpeType: request.cpeType,
        totalPagar: calculation.totals.totalPagar,
        clientRucOrDni: request.client.docNumber,
        status: currentStatus,
        sunatResponseCode: sunatResponseSummary?.cdrResponseCode,
      },
    });

    return {
      cpeId,
      fullNumber,
      status: currentStatus,
      xmlSigned: signedXml,
      hashCpe,
      zipBuffer,
      zipFileName,
      calculation,
      sunatResponse: sunatResponseSummary,
      pdfA4,
      ticket80mm,
      qrPayload,
    };
  }

  // Atajos de conveniencia
  public async emitInvoice(
    request: Omit<EmitCpeRequest, "cpeType">,
    options?: EmitCpeOptions,
  ): Promise<EmitCpeResult> {
    return this.emitDocument({ ...request, cpeType: "01" }, options);
  }

  public async emitBoleta(
    request: Omit<EmitCpeRequest, "cpeType">,
    options?: EmitCpeOptions,
  ): Promise<EmitCpeResult> {
    return this.emitDocument({ ...request, cpeType: "03" }, options);
  }

  public async emitCreditNote(
    request: Omit<EmitCpeRequest, "cpeType">,
    options?: EmitCpeOptions,
  ): Promise<EmitCpeResult> {
    return this.emitDocument({ ...request, cpeType: "07" }, options);
  }

  /**
   * Vista previa sin efectos: valida y calcula como la emisión, pero no consume correlativo, no guarda,
   * no firma ni envía. El número que devuelve es el que tocaría ahora; puede cambiar si alguien emite antes.
   */
  public async previewDocument(request: EmitCpeRequest): Promise<CpePreviewResult> {
    const companyData = await this.resolveCompany(request.companyId);
    const regimeConfig = getTaxRegimeConfig(companyData.taxRegime);
    if (!regimeConfig.allowedCpeTypes.includes(request.cpeType)) {
      throw new Error(`El régimen ${regimeConfig.name} no permite emitir comprobantes tipo ${request.cpeType}.`);
    }
    const series = await this.companyRepo.getSeries(companyData.id, request.cpeType, request.series);
    if (!series || !series.isActive) {
      throw new Error(`La serie ${request.series} no está registrada para este tipo de comprobante. Agrégala en Configuración › Series.`);
    }
    const correlative = series.currentCorrelative + 1;
    const limaNow = limaDateTime(new Date());
    const issueDate = request.issueDate || limaNow.date;
    const issueTime = request.issueTime || limaNow.time;
    const cpeInput = this.buildInput(request, companyData, correlative, issueDate, issueTime);
    const calculation = calculateCpe(cpeInput);
    return {
      nextFullNumber: `${request.series}-${String(correlative).padStart(8, "0")}`,
      issueDate,
      currency: cpeInput.currency,
      items: calculation.items,
      totals: calculation.totals,
      creditTerms: buildCreditTerms(cpeInput, calculation.totals.totalPagar) ?? null,
    };
  }

  private buildInput(
    request: EmitCpeRequest,
    companyData: Awaited<ReturnType<CpeEmissionOrchestrator["resolveCompany"]>>,
    correlative: number,
    issueDate: string,
    issueTime: string,
  ): CpeDocumentInput {
    return {
      company: {
        ruc: companyData.ruc,
        legalName: companyData.legalName,
        tradeName: companyData.tradeName,
        taxRegime: companyData.taxRegime,
        address: companyData.address,
      },
      client: request.client,
      cpeType: request.cpeType,
      series: request.series,
      correlative,
      issueDate,
      issueTime,
      currency: request.currency || "PEN",
      exchangeRate: request.exchangeRate,
      paymentMethod: request.paymentMethod,
      installments: request.installments,
      globalDiscountAmount: request.globalDiscountAmount,
      items: request.items,
      creditNoteInfo: request.creditNoteInfo,
      operationType: request.operationType,
      serviceUseCountry: request.serviceUseCountry,
    };
  }

  private async resolveCompany(companyId: string) {
    if (this.companyService) {
      try {
        const comp = this.companyService.getCompany(companyId);
        return {
          id: comp.id,
          ruc: comp.ruc,
          legalName: comp.legalName,
          tradeName: comp.tradeName,
          taxRegime: comp.taxRegime,
          address: comp.address,
          solUser: comp.solCredentials?.usuarioSol,
          solPass: comp.solCredentials?.claveSol,
        };
      } catch {
        // Fallback al repositorio si no está en CompanyService
      }
    }

    const entity = await this.companyRepo.findById(companyId);
    if (!entity) {
      throw new Error(`Empresa con ID ${companyId} no encontrada.`);
    }
    if (!entity.isActive) {
      throw new Error(`La empresa ${entity.legalName} no está activa para emitir comprobantes.`);
    }

    return {
      id: entity.id,
      ruc: entity.ruc,
      legalName: entity.legalName,
      tradeName: entity.tradeName,
      taxRegime: entity.taxRegime,
      address: {
        ubigeo: entity.ubigeo,
        department: entity.department,
        province: entity.province,
        district: entity.district,
        addressLine: entity.addressLine,
        establishmentCode: entity.establishmentCode,
      },
      // Las credenciales SOL se guardan cifradas aparte (CompanyCredentialsService) y llegan
      // por options.solCredentials; las columnas antiguas de companies ya no se usan.
      solUser: undefined,
      solPass: undefined,
    };
  }

  private async resolveCorrelative(companyId: string, cpeType: string, series: string) {
    if (this.companyService) {
      try {
        const correlative = this.companyService.getNextCorrelative(
          companyId,
          cpeType as any,
          series,
        );
        const fullNumber = `${series}-${String(correlative).padStart(8, "0")}`;
        return { correlative, fullNumber };
      } catch {
        // Si no está configurada la serie en CompanyService, usar el repositorio
      }
    }

    const correlative = await this.companyRepo.incrementCorrelative(companyId, cpeType, series);
    const fullNumber = `${series}-${String(correlative).padStart(8, "0")}`;
    return { correlative, fullNumber };
  }

  private resolveCertificate(overrideCert?: CertificateData): CertificateData {
    if (overrideCert) return overrideCert;
    if (this.defaultCertData) return this.defaultCertData;
    // En desarrollo/pruebas genera automáticamente certificado válido
    const generated = generateSelfSignedCertificate("AYSUNAT MOTOR TRIBUTARIO PERU");
    this.defaultCertData = generated.certData;
    return this.defaultCertData;
  }
}
