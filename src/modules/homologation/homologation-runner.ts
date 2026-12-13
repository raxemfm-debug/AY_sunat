import { createPersistence } from '../../database/persistence.js';
import type { CompanyEntity } from '../../database/repositories/types.js';
import type { ItemCalculationInput, ClientProfile } from '../../core/tax-engine/types.js';
import { validateRuc } from '../../core/tax-engine/validators.js';
import { CpeEmissionOrchestrator, limaDateTime } from '../cpe/cpe-orchestrator.js';
import type { EmitCpeRequest, EmitCpeResult } from '../cpe/types.js';
import { generateSelfSignedCertificate } from '../signing/certificate.service.js';
import type { CertificateData } from '../signing/types.js';
import { SunatBatchService, type BatchWithLines } from '../sunat-batch/sunat-batch.service.js';
import { SUNAT_ENDPOINTS } from '../sunat-soap/soap-envelope.js';
import type {
  HomologationCaseId,
  HomologationCaseResult,
  HomologationFile,
  HomologationOptions,
  HomologationOutcome,
  HomologationReport,
} from './types.js';

/**
 * `availableFrom`: el caso solo se ejecuta por defecto desde esa fecha (hora de Lima), porque antes SUNAT
 * no lo acepta. Se puede forzar pidiéndolo expresamente con --casos.
 */
export const HOMOLOGATION_CASES: ReadonlyArray<{ id: HomologationCaseId; title: string; availableFrom?: string }> = [
  { id: 'FACTURA_CONTADO', title: 'Factura gravada al contado (cliente RUC)' },
  { id: 'FACTURA_CREDITO', title: 'Factura al crédito en dos cuotas' },
  { id: 'FACTURA_USD', title: 'Factura en dólares con tipo de cambio' },
  { id: 'FACTURA_EXONERADA_INAFECTA', title: 'Factura con ítems gravado, exonerado e inafecto' },
  { id: 'FACTURA_GRATUITA', title: 'Factura con venta gravada y bonificaciones gratuitas (15, 21 y 31)' },
  { id: 'FACTURA_EXPORTACION', title: 'Factura de exportación de bienes (0200) en dólares a un no domiciliado' },
  { id: 'FACTURA_EXPORTACION_SERVICIO', title: 'Factura de exportación de servicios parcialmente en el extranjero (0208), con país de uso' },
  { id: 'BOLETA_DNI', title: 'Boleta con cliente DNI (envío individual)' },
  { id: 'BOLETA_CLIENTES_VARIOS', title: 'Boleta a clientes varios, sin documento (hasta S/ 700)' },
  { id: 'BOLETA_GRATUITA', title: 'Boleta con venta gravada y obsequios gratuitos (13 y 33), envío individual' },
  { id: 'NC_FACTURA', title: 'Nota de crédito de factura: anulación de la operación' },
  { id: 'NC_BOLETA', title: 'Nota de crédito de boleta: devolución' },
  { id: 'NC_FACTURA_GRATUITA', title: 'Nota de crédito de la factura con gratuitas: anulación, incluidas las bonificaciones' },
  { id: 'NC_GRATUITA_PARCIAL', title: 'Nota de crédito de la factura con gratuitas: devolución solo de un obsequio (total 0.00)' },
  { id: 'NC_BOLETA_GRATUITA', title: 'Nota de crédito de la boleta con gratuitas: anulación' },
  { id: 'NC_EXPORTACION', title: 'Nota de crédito de la factura de exportación: devolución de parte de la mercadería' },
  { id: 'RESUMEN_DIARIO', title: 'Resumen diario (RC) de una boleta' },
  // El beta rechaza hoy el código 05 (2256) y aún no reconoce 06-08 en el Catálogo 11: rige desde el 01/01/2027.
  { id: 'RESUMEN_GRATUITA', title: 'Resumen diario (RC) de una boleta con un retiro gratuito gravado (13)', availableFrom: '2027-01-01' },
  { id: 'RESUMEN_EXONERADA_VARIOS', title: 'Resumen diario (RC) de una boleta exonerada e inafecta a clientes varios' },
  { id: 'BAJA_FACTURA', title: 'Comunicación de baja (RA) de una factura aceptada' },
];

const FINAL_BATCH = new Set(['ACEPTADO', 'RECHAZADO', 'ERROR_ENVIO']);

const RUC_CLIENT: ClientProfile = { docType: '6', docNumber: '20100070970', name: 'CLIENTE DE PRUEBA S.A.C.', address: 'LIMA' };
const DNI_CLIENT: ClientProfile = { docType: '1', docNumber: '12345678', name: 'CLIENTE DE PRUEBA' };
const VARIOS_CLIENT: ClientProfile = { docType: '0', docNumber: '00000000', name: 'CLIENTES VARIOS' };
const EXONERATED_ITEM: ItemCalculationInput = { code: 'PRUEBA-20', description: 'PRODUCTO EXONERADO DE PRUEBA', quantity: '1', unitPrice: '50.00', priceIncludesIgv: true, affectationType: '20' };
const UNAFFECTED_ITEM: ItemCalculationInput = { code: 'PRUEBA-30', description: 'SERVICIO INAFECTO DE PRUEBA', quantity: '1', unitPrice: '30.00', priceIncludesIgv: true, affectationType: '30' };
const gift = (affectationType: ItemCalculationInput['affectationType'], unitPrice: string): ItemCalculationInput => ({
  code: `PRUEBA-${affectationType}`, description: `OBSEQUIO DE PRUEBA (${affectationType})`, quantity: '1', unitPrice, priceIncludesIgv: false, affectationType,
});
const ITEM: ItemCalculationInput = {
  code: 'PRUEBA-01',
  description: 'PRODUCTO DE PRUEBA DE HOMOLOGACION',
  quantity: '2',
  unitPrice: '118.00',
  priceIncludesIgv: true,
  affectationType: '10',
};
/** Adquirente no domiciliado: documento tributario de su país (tipo 0), sin RUC. */
const FOREIGN_CLIENT: ClientProfile = { docType: '0', docNumber: 'US-99887766', name: 'ACME IMPORTS LLC', address: '100 MAIN STREET, MIAMI FL', countryCode: 'US' };
const EXPORT_GOODS_ITEM: ItemCalculationInput = { code: 'EXP-001', description: 'CAFE ORGANICO EN GRANO, SACO 60 KG', quantity: '10', unitCode: 'NIU', unitPrice: '250.00', priceIncludesIgv: false, affectationType: '40' };
const EXPORT_SERVICE_ITEM: ItemCalculationInput = { code: 'EXP-SRV', description: 'SERVICIO DE CONSULTORIA PRESTADO PARCIALMENTE EN EL EXTRANJERO', quantity: '1', unitCode: 'ZZ', unitPrice: '1500.00', priceIncludesIgv: false, affectationType: '40' };
const FREE_INVOICE_ITEMS: ItemCalculationInput[] = [ITEM, gift('15', '20.00'), gift('21', '10.00'), gift('31', '5.00')];
const FREE_RECEIPT_ITEMS: ItemCalculationInput[] = [ITEM, gift('13', '15.00'), gift('33', '8.00')];

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function outcomeFromCode(code: string | undefined, accepted: boolean, notes: string[]): HomologationOutcome {
  if (!accepted) return 'RECHAZADO';
  const observed = notes.length > 0 || (code !== undefined && Number(code) >= 4000);
  return observed ? 'OBSERVADO' : 'ACEPTADO';
}

function emissionResult(caseId: HomologationCaseId, title: string, result: EmitCpeResult, startedAt: number): HomologationCaseResult {
  const response = result.sunatResponse;
  const files: HomologationFile[] = [
    { name: result.zipFileName.replace(/\.zip$/, '.xml'), content: Buffer.from(result.xmlSigned, 'utf8') },
    { name: result.zipFileName, content: result.zipBuffer },
  ];
  if (response?.cdrRawXml) files.push({ name: `R-${result.zipFileName.replace(/\.zip$/, '.xml')}`, content: Buffer.from(response.cdrRawXml, 'utf8') });
  const notes = response?.notes ?? [];
  const accepted = result.status === 'ACEPTADO' || result.status === 'ACEPTADO_CON_OBSERVACIONES';
  let outcome: HomologationOutcome;
  if (!response) outcome = 'ERROR';
  else if (response.status === 'NETWORK_ERROR') outcome = 'ERROR';
  else outcome = outcomeFromCode(response.cdrResponseCode, accepted, notes);
  return {
    caseId,
    title,
    document: result.fullNumber,
    outcome,
    code: response?.cdrResponseCode ?? faultCode(response?.faultMessage),
    message: response?.cdrDescription ?? response?.faultMessage ?? `Estado ${result.status}`,
    notes,
    durationMs: Date.now() - startedAt,
    files,
  };
}

/** SUNAT suele incluir el código en el texto del Fault: "... error: INFO: 3030 ...". */
function faultCode(message: string | undefined): string | undefined {
  return message?.match(/\b([0-4]\d{3})\b/)?.[1];
}

function batchResult(caseId: HomologationCaseId, title: string, data: BatchWithLines, startedAt: number): HomologationCaseResult {
  const { batch } = data;
  const files: HomologationFile[] = [{ name: `${batch.identifier}.xml`, content: Buffer.from(batch.xmlSigned, 'utf8') }];
  if (batch.cdrXml) files.push({ name: `R-${batch.identifier}.xml`, content: Buffer.from(batch.cdrXml, 'utf8') });
  let outcome: HomologationOutcome;
  if (batch.status === 'ACEPTADO') outcome = Number(batch.sunatResponseCode ?? 0) >= 4000 ? 'OBSERVADO' : 'ACEPTADO';
  else if (batch.status === 'RECHAZADO') outcome = 'RECHAZADO';
  else outcome = 'ERROR';
  const message = batch.sunatDescription
    ?? batch.lastError
    ?? (batch.status === 'EN_PROCESO' ? 'SUNAT sigue procesando el ticket; consúltalo más tarde.' : `Estado ${batch.status}`);
  return {
    caseId,
    title,
    document: batch.identifier,
    outcome,
    code: batch.sunatResponseCode ?? faultCode(batch.lastError),
    message,
    notes: [],
    ticket: batch.ticket,
    durationMs: Date.now() - startedAt,
    files,
  };
}

function errorResult(caseId: HomologationCaseId, title: string, error: unknown, startedAt: number): HomologationCaseResult {
  return {
    caseId,
    title,
    outcome: 'ERROR',
    message: error instanceof Error ? error.message : String(error),
    notes: [],
    durationMs: Date.now() - startedAt,
    files: [],
  };
}

/**
 * Emite un set de comprobantes de prueba contra SUNAT beta, siempre con [RUC]MODDATOS:
 * nunca usa la Clave SOL ni el entorno de producción, y trabaja con datos en memoria.
 */
export async function runHomologation(options: HomologationOptions): Promise<HomologationReport> {
  const rucErrors = validateRuc(options.ruc);
  if (rucErrors.length) throw new Error(`RUC inválido: ${rucErrors.join(' ')}`);
  const now = options.now ?? (() => new Date());
  const pollIntervalMs = options.pollIntervalMs ?? 5000;
  const maxPolls = options.maxPolls ?? 12;
  const todayLima = limaDateTime(now()).date;
  const selected = new Set(options.cases ?? HOMOLOGATION_CASES.filter((c) => !c.availableFrom || c.availableFrom <= todayLima).map((c) => c.id));
  const certificate: CertificateData = options.certificate ?? generateSelfSignedCertificate('AYSUNAT PRUEBAS BETA').certData;
  const startedAt = now().toISOString();

  const persistence = createPersistence({});
  const company: CompanyEntity = await persistence.companies.create({
    ruc: options.ruc,
    legalName: options.legalName ?? 'EMISOR DE PRUEBA AYSUNAT',
    tradeName: 'AYSUNAT',
    taxRegime: options.taxRegime ?? 'RMT',
    ubigeo: '150101',
    department: 'LIMA',
    province: 'LIMA',
    district: 'LIMA',
    addressLine: 'DIRECCION DE PRUEBA 123',
  });
  const orchestrator = new CpeEmissionOrchestrator({
    companyRepo: persistence.companies,
    cpeRepo: persistence.cpe,
    artifactRepo: persistence.cpeArtifacts,
    defaultCertData: certificate,
    defaultEnvironment: 'beta',
  });
  const batches = new SunatBatchService(persistence.cpe, persistence.sunatBatches, { now });
  const ctx = { environment: 'beta' as const, sol: null, fetchFn: options.fetchFn };
  const emitOptions = { sunatEnvironment: 'beta' as const, customFetchFn: options.fetchFn, generatePdf: false, generateTicket: false, validateXsd: true };
  const today = limaDateTime(now()).date;
  const results: HomologationCaseResult[] = [];
  const emitted = new Map<HomologationCaseId, EmitCpeResult>();

  const record = (result: HomologationCaseResult) => {
    results.push(result);
    options.onProgress?.(result);
  };
  const emit = (request: Omit<EmitCpeRequest, 'companyId'>, send = true) =>
    orchestrator.emitDocument({ companyId: company.id, ...request }, { ...emitOptions, sendToSunat: send });
  const waitTicket = async (data: BatchWithLines): Promise<BatchWithLines> => {
    let current = data;
    for (let i = 0; i < maxPolls && !FINAL_BATCH.has(current.batch.status); i++) {
      if (pollIntervalMs > 0) await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      current = await batches.checkStatus(company, current.batch.id, ctx);
    }
    return current;
  };

  /** Comprobante base de una nota de crédito: debe haberse emitido y aceptado en este mismo set. */
  const accepted = (id: HomologationCaseId): EmitCpeResult => {
    const base = emitted.get(id);
    if (!base) throw new Error(`Requiere el caso ${id}: la nota de crédito modifica ese comprobante.`);
    if (base.status !== 'ACEPTADO' && base.status !== 'ACEPTADO_CON_OBSERVACIONES') {
      throw new Error(`${base.fullNumber} no fue aceptado (${base.status}); la nota de crédito necesita un comprobante aceptado.`);
    }
    return base;
  };
  const modifies = (modifiedDocType: '01' | '03', base: EmitCpeResult, discrepancyCode: '01' | '07' | '11', discrepancyReason: string) => ({
    modifiedDocType, modifiedDocSeries: base.fullNumber.split('-')[0], modifiedDocCorrelative: Number(base.fullNumber.split('-')[1]), discrepancyCode, discrepancyReason,
  });

  const cases: Record<HomologationCaseId, () => Promise<HomologationCaseResult>> = {
    FACTURA_CONTADO: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '01', series: 'F001', client: RUC_CLIENT, items: [ITEM], paymentMethod: 'CONTADO' });
      emitted.set('FACTURA_CONTADO', r);
      return emissionResult('FACTURA_CONTADO', title('FACTURA_CONTADO'), r, t);
    },
    FACTURA_CREDITO: async () => {
      const t = Date.now();
      const r = await emit({
        cpeType: '01', series: 'F001', client: RUC_CLIENT, items: [ITEM], paymentMethod: 'CREDITO',
        installments: [{ amount: '118.00', dueDate: addDays(today, 30) }, { amount: '118.00', dueDate: addDays(today, 60) }],
      });
      return emissionResult('FACTURA_CREDITO', title('FACTURA_CREDITO'), r, t);
    },
    FACTURA_USD: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '01', series: 'F001', client: RUC_CLIENT, items: [ITEM], paymentMethod: 'CONTADO', currency: 'USD', exchangeRate: '3.750' });
      return emissionResult('FACTURA_USD', title('FACTURA_USD'), r, t);
    },
    FACTURA_EXONERADA_INAFECTA: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '01', series: 'F001', client: RUC_CLIENT, items: [ITEM, EXONERATED_ITEM, UNAFFECTED_ITEM], paymentMethod: 'CONTADO' });
      return emissionResult('FACTURA_EXONERADA_INAFECTA', title('FACTURA_EXONERADA_INAFECTA'), r, t);
    },
    FACTURA_GRATUITA: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '01', series: 'F001', client: RUC_CLIENT, items: FREE_INVOICE_ITEMS, paymentMethod: 'CONTADO' });
      emitted.set('FACTURA_GRATUITA', r);
      return emissionResult('FACTURA_GRATUITA', title('FACTURA_GRATUITA'), r, t);
    },
    FACTURA_EXPORTACION: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '01', series: 'F001', client: FOREIGN_CLIENT, items: [EXPORT_GOODS_ITEM], paymentMethod: 'CONTADO', currency: 'USD', exchangeRate: '3.750', operationType: '0200' });
      emitted.set('FACTURA_EXPORTACION', r);
      return emissionResult('FACTURA_EXPORTACION', title('FACTURA_EXPORTACION'), r, t);
    },
    FACTURA_EXPORTACION_SERVICIO: async () => {
      const t = Date.now();
      const r = await emit({
        cpeType: '01', series: 'F001', client: FOREIGN_CLIENT, items: [EXPORT_SERVICE_ITEM], paymentMethod: 'CONTADO', currency: 'USD', exchangeRate: '3.750',
        operationType: '0208', serviceUseCountry: 'US',
      });
      return emissionResult('FACTURA_EXPORTACION_SERVICIO', title('FACTURA_EXPORTACION_SERVICIO'), r, t);
    },
    BOLETA_CLIENTES_VARIOS: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '03', series: 'B001', client: VARIOS_CLIENT, items: [ITEM], paymentMethod: 'CONTADO' });
      return emissionResult('BOLETA_CLIENTES_VARIOS', title('BOLETA_CLIENTES_VARIOS'), r, t);
    },
    BOLETA_GRATUITA: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '03', series: 'B001', client: DNI_CLIENT, items: FREE_RECEIPT_ITEMS, paymentMethod: 'CONTADO' });
      emitted.set('BOLETA_GRATUITA', r);
      return emissionResult('BOLETA_GRATUITA', title('BOLETA_GRATUITA'), r, t);
    },
    BOLETA_DNI: async () => {
      const t = Date.now();
      const r = await emit({ cpeType: '03', series: 'B001', client: DNI_CLIENT, items: [ITEM], paymentMethod: 'CONTADO' });
      emitted.set('BOLETA_DNI', r);
      return emissionResult('BOLETA_DNI', title('BOLETA_DNI'), r, t);
    },
    NC_FACTURA: async () => {
      const t = Date.now();
      const base = emitted.get('FACTURA_CONTADO');
      if (!base) throw new Error('Requiere el caso FACTURA_CONTADO: la nota de crédito modifica esa factura.');
      const r = await emit({
        cpeType: '07', series: 'FC01', client: RUC_CLIENT, items: [ITEM], paymentMethod: 'CONTADO',
        creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: Number(base.fullNumber.split('-')[1]), discrepancyCode: '01', discrepancyReason: 'ANULACION DE LA OPERACION' },
      });
      return emissionResult('NC_FACTURA', title('NC_FACTURA'), r, t);
    },
    NC_BOLETA: async () => {
      const t = Date.now();
      const base = emitted.get('BOLETA_DNI');
      if (!base) throw new Error('Requiere el caso BOLETA_DNI: la nota de crédito modifica esa boleta.');
      const r = await emit({
        cpeType: '07', series: 'BC01', client: DNI_CLIENT, items: [ITEM], paymentMethod: 'CONTADO',
        creditNoteInfo: { modifiedDocType: '03', modifiedDocSeries: 'B001', modifiedDocCorrelative: Number(base.fullNumber.split('-')[1]), discrepancyCode: '07', discrepancyReason: 'DEVOLUCION POR ITEM' },
      });
      return emissionResult('NC_BOLETA', title('NC_BOLETA'), r, t);
    },
    NC_FACTURA_GRATUITA: async () => {
      const t = Date.now();
      const base = accepted('FACTURA_GRATUITA');
      const r = await emit({ cpeType: '07', series: 'FC01', client: RUC_CLIENT, items: FREE_INVOICE_ITEMS, paymentMethod: 'CONTADO', creditNoteInfo: modifies('01', base, '01', 'ANULACION DE LA OPERACION') });
      return emissionResult('NC_FACTURA_GRATUITA', title('NC_FACTURA_GRATUITA'), r, t);
    },
    NC_GRATUITA_PARCIAL: async () => {
      const t = Date.now();
      const base = accepted('FACTURA_GRATUITA');
      const r = await emit({ cpeType: '07', series: 'FC01', client: RUC_CLIENT, items: [FREE_INVOICE_ITEMS[1]], paymentMethod: 'CONTADO', creditNoteInfo: modifies('01', base, '07', 'DEVOLUCION DEL OBSEQUIO') });
      return emissionResult('NC_GRATUITA_PARCIAL', title('NC_GRATUITA_PARCIAL'), r, t);
    },
    NC_BOLETA_GRATUITA: async () => {
      const t = Date.now();
      const base = accepted('BOLETA_GRATUITA');
      const r = await emit({ cpeType: '07', series: 'BC01', client: DNI_CLIENT, items: FREE_RECEIPT_ITEMS, paymentMethod: 'CONTADO', creditNoteInfo: modifies('03', base, '01', 'ANULACION DE LA OPERACION') });
      return emissionResult('NC_BOLETA_GRATUITA', title('NC_BOLETA_GRATUITA'), r, t);
    },
    NC_EXPORTACION: async () => {
      const t = Date.now();
      const base = accepted('FACTURA_EXPORTACION');
      const r = await emit({
        cpeType: '07', series: 'FC01', client: FOREIGN_CLIENT, items: [{ ...EXPORT_GOODS_ITEM, quantity: '2' }], paymentMethod: 'CONTADO', currency: 'USD', exchangeRate: '3.750',
        creditNoteInfo: modifies('01', base, '07', 'DEVOLUCION DE DOS SACOS'),
      });
      return emissionResult('NC_EXPORTACION', title('NC_EXPORTACION'), r, t);
    },
    RESUMEN_DIARIO: async () => {
      const t = Date.now();
      // La boleta del resumen se firma pero no se envía sola: llega a SUNAT dentro del RC.
      const boleta = await emit({ cpeType: '03', series: 'B001', client: { ...DNI_CLIENT, docNumber: '87654321' }, items: [ITEM], paymentMethod: 'CONTADO' }, false);
      const created = await batches.createDailySummary(company, { referenceDate: boleta.calculation.header.issueDate, cpeIds: [boleta.cpeId] }, certificate);
      const sent = await batches.send(company, created.batch.id, ctx);
      return batchResult('RESUMEN_DIARIO', title('RESUMEN_DIARIO'), await waitTicket(sent), t);
    },
    RESUMEN_GRATUITA: async () => {
      const t = Date.now();
      const boleta = await emit({ cpeType: '03', series: 'B001', client: DNI_CLIENT, items: [ITEM, gift('13', '15.00')], paymentMethod: 'CONTADO' }, false);
      const created = await batches.createDailySummary(company, { referenceDate: boleta.calculation.header.issueDate, cpeIds: [boleta.cpeId] }, certificate);
      const sent = await batches.send(company, created.batch.id, ctx);
      return batchResult('RESUMEN_GRATUITA', title('RESUMEN_GRATUITA'), await waitTicket(sent), t);
    },
    RESUMEN_EXONERADA_VARIOS: async () => {
      const t = Date.now();
      const boleta = await emit({ cpeType: '03', series: 'B001', client: VARIOS_CLIENT, items: [EXONERATED_ITEM, UNAFFECTED_ITEM], paymentMethod: 'CONTADO' }, false);
      const created = await batches.createDailySummary(company, { referenceDate: boleta.calculation.header.issueDate, cpeIds: [boleta.cpeId] }, certificate);
      const sent = await batches.send(company, created.batch.id, ctx);
      return batchResult('RESUMEN_EXONERADA_VARIOS', title('RESUMEN_EXONERADA_VARIOS'), await waitTicket(sent), t);
    },
    BAJA_FACTURA: async () => {
      const t = Date.now();
      const factura = emitted.get('FACTURA_CONTADO');
      if (!factura) throw new Error('Requiere el caso FACTURA_CONTADO: la baja anula esa factura.');
      if (factura.status !== 'ACEPTADO' && factura.status !== 'ACEPTADO_CON_OBSERVACIONES') {
        throw new Error(`La factura ${factura.fullNumber} no fue aceptada (${factura.status}); solo se da de baja una factura aceptada.`);
      }
      const [created] = await batches.createVoiding(company, [{ cpeId: factura.cpeId, reason: 'ERROR EN LA DESCRIPCION' }], certificate);
      const sent = await batches.send(company, created.batch.id, ctx);
      return batchResult('BAJA_FACTURA', title('BAJA_FACTURA'), await waitTicket(sent), t);
    },
  };

  for (const { id, title: caseTitle } of HOMOLOGATION_CASES) {
    if (!selected.has(id)) continue;
    const t = Date.now();
    try {
      record(await cases[id]());
    } catch (error) {
      record(errorResult(id, caseTitle, error, t));
    }
  }

  const summary = { ACEPTADO: 0, OBSERVADO: 0, RECHAZADO: 0, ERROR: 0, total: results.length };
  for (const r of results) summary[r.outcome] += 1;
  return {
    environment: 'beta',
    endpoint: SUNAT_ENDPOINTS.beta,
    ruc: options.ruc,
    startedAt,
    finishedAt: now().toISOString(),
    results,
    summary,
    passed: summary.RECHAZADO === 0 && summary.ERROR === 0,
  };
}

function title(id: HomologationCaseId): string {
  return HOMOLOGATION_CASES.find((c) => c.id === id)!.title;
}
