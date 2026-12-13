/**
 * Exportación (afectación 40, tributo 9995 EXP): facturas 0200/0201/0208 y sus notas de crédito.
 * Estas estructuras fueron aceptadas por SUNAT beta (código 0) el 2026-12-12.
 */
import { describe, expect, it } from 'vitest';
import { calculateCpe } from '../../../core/tax-engine/cpe-calculator.js';
import { validateCpeInput } from '../../../core/tax-engine/validators.js';
import type { CpeDocumentInput, ItemCalculationInput } from '../../../core/tax-engine/types.js';
import { generateUblXml } from '../../ubl/ubl-builder.js';
import { validateUblXmlAgainstXsd } from '../../ubl/xsd-validator.js';

const item = (affectationType: ItemCalculationInput['affectationType'] = '40', unitPrice = '250.00', quantity = '10'): ItemCalculationInput => ({
  description: 'CAFE ORGANICO EN GRANO', quantity, unitPrice, priceIncludesIgv: false, affectationType,
});
const FOREIGN = { docType: '0' as const, docNumber: 'US-99887766', name: 'ACME IMPORTS LLC', address: '100 MAIN STREET, MIAMI FL', countryCode: 'US' };

function doc(overrides: Partial<CpeDocumentInput> = {}): CpeDocumentInput {
  return {
    company: {
      ruc: '10445533811', legalName: 'EMISOR', taxRegime: 'RMT',
      address: { ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1' },
    },
    client: FOREIGN,
    cpeType: '01', series: 'F001', correlative: 1, issueDate: '2026-12-12', currency: 'USD', exchangeRate: '3.750', paymentMethod: 'CONTADO',
    items: [item()],
    ...overrides,
  };
}
const creditNote = (overrides: Partial<CpeDocumentInput> = {}) => doc({
  cpeType: '07', series: 'FC01', items: [item('40', '250.00', '2')],
  creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: 1, discrepancyCode: '07', discrepancyReason: 'DEVOLUCION' },
  ...overrides,
});
const xmlOf = (input: CpeDocumentInput) => generateUblXml(calculateCpe(input), input);
const header = (xml: string) => xml.slice(0, xml.search(/<cac:(Invoice|CreditNote)Line>/));

describe('Cálculo de la exportación', () => {
  it('va en su propio total, sin IGV, y no se mezcla con inafectas', () => {
    const r = calculateCpe(doc());
    expect(r.totals).toMatchObject({
      operacionesExportacion: '2500.00', operacionesInafectas: '0.00', operacionesGravadas: '0.00', montoIgv: '0.00', subTotal: '2500.00', totalPagar: '2500.00',
    });
    expect(r.items[0]).toMatchObject({ igvAmount: '0.00', totalAmount: '2500.00' });
  });

  it('guarda el tipo de operación (0200 por defecto) y los países en el payload', () => {
    expect(calculateCpe(doc()).sunatXmlReadyPayload).toMatchObject({ profileID: '0200', clientCountryCode: 'US' });
    const service = calculateCpe(doc({ operationType: '0208', serviceUseCountry: 'CL', items: [item('40', '1500.00', '1')] }));
    expect(service.sunatXmlReadyPayload).toMatchObject({ profileID: '0208', serviceUseCountry: 'CL' });
  });
});

describe('XML de la exportación', () => {
  it('factura de bienes 0200: tributo 9995 EXP, adquirente no domiciliado con país y XSD válido', async () => {
    const xml = xmlOf(doc());
    expect(xml).toMatch(/<cbc:ProfileID[^>]*>0200<\/cbc:ProfileID>/);
    expect(xml).toMatch(/listID="0200"[^>]*>01<\/cbc:InvoiceTypeCode>/);
    const h = header(xml);
    expect(h).toMatch(/<cbc:TaxableAmount currencyID="USD">2500\.00<\/cbc:TaxableAmount><cbc:TaxAmount currencyID="USD">0\.00<\/cbc:TaxAmount>[\s\S]*?<cbc:ID[^>]*>9995<\/cbc:ID><cbc:Name>EXP<\/cbc:Name><cbc:TaxTypeCode>FRE<\/cbc:TaxTypeCode>/);
    expect(h).not.toMatch(/>9998</);
    expect(h).toMatch(/<cbc:ID schemeID="0"[^>]*>US-99887766<\/cbc:ID>/);
    expect(h).toMatch(/<cbc:IdentificationCode[^>]*>US<\/cbc:IdentificationCode>/);
    expect(xml).toMatch(/<cbc:TaxExemptionReasonCode[^>]*>40<\/cbc:TaxExemptionReasonCode>/);
    expect(h).toContain('<cbc:PayableAmount currencyID="USD">2500.00</cbc:PayableAmount>');
    expect(h).not.toContain('<cac:Delivery>');
    const result = await validateUblXmlAgainstXsd(xml, '01');
    expect(result.errors).toEqual([]);
  });

  it('servicio 0201/0208: incluye el país de uso del servicio (Delivery)', async () => {
    for (const operationType of ['0201', '0208'] as const) {
      const xml = xmlOf(doc({ operationType, serviceUseCountry: 'cl', items: [item('40', '1500.00', '1')] }));
      expect(xml).toMatch(new RegExp(`<cbc:ProfileID[^>]*>${operationType}</cbc:ProfileID>`));
      expect(xml).toMatch(/<cac:Delivery><cac:DeliveryLocation><cac:Address><cac:Country><cbc:IdentificationCode[^>]*>CL<\/cbc:IdentificationCode>/);
      expect((await validateUblXmlAgainstXsd(xml, '01')).errors).toEqual([]);
    }
  });

  it('el adquirente sin país ni dirección no lleva RegistrationAddress', () => {
    const xml = xmlOf(doc({ client: { docType: '0', docNumber: 'DE123456789', name: 'GMBH IMPORT' }, currency: 'PEN', exchangeRate: undefined }));
    expect(header(xml).split('<cac:AccountingCustomerParty>')[1]).not.toContain('RegistrationAddress');
  });

  it('nota de crédito de exportación (07 y 11): 9995 EXP, sin tipo de operación de exportación y XSD válido', async () => {
    for (const discrepancyCode of ['07', '11'] as const) {
      const input = creditNote({ creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: 1, discrepancyCode, discrepancyReason: 'AJUSTE' } });
      const xml = xmlOf(input);
      expect(xml).toContain('<CreditNote');
      expect(xml).not.toMatch(/>0200</);
      expect(header(xml)).toMatch(/>500\.00<\/cbc:TaxableAmount>[\s\S]*?>9995<\/cbc:ID><cbc:Name>EXP</);
      expect((await validateUblXmlAgainstXsd(xml, '07')).errors).toEqual([]);
    }
  });
});

describe('Validación de la exportación', () => {
  const errors = (input: CpeDocumentInput) => validateCpeInput(input).join(' ');

  it('acepta las estructuras probadas en beta', () => {
    expect(validateCpeInput(doc())).toEqual([]);
    expect(validateCpeInput(doc({ operationType: '0201', serviceUseCountry: 'CL' }))).toEqual([]);
    expect(validateCpeInput(doc({ client: { docType: '7', docNumber: 'AB1234567', name: 'JOHN SMITH' } }))).toEqual([]);
    expect(validateCpeInput(creditNote())).toEqual([]);
  });

  it('solo en factura y con adquirente sin RUC e identificado', () => {
    expect(errors(doc({ cpeType: '03', series: 'B001' }))).toMatch(/se emite con factura/);
    expect(errors(doc({ client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE SAC' } }))).toMatch(/RUC/);
    expect(errors(doc({ client: { docType: '0', docNumber: '00000000', name: 'CLIENTES VARIOS' } }))).toMatch(/identificar al adquirente/);
  });

  it('todas las líneas 40, sin descuento global', () => {
    expect(errors(doc({ items: [item(), item('10', '100.00', '1')] }))).toMatch(/todas las líneas deben tener afectación 40/);
    expect(errors(doc({ items: [item(), item('31', '5.00', '1')] }))).toMatch(/todas las líneas/);
    expect(errors(doc({ globalDiscountAmount: '10.00' }))).toMatch(/descuento global/);
  });

  it('país del servicio: obligatorio en 0201/0208, distinto de PE y no en 0200', () => {
    expect(errors(doc({ operationType: '0208' }))).toMatch(/exige el país de uso/);
    expect(errors(doc({ operationType: '0201', serviceUseCountry: 'PE' }))).toMatch(/distinto de PE/);
    expect(errors(doc({ serviceUseCountry: 'CL' }))).toMatch(/solo se indica en las exportaciones de servicios 0201 y 0208/);
  });

  it('rechaza los tipos que exigen datos que aún no se generan (p. ej. hospedaje 0202)', () => {
    expect(errors(doc({ operationType: '0202' }))).toMatch(/0202 todavía no está implementada/);
    expect(errors(doc({ operationType: '0299' as never }))).toMatch(/inválido/);
  });

  it('la nota de crédito toma el tipo de operación de la factura y modifica una factura', () => {
    expect(errors(creditNote({ operationType: '0200' }))).toMatch(/los toma de la factura/);
    expect(errors(creditNote({ creditNoteInfo: { modifiedDocType: '03', modifiedDocSeries: 'B001', modifiedDocCorrelative: 1, discrepancyCode: '07', discrepancyReason: 'X' } }))).toMatch(/debe modificar una factura/);
    expect(errors(doc({ cpeType: '07', series: 'FC01', client: { docType: '6', docNumber: '20100070970', name: 'C SAC' }, items: [item('10', '10.00', '1')], creditNoteInfo: { modifiedDocType: '01', modifiedDocSeries: 'F001', modifiedDocCorrelative: 1, discrepancyCode: '11', discrepancyReason: 'X' } }))).toMatch(/tipo 11/);
  });
});
