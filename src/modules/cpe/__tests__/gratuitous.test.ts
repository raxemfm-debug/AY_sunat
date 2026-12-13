/**
 * Transferencias gratuitas: retiros gravados (11-16), exonerado (21) e inafectos (31-36).
 * Las facturas y boletas con estas estructuras fueron aceptadas por SUNAT beta (código 0) el 2026-12-11.
 */
import { describe, expect, it } from 'vitest';
import { calculateCpe } from '../../../core/tax-engine/cpe-calculator.js';
import { validateCpeInput } from '../../../core/tax-engine/validators.js';
import type { CpeDocumentInput, ItemCalculationInput } from '../../../core/tax-engine/types.js';
import { FREE_TRANSFER_LEGEND, generateUblXml } from '../../ubl/ubl-builder.js';
import { validateUblXmlAgainstXsd } from '../../ubl/xsd-validator.js';
import { buildSummaryDocumentsXml, summaryFreeFormatFor } from '../../sunat-batch/batch-xml.js';
import { freeBreakdown } from '../../sunat-batch/sunat-batch.service.js';
import type { SummaryLineInput } from '../../sunat-batch/types.js';
import { printableFromStored } from '../../reports/cpe-files.js';
import { CpePrintService } from '../../printing/pdf-renderer.js';
import type { CompanyEntity, CpeDocumentEntity, CpeItemEntity } from '../../../database/repositories/types.js';

const item = (affectationType: ItemCalculationInput['affectationType'], unitPrice: string, quantity = '1'): ItemCalculationInput => ({
  description: `ITEM ${affectationType}`, quantity, unitPrice, priceIncludesIgv: false, affectationType,
});

function doc(overrides: Partial<CpeDocumentInput> = {}): CpeDocumentInput {
  return {
    company: {
      ruc: '10445533811', legalName: 'EMISOR', taxRegime: 'RMT',
      address: { ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1' },
    },
    client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE SAC' },
    cpeType: '01', series: 'F001', correlative: 1, issueDate: '2026-12-11', currency: 'PEN', paymentMethod: 'CONTADO',
    items: [item('10', '100.00')],
    ...overrides,
  };
}

function headerSubtotals(xml: string): string[] {
  const header = xml.slice(0, xml.indexOf('<cac:InvoiceLine>'));
  return [...header.matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)].map((m) => m[1]);
}

describe('Cálculo de transferencias gratuitas', () => {
  it('no cobra nada: el valor referencial va aparte y el retiro gravado lleva IGV referencial', () => {
    const r = calculateCpe(doc({ items: [item('10', '100.00'), item('13', '10.00', '3'), item('21', '20.00'), item('31', '5.00')] }));
    expect(r.totals).toMatchObject({
      operacionesGravadas: '100.00', montoIgv: '18.00', totalPagar: '118.00',
      operacionesGratuitas: '55.00', igvGratuitas: '5.40',
    });
    const [, retiro, exo, ina] = r.items;
    expect(retiro).toMatchObject({ isGratuitous: true, baseAmount: '30.00', igvAmount: '0.00', totalAmount: '0.00', referentialIgvAmount: '5.40' });
    expect(exo).toMatchObject({ isGratuitous: true, referentialIgvAmount: '0.00', totalAmount: '0.00' });
    expect(ina).toMatchObject({ isGratuitous: true, referentialIgvAmount: '0.00', totalAmount: '0.00' });
  });

  it('una factura solo gratuita tiene total a pagar 0.00', () => {
    const r = calculateCpe(doc({ items: [item('13', '50.00')] }));
    expect(r.totals).toMatchObject({ totalPagar: '0.00', montoIgv: '0.00', operacionesGratuitas: '50.00', igvGratuitas: '9.00' });
  });

  it('exige valor referencial y no admite descuentos', () => {
    expect(validateCpeInput(doc({ items: [item('15', '0.00')] })).join(' ')).toMatch(/valor referencial/);
    expect(validateCpeInput(doc({ items: [{ ...item('31', '10.00'), discountPercentage: '10' }] })).join(' ')).toMatch(/no admite descuentos/);
    expect(validateCpeInput(doc({ items: [item('10', '100.00'), item('21', '10.00')] }))).toEqual([]);
  });
});

describe('XML UBL de gratuitas', () => {
  it('informa el subtotal 9996 GRA con su IGV referencial, precio tipo 02, precio cobrado 0 y la leyenda 1002', async () => {
    const input = doc({ items: [item('10', '100.00'), item('15', '20.00')] });
    const xml = generateUblXml(calculateCpe(input), input);
    const subtotals = headerSubtotals(xml);
    expect(subtotals).toHaveLength(2);
    expect(subtotals[1]).toMatch(/TaxableAmount currencyID="PEN">20\.00<[\s\S]*TaxAmount currencyID="PEN">3\.60<[\s\S]*>9996<[\s\S]*>GRA<[\s\S]*>FRE</);
    expect(xml).toContain(`<cbc:Note languageLocaleID="1002">${FREE_TRANSFER_LEGEND}</cbc:Note>`);
    expect(xml).toMatch(/<cbc:PriceAmount currencyID="PEN">20\.00<\/cbc:PriceAmount><cbc:PriceTypeCode[^>]*>02</);
    expect(xml).toContain('<cac:Price><cbc:PriceAmount currencyID="PEN">0.00</cbc:PriceAmount></cac:Price>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">118.00</cbc:PayableAmount>');
    expect((await validateUblXmlAgainstXsd(xml, '01')).valid).toBe(true);
  });

  it('un comprobante solo gratuito paga 0.00, no lleva leyenda si no hay gratuitas y pasa el XSD', async () => {
    const input = doc({ cpeType: '03', series: 'B001', client: { docType: '1', docNumber: '12345678', name: 'CLIENTE' }, items: [item('33', '40.00')] });
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toContain('<cbc:PayableAmount currencyID="PEN">0.00</cbc:PayableAmount>');
    expect(headerSubtotals(xml).map((s) => s.includes('>9996<'))).toEqual([true]);
    expect((await validateUblXmlAgainstXsd(xml, '03')).valid).toBe(true);
    const plain = doc();
    expect(generateUblXml(calculateCpe(plain), plain)).not.toContain('languageLocaleID="1002"');
  });
});

const rcLine = (overrides: Partial<SummaryLineInput> = {}): SummaryLineInput => ({
  documentType: '03', fullNumber: 'B001-1', customerDocType: '1', customerDocNumber: '12345678', customerName: 'CLIENTE DE PRUEBA',
  condition: '1', currency: 'PEN', totalAmount: '118.00', gravadas: '100.00', exoneradas: '0.00', inafectas: '0.00',
  gratuitas: '35.00', gratuitasGravadas: '15.00', gratuitasExoneradas: '0.00', gratuitasInafectas: '20.00', igvGratuitas: '2.70', igv: '18.00',
  ...overrides,
});
const rc = (issueDate: string, line: SummaryLineInput) => buildSummaryDocumentsXml({
  issuer: { ruc: '10445533811', legalName: 'EMISOR' }, id: `RC-${issueDate.replace(/-/g, '')}-1`, referenceDate: issueDate, issueDate, lines: [line],
});

describe('Resumen diario con gratuitas', () => {
  it('el formato cambia el 01/01/2027, cuando SUNAT desactiva el código 05', () => {
    expect(summaryFreeFormatFor('2026-12-31')).toBe('LEGACY_05');
    expect(summaryFreeFormatFor('2027-01-01')).toBe('SPLIT_2027');
  });

  it('hasta 2026 informa un solo importe con 05 y sin nombre del adquiriente', () => {
    const xml = rc('2026-12-11', rcLine());
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">35.00</cbc:PaidAmount><cbc:InstructionID>05</cbc:InstructionID>');
    expect(xml).not.toMatch(/InstructionID>0[678]</);
    expect(xml).not.toContain('>9996<');
    expect(xml).not.toContain('CLIENTE DE PRUEBA');
  });

  it('desde 2027 desglosa 06/07/08, informa el IGV gratuitas 9996 con tasa y el nombre del adquiriente', () => {
    const xml = rc('2027-01-02', rcLine());
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">15.00</cbc:PaidAmount><cbc:InstructionID>06</cbc:InstructionID>');
    expect(xml).toContain('<cbc:PaidAmount currencyID="PEN">20.00</cbc:PaidAmount><cbc:InstructionID>08</cbc:InstructionID>');
    expect(xml).not.toMatch(/InstructionID>0[57]</);
    expect(xml).toMatch(/<cac:TaxTotal><cbc:TaxAmount currencyID="PEN">2\.70<\/cbc:TaxAmount>[\s\S]*<cbc:Percent>18\.00<\/cbc:Percent><cac:TaxScheme><cbc:ID>9996<\/cbc:ID><cbc:Name>GRA</);
    expect(xml).toContain('<cac:Party><cac:PartyLegalEntity><cbc:RegistrationName>CLIENTE DE PRUEBA</cbc:RegistrationName>');
  });

  it('rechaza un desglose que no cuadra o un retiro gravado sin IGV', () => {
    expect(() => rc('2027-01-02', rcLine({ gratuitasInafectas: '10.00' }))).toThrow(/no cuadran/);
    expect(() => rc('2027-01-02', rcLine({ igvGratuitas: '0.00' }))).toThrow(/IGV de las gratuitas gravadas/);
  });

  it('obtiene el desglose de las líneas calculadas guardadas con la boleta', () => {
    const input = doc({ cpeType: '03', series: 'B001', items: [item('10', '100.00'), item('13', '15.00'), item('21', '7.00'), item('31', '20.00')] });
    const calc = calculateCpe(input);
    const breakdown = freeBreakdown({ operacionesGratuitas: calc.totals.operacionesGratuitas, rawPayload: calc.sunatXmlReadyPayload });
    expect(breakdown).toEqual({ gratuitasGravadas: '15.00', gratuitasExoneradas: '7.00', gratuitasInafectas: '20.00', igvGratuitas: '2.70' });
    expect(freeBreakdown({ operacionesGratuitas: '0.00', rawPayload: calc.sunatXmlReadyPayload })).toEqual({ gratuitasInafectas: '0.00' });
  });
});

describe('Reimpresión de gratuitas', () => {
  it('reconstruye la base referencial de la línea gratuita y la marca como gratuita', async () => {
    const input = doc({ items: [item('10', '100.00'), item('15', '10.00', '2')] });
    const calc = calculateCpe(input);
    const company = { ruc: '10445533811', legalName: 'EMISOR', addressLine: 'AV 1' } as CompanyEntity;
    const stored = {
      cpeType: '01', series: 'F001', correlative: 1, issueDate: '2026-12-11', issueTime: '10:00:00', paymentMethod: 'CONTADO',
      clientDocType: '6', clientDocNumber: '20100070970', clientName: 'CLIENTE SAC', currency: 'PEN',
      operacionesGravadas: '100.00', operacionesExoneradas: '0.00', operacionesInafectas: '0.00', operacionesGratuitas: '20.00',
      montoIgv: '18.00', totalPagar: '118.00', totalLetras: calc.totals.totalEnLetras, xmlHash: 'abc=', rawPayload: calc.sunatXmlReadyPayload,
    } as unknown as CpeDocumentEntity;
    const items = calc.items.map((it, i) => ({
      lineNumber: i + 1, description: it.description, unitCode: it.unitCode, quantity: it.quantity, unitValue: it.unitValue,
      unitPrice: it.unitPrice, affectationType: it.affectationType, igvAmount: it.igvAmount, totalAmount: it.totalAmount,
    })) as unknown as CpeItemEntity[];
    const printable = printableFromStored(company, stored, items);
    expect(printable.lines[1]).toMatchObject({ free: true, lineExtensionAmount: 20, totalAmount: 0 });
    expect(printable.lines[0].free).toBeUndefined();
    // Sin el detalle calculado, la base sale de cantidad × valor unitario.
    expect(printableFromStored(company, { ...stored, rawPayload: {} } as CpeDocumentEntity, items).lines[1].lineExtensionAmount).toBe(20);
    const service = new CpePrintService();
    const pdf = await service.render({ ...printable, qrPayload: 'x' } as typeof printable, 'a4');
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    const ticket = await service.render({ ...printable, qrPayload: 'x' } as typeof printable, 'ticket-80mm');
    expect(ticket.subarray(0, 4).toString()).toBe('%PDF');
  });
});
