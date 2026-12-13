/**
 * Notas de crédito (07) de comprobantes con transferencias gratuitas.
 * SUNAT beta aceptó (código 0) el 2026-12-13: anulación total de una factura con gratuitas, devolución solo de lo
 * cobrado, devolución solo de un obsequio (total 0.00), anulación de una factura solo gratuita y anulación de una
 * boleta con gratuitas.
 */
import { describe, expect, it } from 'vitest';
import { calculateCpe } from '../../../core/tax-engine/cpe-calculator.js';
import { validateCpeInput } from '../../../core/tax-engine/validators.js';
import type { CpeDocumentInput, CreditNoteSpecificData, ItemCalculationInput } from '../../../core/tax-engine/types.js';
import { FREE_TRANSFER_LEGEND, generateUblXml } from '../../ubl/ubl-builder.js';
import { validateUblXmlAgainstXsd } from '../../ubl/xsd-validator.js';
import { buildSummaryDocumentsXml } from '../../sunat-batch/batch-xml.js';
import { freeBreakdown } from '../../sunat-batch/sunat-batch.service.js';
import { createPersistence } from '../../../database/persistence.js';
import { CpeEmissionOrchestrator } from '../cpe-orchestrator.js';
import { generateSelfSignedCertificate } from '../../signing/certificate.service.js';
import { FakeSunat } from '../../sunat-batch/__tests__/fake-sunat.js';

const item = (affectationType: ItemCalculationInput['affectationType'], unitPrice: string, quantity = '1'): ItemCalculationInput => ({
  description: `ITEM ${affectationType}`, quantity, unitPrice, priceIncludesIgv: false, affectationType,
});

const SOLD = item('10', '100.00');
const GIFTS = [item('15', '10.00', '2'), item('21', '10.00'), item('31', '5.00')];

const note = (modifiedDocType: '01' | '03', discrepancyCode: CreditNoteSpecificData['discrepancyCode'] = '01'): CreditNoteSpecificData => ({
  modifiedDocType, modifiedDocSeries: modifiedDocType === '01' ? 'F001' : 'B001', modifiedDocCorrelative: 1,
  discrepancyCode, discrepancyReason: discrepancyCode === '01' ? 'ANULACION DE LA OPERACION' : 'DEVOLUCION POR ITEM',
});

function doc(overrides: Partial<CpeDocumentInput> = {}): CpeDocumentInput {
  return {
    company: {
      ruc: '10445533811', legalName: 'EMISOR', taxRegime: 'RMT',
      address: { ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1' },
    },
    client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE SAC' },
    cpeType: '07', series: 'FC01', correlative: 1, issueDate: '2026-12-13', currency: 'PEN', paymentMethod: 'CONTADO',
    items: [SOLD, ...GIFTS], creditNoteInfo: note('01'),
    ...overrides,
  };
}

const headerOf = (xml: string) => xml.slice(0, xml.indexOf('<cac:CreditNoteLine>'));
const subtotals = (xml: string) => [...headerOf(xml).matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)].map((m) => m[1]);
const lines = (xml: string) => [...xml.matchAll(/<cac:CreditNoteLine>([\s\S]*?)<\/cac:CreditNoteLine>/g)].map((m) => m[1]);

describe('Cálculo de la nota de crédito de un comprobante con gratuitas', () => {
  it('la anulación total devuelve lo cobrado y repite el valor referencial y el IGV referencial', () => {
    const invoice = calculateCpe(doc({ cpeType: '01', series: 'F001', creditNoteInfo: undefined }));
    const credit = calculateCpe(doc());
    expect(credit.totals).toMatchObject({
      operacionesGravadas: '100.00', montoIgv: '18.00', totalPagar: '118.00', operacionesGratuitas: '35.00', igvGratuitas: '3.60',
    });
    for (const key of ['operacionesGravadas', 'montoIgv', 'totalPagar', 'operacionesGratuitas', 'igvGratuitas'] as const) {
      expect(credit.totals[key]).toBe(invoice.totals[key]);
    }
    expect(credit.items.filter((i) => i.isGratuitous).map((i) => i.totalAmount)).toEqual(['0.00', '0.00', '0.00']);
  });

  it('una devolución solo del obsequio no devuelve dinero: total 0.00 y solo valor referencial', () => {
    const r = calculateCpe(doc({ items: [GIFTS[0]], creditNoteInfo: note('01', '07') }));
    expect(r.totals).toMatchObject({ operacionesGravadas: '0.00', montoIgv: '0.00', totalPagar: '0.00', operacionesGratuitas: '20.00', igvGratuitas: '3.60' });
  });

  it('una devolución solo de lo cobrado no arrastra gratuitas', () => {
    const r = calculateCpe(doc({ items: [SOLD], creditNoteInfo: note('01', '07') }));
    expect(r.totals).toMatchObject({ totalPagar: '118.00', operacionesGratuitas: '0.00' });
  });

  it('aplica a la nota las mismas validaciones de las líneas gratuitas', () => {
    expect(validateCpeInput(doc({ items: [item('13', '0.00')] })).join(' ')).toMatch(/valor referencial/);
    expect(validateCpeInput(doc({ items: [{ ...item('31', '10.00'), discountAmount: '1.00' }] })).join(' ')).toMatch(/no admite descuentos/);
    expect(validateCpeInput(doc())).toEqual([]);
  });
});

describe('XML de la nota de crédito con gratuitas', () => {
  it('informa 9996 GRA con su IGV referencial, la leyenda 1002, la referencia y pasa el XSD', async () => {
    const input = doc();
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toContain('<CreditNote ');
    expect(xml).toContain(`<cbc:Note languageLocaleID="1002">${FREE_TRANSFER_LEGEND}</cbc:Note>`);
    expect(xml).toMatch(/<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>F001-00000001<\/cbc:ID><cbc:DocumentTypeCode[^>]*>01</);
    const header = subtotals(xml);
    expect(header).toHaveLength(2);
    expect(header[1]).toMatch(/TaxableAmount currencyID="PEN">35\.00<[\s\S]*TaxAmount currencyID="PEN">3\.60<[\s\S]*>9996<[\s\S]*>GRA</);
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">118.00</cbc:PayableAmount>');
    const gift = lines(xml)[1];
    expect(gift).toMatch(/<cbc:CreditedQuantity[^>]*>2(\.0+)?</);
    expect(gift).toMatch(/<cbc:PriceAmount currencyID="PEN">10\.00<\/cbc:PriceAmount><cbc:PriceTypeCode[^>]*>02</);
    expect(gift).toContain('<cac:Price><cbc:PriceAmount currencyID="PEN">0.00</cbc:PriceAmount></cac:Price>');
    expect(gift).not.toContain('InvoicedQuantity');
    expect((await validateUblXmlAgainstXsd(xml, '07')).valid).toBe(true);
  });

  it('la nota de solo un obsequio paga 0.00, lleva la leyenda y pasa el XSD', async () => {
    const input = doc({ items: [item('13', '50.00')], creditNoteInfo: note('01', '07') });
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">0.00</cbc:PayableAmount>');
    expect(xml).toContain('languageLocaleID="1002"');
    expect(subtotals(xml).map((s) => s.includes('>9996<'))).toEqual([true]);
    expect((await validateUblXmlAgainstXsd(xml, '07')).valid).toBe(true);
  });

  it('una nota sin líneas gratuitas no lleva la leyenda 1002', () => {
    const input = doc({ items: [SOLD], creditNoteInfo: note('01', '07') });
    expect(generateUblXml(calculateCpe(input), input)).not.toContain('languageLocaleID="1002"');
  });
});

describe('Nota de crédito de boleta con gratuitas en el resumen diario', () => {
  const boletaNote = () => {
    const input = doc({
      series: 'BC01', client: { docType: '1', docNumber: '12345678', name: 'CLIENTE DE PRUEBA' },
      items: [SOLD, item('13', '15.00'), item('33', '8.00')], creditNoteInfo: note('03'),
    });
    const calc = calculateCpe(input);
    return { calc, breakdown: freeBreakdown({ operacionesGratuitas: calc.totals.operacionesGratuitas, rawPayload: { ...calc.sunatXmlReadyPayload, creditNoteInfo: input.creditNoteInfo } }) };
  };
  const rc = (issueDate: string) => {
    const { calc, breakdown } = boletaNote();
    return buildSummaryDocumentsXml({
      issuer: { ruc: '10445533811', legalName: 'EMISOR' }, id: `RC-${issueDate.replace(/-/g, '')}-1`, referenceDate: issueDate, issueDate,
      lines: [{
        documentType: '07', fullNumber: 'BC01-1', customerDocType: '1', customerDocNumber: '12345678', customerName: 'CLIENTE DE PRUEBA',
        condition: '1', currency: 'PEN', totalAmount: calc.totals.totalPagar, gravadas: calc.totals.operacionesGravadas,
        exoneradas: '0.00', inafectas: '0.00', gratuitas: calc.totals.operacionesGratuitas, igv: calc.totals.montoIgv,
        reference: { documentType: '03', fullNumber: 'B001-00000001' }, ...breakdown,
      }],
    });
  };

  it('obtiene el desglose de las gratuitas desde las líneas guardadas con la nota', () => {
    expect(boletaNote().breakdown).toEqual({ gratuitasGravadas: '15.00', gratuitasExoneradas: '0.00', gratuitasInafectas: '8.00', igvGratuitas: '2.70' });
  });

  it('hasta 2026 la informa con 05 y la boleta que modifica', () => {
    const xml = rc('2026-12-13');
    expect(xml).toContain('<cbc:DocumentTypeCode>07</cbc:DocumentTypeCode>');
    expect(xml).toContain('<cbc:ID>B001-00000001</cbc:ID><cbc:DocumentTypeCode>03</cbc:DocumentTypeCode>');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">23.00</cbc:PaidAmount><cbc:InstructionID>05</cbc:InstructionID>');
  });

  it('desde 2027 la desglosa en 06/08 con el IGV gratuitas 9996', () => {
    const xml = rc('2027-01-04');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">15.00</cbc:PaidAmount><cbc:InstructionID>06</cbc:InstructionID>');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">8.00</cbc:PaidAmount><cbc:InstructionID>08</cbc:InstructionID>');
    expect(xml).toMatch(/<cbc:TaxAmount currencyID="PEN">2\.70<\/cbc:TaxAmount>[\s\S]*<cbc:ID>9996<\/cbc:ID>/);
    expect(xml).toContain('<cbc:ID>B001-00000001</cbc:ID>');
  });
});

describe('Emisión de la nota de crédito con gratuitas', () => {
  it('emite factura y nota, las envía y guarda la referencia y las líneas gratuitas de la nota', async () => {
    const persistence = createPersistence({ allowMemory: true });
    const company = await persistence.companies.create({
      ruc: '10445533811', legalName: 'EMISOR DE PRUEBA', taxRegime: 'RMT', ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1',
    });
    const sunat = new FakeSunat();
    const orchestrator = new CpeEmissionOrchestrator({
      companyRepo: persistence.companies, cpeRepo: persistence.cpe, artifactRepo: persistence.cpeArtifacts,
      defaultCertData: generateSelfSignedCertificate('PRUEBA').certData, defaultEnvironment: 'beta',
    });
    const options = { sunatEnvironment: 'beta' as const, customFetchFn: sunat.fetch, sendToSunat: true, generatePdf: true, generateTicket: true, validateXsd: true };
    const client = { docType: '6' as const, docNumber: '20100070970', name: 'CLIENTE SAC' };
    const invoice = await orchestrator.emitDocument({ companyId: company.id, cpeType: '01', series: 'F001', client, items: [SOLD, ...GIFTS], paymentMethod: 'CONTADO' }, options);
    expect(invoice.status).toBe('ACEPTADO');

    const credit = await orchestrator.emitDocument({
      companyId: company.id, cpeType: '07', series: 'FC01', client, items: [GIFTS[0]], paymentMethod: 'CONTADO',
      creditNoteInfo: { ...note('01', '07'), modifiedDocCorrelative: Number(invoice.fullNumber.split('-')[1]) },
    }, options);
    expect(credit.status).toBe('ACEPTADO');
    expect(credit.calculation.totals).toMatchObject({ totalPagar: '0.00', operacionesGratuitas: '20.00' });
    expect(credit.xmlSigned).toContain('languageLocaleID="1002"');
    expect(credit.pdfA4?.subarray(0, 4).toString()).toBe('%PDF');
    expect(credit.ticket80mm?.subarray(0, 4).toString()).toBe('%PDF');

    const stored = (await persistence.cpe.findById(credit.cpeId))!;
    expect(stored.document).toMatchObject({ cpeType: '07', totalPagar: '0.00', operacionesGratuitas: '20.00' });
    expect(stored.items).toMatchObject([{ affectationType: '15', totalAmount: '0.00', igvAmount: '0.00' }]);
    const payload = stored.document.rawPayload as { creditNoteInfo?: CreditNoteSpecificData; items?: Array<{ isGratuitous?: boolean }> };
    expect(payload.creditNoteInfo).toMatchObject({ modifiedDocSeries: 'F001', modifiedDocType: '01' });
    expect(payload.items?.map((i) => i.isGratuitous)).toEqual([true]);
  }, 30_000);
});
