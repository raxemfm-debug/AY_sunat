/**
 * Afectaciones exonerada (20) e inafecta (30) y boletas a clientes varios (tipo de documento 0).
 * Las estructuras de estos XML fueron aceptadas por SUNAT beta (código 0) el 2026-12-11.
 */
import { describe, expect, it } from 'vitest';
import { calculateCpe } from '../../../core/tax-engine/cpe-calculator.js';
import { validateCpeInput } from '../../../core/tax-engine/validators.js';
import type { CpeDocumentInput, ItemCalculationInput } from '../../../core/tax-engine/types.js';
import { generateUblXml } from '../../ubl/ubl-builder.js';
import { validateUblXmlAgainstXsd } from '../../ubl/xsd-validator.js';
import { buildSummaryDocumentsXml } from '../../sunat-batch/batch-xml.js';
import { customerDocument } from '../../printing/pdf-renderer.js';

const item = (affectationType: ItemCalculationInput['affectationType'], unitPrice: string): ItemCalculationInput => ({
  description: `ITEM ${affectationType}`, quantity: '1', unitPrice, priceIncludesIgv: true, affectationType,
});

function doc(overrides: Partial<CpeDocumentInput> = {}): CpeDocumentInput {
  return {
    company: {
      ruc: '10445533811', legalName: 'EMISOR', taxRegime: 'RMT',
      address: { ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1' },
    },
    client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE SAC' },
    cpeType: '01', series: 'F001', correlative: 1, issueDate: '2026-12-11', currency: 'PEN', paymentMethod: 'CONTADO',
    items: [item('10', '118.00')],
    ...overrides,
  };
}

const VARIOS = { docType: '0' as const, docNumber: '00000000', name: 'CLIENTES VARIOS' };

/** Bloques <cac:TaxSubtotal> del TaxTotal de cabecera (antes de las líneas). */
function headerSubtotals(xml: string): string[] {
  const header = xml.slice(0, xml.indexOf('<cac:InvoiceLine>'));
  return [...header.matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)].map((m) => m[1]);
}

describe('Exoneradas (20) e inafectas (30)', () => {
  it('calcula sin IGV y suma cada afectación en su total', () => {
    const r = calculateCpe(doc({ items: [item('10', '118.00'), item('20', '100.00'), item('30', '50.00')] }));
    expect(r.totals).toMatchObject({
      operacionesGravadas: '100.00', operacionesExoneradas: '100.00', operacionesInafectas: '50.00',
      montoIgv: '18.00', subTotal: '250.00', totalPagar: '268.00',
    });
    expect(r.items.map((i) => [i.unitValue, i.unitPrice, i.igvAmount])).toEqual([
      ['100.00', '118.00', '18.00'], ['100.00', '100.00', '0.00'], ['50.00', '50.00', '0.00'],
    ]);
  });

  it('el XML lleva un subtotal por tributo: 1000 IGV, 9997 EXO y 9998 INA, y pasa el XSD', async () => {
    const input = doc({ items: [item('10', '118.00'), item('20', '100.00'), item('30', '50.00')] });
    const xml = generateUblXml(calculateCpe(input), input);
    const subtotals = headerSubtotals(xml);
    expect(subtotals).toHaveLength(3);
    expect(subtotals[0]).toMatch(/TaxableAmount currencyID="PEN">100\.00<[\s\S]*TaxAmount currencyID="PEN">18\.00<[\s\S]*>1000<[\s\S]*>IGV<[\s\S]*>VAT</);
    expect(subtotals[1]).toMatch(/TaxableAmount currencyID="PEN">100\.00<[\s\S]*TaxAmount currencyID="PEN">0\.00<[\s\S]*>9997<[\s\S]*>EXO<[\s\S]*>VAT</);
    expect(subtotals[2]).toMatch(/TaxableAmount currencyID="PEN">50\.00<[\s\S]*TaxAmount currencyID="PEN">0\.00<[\s\S]*>9998<[\s\S]*>INA<[\s\S]*>FRE</);
    expect(xml).toMatch(/<cbc:TaxExemptionReasonCode[^>]*>20<\/cbc:TaxExemptionReasonCode>\s*<cac:TaxScheme><cbc:ID[^>]*>9997</);
    expect(xml).toMatch(/<cbc:TaxExemptionReasonCode[^>]*>30<\/cbc:TaxExemptionReasonCode>\s*<cac:TaxScheme><cbc:ID[^>]*>9998</);
    expect(xml).toContain('<cbc:LineExtensionAmount currencyID="PEN">250.00</cbc:LineExtensionAmount>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">268.00</cbc:PayableAmount>');
    expect((await validateUblXmlAgainstXsd(xml, '01')).valid).toBe(true);
  });

  it('un comprobante solo exonerado no informa IGV en la cabecera', () => {
    const input = doc({ items: [item('20', '100.00')] });
    const subtotals = headerSubtotals(generateUblXml(calculateCpe(input), input));
    expect(subtotals).toHaveLength(1);
    expect(subtotals[0]).toContain('>9997<');
  });

  it('la nota de crédito de una factura exonerada usa el mismo tributo', () => {
    const input = doc({
      cpeType: '07', series: 'FC01', items: [item('20', '100.00')],
      creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: 1, discrepancyCode: '01', discrepancyReason: 'ANULACION' },
    });
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toContain('<cac:CreditNoteLine>');
    expect(xml).toMatch(/>9997<\/cbc:ID><cbc:Name>EXO</);
  });

  it('rechaza con un mensaje claro la afectación que aún no genera (IVAP)', () => {
    const input = doc({ items: [item('17', '100.00')] });
    expect(() => generateUblXml(calculateCpe(input), input)).toThrow(/aún no está implementada/);
  });

  it('una exportación (40) a un cliente con RUC se rechaza antes de generar el XML (SUNAT 2800)', () => {
    const input = doc({ items: [item('40', '100.00')] });
    expect(() => calculateCpe(input)).toThrow(/no admite cliente con RUC/);
  });

  it('el resumen diario informa exoneradas (02) e inafectas (03) de la boleta', () => {
    const xml = buildSummaryDocumentsXml({
      issuer: { ruc: '10445533811', legalName: 'EMISOR' }, id: 'RC-20261211-1', referenceDate: '2026-12-11', issueDate: '2026-12-11',
      lines: [{ documentType: '03', fullNumber: 'B001-1', customerDocType: '0', customerDocNumber: '00000000', condition: '1', currency: 'PEN', totalAmount: '80.00', gravadas: '0.00', exoneradas: '50.00', inafectas: '30.00', gratuitas: '0.00', igv: '0.00' }],
    } as never);
    expect(xml).toContain('<cbc:AdditionalAccountID>0</cbc:AdditionalAccountID>');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">50.00</cbc:PaidAmount><cbc:InstructionID>02</cbc:InstructionID>');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">30.00</cbc:PaidAmount><cbc:InstructionID>03</cbc:InstructionID>');
  });
});

describe('Clientes varios (boleta sin documento)', () => {
  const boleta = (overrides: Partial<CpeDocumentInput> = {}) => doc({ cpeType: '03', series: 'B001', client: VARIOS, ...overrides });

  it('emite una boleta de hasta S/ 700 sin identificar al cliente', () => {
    const input = boleta({ items: [item('10', '700.00')] });
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toMatch(/<cbc:ID schemeID="0"[^>]*>00000000<\/cbc:ID>/);
    expect(xml).toContain('<cbc:RegistrationName>CLIENTES VARIOS</cbc:RegistrationName>');
  });

  it('por encima de S/ 700 exige identificar al cliente, también en dólares', () => {
    expect(() => calculateCpe(boleta({ items: [item('10', '700.01')] }))).toThrow(/más de S\/ 700\.00 .*700\.01/);
    expect(() => calculateCpe(boleta({ currency: 'USD', exchangeRate: '3.750', items: [item('10', '190.00')] }))).toThrow(/712\.50/);
    expect(calculateCpe(boleta({ currency: 'USD', exchangeRate: '3.750', items: [item('10', '186.00')] })).totals.totalPagar).toBe('186.00');
    expect(calculateCpe(boleta({ client: { docType: '1', docNumber: '12345678', name: 'CLIENTE FINAL' }, items: [item('10', '5000.00')] })).totals.totalPagar).toBe('5000.00');
  });

  it('la factura y su nota de crédito exigen RUC', () => {
    expect(validateCpeInput(doc({ client: VARIOS })).join()).toContain('exigen un cliente con RUC');
    expect(validateCpeInput(doc({ client: { docType: '1', docNumber: '12345678', name: 'CLIENTE FINAL' } })).join()).toContain('exigen un cliente con RUC');
    const nc = doc({
      cpeType: '07', series: 'FC01', client: { docType: '1', docNumber: '12345678', name: 'CLIENTE FINAL' },
      creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: 1, discrepancyCode: '01', discrepancyReason: 'ANULACION' },
    });
    expect(validateCpeInput(nc).join()).toContain('exigen un cliente con RUC');
    expect(validateCpeInput({ ...nc, series: 'BC01', client: VARIOS, creditNoteInfo: { ...nc.creditNoteInfo!, modifiedDocType: '03', modifiedDocSeries: 'B001' } })).toEqual([]);
  });

  it('SUNAT 2022: el nombre del cliente necesita al menos 3 caracteres', () => {
    expect(validateCpeInput(boleta({ client: { ...VARIOS, name: 'XY' } })).join()).toContain('al menos 3 caracteres');
    expect(validateCpeInput(boleta({ client: { ...VARIOS, name: 'XYZ' } }))).toEqual([]);
  });

  it('el PDF y el ticket muestran el documento con su nombre, o "Sin documento"', () => {
    expect(customerDocument({ documentType: '0', documentNumber: '00000000' })).toBe('Sin documento');
    expect(customerDocument({ documentType: '1', documentNumber: '12345678' })).toBe('DNI 12345678');
    expect(customerDocument({ documentType: '6', documentNumber: '20100070970' })).toBe('RUC 20100070970');
  });
});
