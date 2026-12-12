import { escapeXml } from '../ubl/ubl-builder.js';
import {
  MAX_BATCH_LINES,
  SUMMARY_SPLIT_FREE_FROM,
  type SummaryFreeFormat,
  type BatchIssuer,
  type SunatBatchKind,
  type SummaryDocumentInput,
  type SummaryLineInput,
  type VoidedDocumentInput,
} from './types.js';

const NS = {
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
  ext: 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
  sac: 'urn:sunat:names:specification:ubl:peru:schema:xsd:SunatAggregateComponents-1',
  summary: 'urn:sunat:names:specification:ubl:peru:schema:xsd:SummaryDocuments-1',
  voided: 'urn:sunat:names:specification:ubl:peru:schema:xsd:VoidedDocuments-1',
} as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^\d+\.\d{2}$/;

/** Identificador oficial del lote: RC-20261205-1 / RA-20261205-1. */
export function formatBatchId(kind: SunatBatchKind, issueDate: string, correlative: number): string {
  if (!DATE.test(issueDate)) throw new Error(`Fecha inválida: ${issueDate}`);
  if (!Number.isSafeInteger(correlative) || correlative < 1 || correlative > 99999) {
    throw new Error(`Correlativo de lote inválido: ${correlative}`);
  }
  return `${kind}-${issueDate.replace(/-/g, '')}-${correlative}`;
}

/** Nombre del ZIP/XML: {RUC}-RC-YYYYMMDD-N. */
export function batchFileBaseName(ruc: string, batchId: string): string {
  if (!/^\d{11}$/.test(ruc)) throw new Error(`RUC inválido: ${ruc}`);
  if (!/^(RC|RA)-\d{8}-\d{1,5}$/.test(batchId)) throw new Error(`Identificador de lote inválido: ${batchId}`);
  return `${ruc}-${batchId}`;
}

function checkHeader(kind: SunatBatchKind, input: { issuer: BatchIssuer; id: string; referenceDate: string; issueDate: string; lines: unknown[] }) {
  if (!/^\d{11}$/.test(input.issuer.ruc)) throw new Error(`RUC inválido: ${input.issuer.ruc}`);
  if (!input.issuer.legalName.trim()) throw new Error('Falta la razón social del emisor.');
  if (!new RegExp(`^${kind}-\\d{8}-\\d{1,5}$`).test(input.id)) throw new Error(`Identificador inválido para ${kind}: ${input.id}`);
  if (!DATE.test(input.referenceDate) || !DATE.test(input.issueDate)) throw new Error('Fechas con formato YYYY-MM-DD.');
  if (input.referenceDate > input.issueDate) throw new Error('La fecha de referencia no puede ser posterior a la de generación.');
  if (input.lines.length === 0) throw new Error('El lote debe tener al menos una línea.');
  if (input.lines.length > MAX_BATCH_LINES) throw new Error(`Máximo ${MAX_BATCH_LINES} líneas por lote.`);
}

function header(input: { issuer: BatchIssuer; id: string; referenceDate: string; issueDate: string }, customizationId: string): string {
  const { ruc, legalName } = input.issuer;
  return [
    '<ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent/></ext:UBLExtension></ext:UBLExtensions>',
    '<cbc:UBLVersionID>2.0</cbc:UBLVersionID>',
    `<cbc:CustomizationID>${customizationId}</cbc:CustomizationID>`,
    `<cbc:ID>${escapeXml(input.id)}</cbc:ID>`,
    `<cbc:ReferenceDate>${input.referenceDate}</cbc:ReferenceDate>`,
    `<cbc:IssueDate>${input.issueDate}</cbc:IssueDate>`,
    '<cac:Signature>',
    `<cbc:ID>${ruc}</cbc:ID>`,
    `<cac:SignatoryParty><cac:PartyIdentification><cbc:ID>${ruc}</cbc:ID></cac:PartyIdentification>`,
    `<cac:PartyName><cbc:Name>${escapeXml(legalName)}</cbc:Name></cac:PartyName></cac:SignatoryParty>`,
    '<cac:DigitalSignatureAttachment><cac:ExternalReference><cbc:URI>#SignatureSP</cbc:URI></cac:ExternalReference></cac:DigitalSignatureAttachment>',
    '</cac:Signature>',
    '<cac:AccountingSupplierParty>',
    `<cbc:CustomerAssignedAccountID>${ruc}</cbc:CustomerAssignedAccountID>`,
    '<cbc:AdditionalAccountID>6</cbc:AdditionalAccountID>',
    `<cac:Party><cac:PartyLegalEntity><cbc:RegistrationName>${escapeXml(legalName)}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party>`,
    '</cac:AccountingSupplierParty>',
  ].join('');
}

function money(value: string, field: string): string {
  if (!AMOUNT.test(value)) throw new Error(`Importe inválido en ${field}: ${value}`);
  return value;
}

/** Formato de gratuitas que corresponde a un resumen generado en `issueDate`. */
export function summaryFreeFormatFor(issueDate: string): SummaryFreeFormat {
  return issueDate >= SUMMARY_SPLIT_FREE_FROM ? 'SPLIT_2027' : 'LEGACY_05';
}

function freePayments(line: SummaryLineInput, format: SummaryFreeFormat): Array<[string, string]> {
  if (format === 'LEGACY_05') return [['05', line.gratuitas]];
  const gravadas = line.gratuitasGravadas ?? '0.00';
  const exoneradas = line.gratuitasExoneradas ?? '0.00';
  const hasBreakdown = line.gratuitasGravadas !== undefined || line.gratuitasExoneradas !== undefined || line.gratuitasInafectas !== undefined;
  const inafectas = line.gratuitasInafectas ?? (hasBreakdown ? '0.00' : line.gratuitas);
  const sum = (Number(money(gravadas, '06')) + Number(money(exoneradas, '07')) + Number(money(inafectas, '08'))).toFixed(2);
  if (sum !== money(line.gratuitas, 'gratuitas')) {
    throw new Error(`Las gratuitas de ${line.fullNumber} no cuadran: ${line.gratuitas} frente a ${sum} desglosado.`);
  }
  return [['06', gravadas], ['07', exoneradas], ['08', inafectas]];
}

function summaryLine(line: SummaryLineInput, index: number, format: SummaryFreeFormat): string {
  if (!/^[A-Z0-9]{4}-\d{1,8}$/.test(line.fullNumber)) throw new Error(`Número de comprobante inválido: ${line.fullNumber}`);
  if (line.documentType === '07' && !line.reference) throw new Error(`La nota de crédito ${line.fullNumber} necesita el comprobante que modifica.`);
  const cur = ` currencyID="${line.currency}"`;
  const payments: Array<[string, string]> = [
    ['01', line.gravadas],
    ['02', line.exoneradas],
    ['03', line.inafectas],
    ...freePayments(line, format),
  ];
  const customerName = line.customerName?.replace(/\s+/g, ' ').trim() ?? '';
  const parts = [
    '<sac:SummaryDocumentsLine>',
    `<cbc:LineID>${index + 1}</cbc:LineID>`,
    `<cbc:DocumentTypeCode>${line.documentType}</cbc:DocumentTypeCode>`,
    `<cbc:ID>${line.fullNumber}</cbc:ID>`,
    '<cac:AccountingCustomerParty>',
    `<cbc:CustomerAssignedAccountID>${escapeXml(line.customerDocNumber)}</cbc:CustomerAssignedAccountID>`,
    `<cbc:AdditionalAccountID>${escapeXml(line.customerDocType)}</cbc:AdditionalAccountID>`,
    // Campo 10.3 (desde 2027): nombre del adquiriente, de 3 a 250 caracteres.
    format === 'SPLIT_2027' && customerName.length >= 3
      ? `<cac:Party><cac:PartyLegalEntity><cbc:RegistrationName>${escapeXml(customerName.slice(0, 250))}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party>`
      : '',
    '</cac:AccountingCustomerParty>',
  ];
  if (line.reference) {
    parts.push(
      '<cac:BillingReference><cac:InvoiceDocumentReference>',
      `<cbc:ID>${escapeXml(line.reference.fullNumber)}</cbc:ID>`,
      `<cbc:DocumentTypeCode>${line.reference.documentType}</cbc:DocumentTypeCode>`,
      '</cac:InvoiceDocumentReference></cac:BillingReference>',
    );
  }
  parts.push(
    `<cac:Status><cbc:ConditionCode>${line.condition}</cbc:ConditionCode></cac:Status>`,
    `<sac:TotalAmount${cur}>${money(line.totalAmount, 'TotalAmount')}</sac:TotalAmount>`,
  );
  for (const [code, value] of payments) {
    // Gravadas siempre; el resto solo si tiene importe.
    if (code === '01' || money(value, code) !== '0.00') {
      parts.push(`<sac:BillingPayment><cbc:PaidAmount${cur}>${money(value, code)}</cbc:PaidAmount><cbc:InstructionID>${code}</cbc:InstructionID></sac:BillingPayment>`);
    }
  }
  const igv = money(line.igv, 'IGV');
  const percent = money(line.igvPercent ?? '18.00', 'igvPercent');
  parts.push(
    `<cac:TaxTotal><cbc:TaxAmount${cur}>${igv}</cbc:TaxAmount><cac:TaxSubtotal><cbc:TaxAmount${cur}>${igv}</cbc:TaxAmount>`,
    // Tasa del tributo: sin cbc:Percent SUNAT rechaza el resumen con el error 2992.
    `<cac:TaxCategory><cbc:Percent>${percent}</cbc:Percent><cac:TaxScheme><cbc:ID>1000</cbc:ID><cbc:Name>IGV</cbc:Name><cbc:TaxTypeCode>VAT</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory>`,
    '</cac:TaxSubtotal></cac:TaxTotal>',
  );
  const igvFree = money(line.igvGratuitas ?? '0.00', 'igvGratuitas');
  if (format === 'SPLIT_2027' && (igvFree !== '0.00' || (line.gratuitasGravadas ?? '0.00') !== '0.00')) {
    // IGV de las gratuitas gravadas (tributo 9996 GRA). El formato exige un importe distinto de cero.
    if (igvFree === '0.00') throw new Error(`Falta el IGV de las gratuitas gravadas de ${line.fullNumber}.`);
    parts.push(
      `<cac:TaxTotal><cbc:TaxAmount${cur}>${igvFree}</cbc:TaxAmount><cac:TaxSubtotal><cbc:TaxAmount${cur}>${igvFree}</cbc:TaxAmount>`,
      `<cac:TaxCategory><cbc:Percent>${percent}</cbc:Percent><cac:TaxScheme><cbc:ID>9996</cbc:ID><cbc:Name>GRA</cbc:Name><cbc:TaxTypeCode>FRE</cbc:TaxTypeCode></cac:TaxScheme></cac:TaxCategory>`,
      '</cac:TaxSubtotal></cac:TaxTotal>',
    );
  }
  parts.push('</sac:SummaryDocumentsLine>');
  return parts.join('');
}

/** XML SummaryDocuments-1 (resumen diario de boletas y sus notas), sin firmar. */
export function buildSummaryDocumentsXml(input: SummaryDocumentInput): string {
  checkHeader('RC', input);
  const seen = new Set<string>();
  for (const line of input.lines) {
    const key = `${line.documentType}|${line.fullNumber}`;
    if (seen.has(key)) throw new Error(`El comprobante ${line.fullNumber} aparece dos veces en el resumen.`);
    seen.add(key);
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<SummaryDocuments xmlns="${NS.summary}" xmlns:cac="${NS.cac}" xmlns:cbc="${NS.cbc}" xmlns:ds="${NS.ds}" xmlns:ext="${NS.ext}" xmlns:sac="${NS.sac}">`,
    header(input, '1.1'),
    ...input.lines.map((line, index) => summaryLine(line, index, input.freeFormat ?? summaryFreeFormatFor(input.issueDate))),
    '</SummaryDocuments>',
  ].join('');
}

/** XML VoidedDocuments-1 (comunicación de baja de facturas y sus notas), sin firmar. */
export function buildVoidedDocumentsXml(input: VoidedDocumentInput): string {
  checkHeader('RA', input);
  const seen = new Set<string>();
  const lines = input.lines.map((line, index) => {
    if (!/^[A-Z0-9]{4}$/.test(line.series)) throw new Error(`Serie inválida: ${line.series}`);
    if (!Number.isSafeInteger(line.correlative) || line.correlative < 1 || line.correlative > 99999999) {
      throw new Error(`Correlativo inválido: ${line.correlative}`);
    }
    const reason = line.reason.trim();
    if (!reason || reason.length > 100) throw new Error('El motivo de baja es obligatorio (máximo 100 caracteres).');
    const key = `${line.documentType}|${line.series}|${line.correlative}`;
    if (seen.has(key)) throw new Error(`El comprobante ${line.series}-${line.correlative} aparece dos veces en la baja.`);
    seen.add(key);
    return [
      '<sac:VoidedDocumentsLine>',
      `<cbc:LineID>${index + 1}</cbc:LineID>`,
      `<cbc:DocumentTypeCode>${line.documentType}</cbc:DocumentTypeCode>`,
      `<sac:DocumentSerialID>${line.series}</sac:DocumentSerialID>`,
      `<sac:DocumentNumberID>${line.correlative}</sac:DocumentNumberID>`,
      `<sac:VoidReasonDescription>${escapeXml(reason)}</sac:VoidReasonDescription>`,
      '</sac:VoidedDocumentsLine>',
    ].join('');
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<VoidedDocuments xmlns="${NS.voided}" xmlns:cac="${NS.cac}" xmlns:cbc="${NS.cbc}" xmlns:ds="${NS.ds}" xmlns:ext="${NS.ext}" xmlns:sac="${NS.sac}">`,
    header(input, '1.0'),
    ...lines,
    '</VoidedDocuments>',
  ].join('');
}
