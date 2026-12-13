import { describe, expect, it } from 'vitest';
import { FakeSunat } from '../../sunat-batch/__tests__/fake-sunat.js';
import { runHomologation, formatHomologationReport, HOMOLOGATION_CASES } from '../index.js';
import { SUNAT_ENDPOINTS, decodeXmlEntities, parseSoapFault } from '../../sunat-soap/soap-envelope.js';
import { calculateCpe } from '../../../core/tax-engine/cpe-calculator.js';
import { validateCpeInput } from '../../../core/tax-engine/validators.js';
import { generateUblXml } from '../../ubl/ubl-builder.js';
import { buildSummaryDocumentsXml } from '../../sunat-batch/batch-xml.js';
import type { CpeDocumentInput } from '../../../core/tax-engine/types.js';
import { generateSelfSignedCertificate } from '../../signing/certificate.service.js';

const RUC = '10445533811';
// Un solo certificado para todo el archivo: generar llaves RSA es lo más lento.
const certificate = generateSelfSignedCertificate().certData;
const fast = { pollIntervalMs: 0, maxPolls: 3, certificate };

function invoice(overrides: Partial<CpeDocumentInput> = {}): CpeDocumentInput {
  return {
    company: {
      ruc: RUC, legalName: 'EMISOR', taxRegime: 'RMT',
      address: { ubigeo: '150101', department: 'LIMA', province: 'LIMA', district: 'LIMA', addressLine: 'AV 1' },
    },
    client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE SAC' },
    cpeType: '01', series: 'F001', correlative: 1, issueDate: '2026-12-08', currency: 'PEN', paymentMethod: 'CONTADO',
    items: [{ description: 'ITEM', quantity: '2', unitPrice: '118.00', priceIncludesIgv: true, affectationType: '10' }],
    ...overrides,
  };
}

describe('Set de pruebas SUNAT beta', () => {
  it('ejecuta los diecisiete casos con MODDATOS y nunca usa producción', async () => {
    const sunat = new FakeSunat();
    const seen: string[] = [];
    // Se piden todos, incluido el resumen con gratuitas que por defecto corre solo desde 2027.
    const cases = HOMOLOGATION_CASES.map((c) => c.id);
    const report = await runHomologation({ ruc: RUC, fetchFn: sunat.fetch, ...fast, cases, onProgress: (r) => seen.push(r.caseId) });
    expect(report.results.map((r) => r.caseId)).toEqual(HOMOLOGATION_CASES.map((c) => c.id));
    expect(seen).toHaveLength(17);
    expect(report.passed).toBe(true);
    expect(report.summary).toMatchObject({ ACEPTADO: 17, total: 17 });
    expect(report.endpoint).toBe(SUNAT_ENDPOINTS.beta);
    expect(sunat.calls.length).toBeGreaterThan(0);
    expect(sunat.calls.every((c) => c.username === undefined || c.username === `${RUC}MODDATOS`)).toBe(true);
    const ra = report.results.find((r) => r.caseId === 'BAJA_FACTURA')!;
    expect(ra.document).toMatch(/^RA-\d{8}-1$/);
    expect(ra.files.map((f) => f.name)).toContain(`R-${ra.document}.xml`);
    const factura = report.results[0];
    expect(factura.files.map((f) => f.name)).toEqual([`${RUC}-01-F001-00000001.xml`, `${RUC}-01-F001-00000001.zip`, `R-${RUC}-01-F001-00000001.xml`]);
  }, 30_000);

  it('antes del 01/01/2027 omite por defecto el resumen con gratuitas, salvo que se pida', async () => {
    const now = () => new Date('2026-12-11T15:00:00Z');
    const defaults = await runHomologation({ ruc: RUC, fetchFn: new FakeSunat().fetch, ...fast, now });
    expect(defaults.results.map((r) => r.caseId)).not.toContain('RESUMEN_GRATUITA');
    expect(defaults.summary.total).toBe(16);
    const forced = await runHomologation({ ruc: RUC, fetchFn: new FakeSunat().fetch, ...fast, now, cases: ['RESUMEN_GRATUITA'] });
    expect(forced.results.map((r) => r.caseId)).toEqual(['RESUMEN_GRATUITA']);
  }, 30_000);

  it('informa rechazos sin cortar el resto y marca el set como no aprobado', async () => {
    const sunat = new FakeSunat();
    sunat.script = ['reject'];
    const report = await runHomologation({ ruc: RUC, fetchFn: sunat.fetch, ...fast, cases: ['FACTURA_CONTADO', 'BOLETA_DNI', 'BAJA_FACTURA'] });
    expect(report.results.map((r) => r.outcome)).toEqual(['RECHAZADO', 'ACEPTADO', 'ERROR']);
    expect(report.results[0].code).toBe('2017');
    expect(report.results[2].message).toContain('no fue aceptada');
    expect(report.passed).toBe(false);
    expect(formatHomologationReport(report)).toContain('hay casos por corregir');
  }, 30_000);

  it('marca como error un caso cuya dependencia no se ejecutó', async () => {
    const report = await runHomologation({ ruc: RUC, fetchFn: new FakeSunat().fetch, ...fast, cases: ['NC_FACTURA'] });
    expect(report.results[0]).toMatchObject({ outcome: 'ERROR' });
    expect(report.results[0].message).toContain('FACTURA_CONTADO');
  });

  it('las notas de crédito de gratuitas exigen que su comprobante base haya sido aceptado', async () => {
    const sunat = new FakeSunat();
    sunat.script = ['reject'];
    const report = await runHomologation({ ruc: RUC, fetchFn: sunat.fetch, ...fast, cases: ['FACTURA_GRATUITA', 'NC_FACTURA_GRATUITA', 'NC_GRATUITA_PARCIAL', 'NC_BOLETA_GRATUITA'] });
    expect(report.results.map((r) => r.outcome)).toEqual(['RECHAZADO', 'ERROR', 'ERROR', 'ERROR']);
    expect(report.results[1].message).toContain('no fue aceptado');
    expect(report.results[3].message).toContain('BOLETA_GRATUITA');
  }, 30_000);

  it('rechaza un RUC inválido antes de enviar nada', async () => {
    const sunat = new FakeSunat();
    await expect(runHomologation({ ruc: '10445533812', fetchFn: sunat.fetch })).rejects.toThrow(/RUC inválido/);
    expect(sunat.calls).toHaveLength(0);
  });
});

describe('Correcciones encontradas en SUNAT beta', () => {
  it('3030: informa el código de establecimiento anexo del emisor (0000 por defecto)', () => {
    const input = invoice();
    expect(generateUblXml(calculateCpe(input), input)).toMatch(/<cbc:ID>150101<\/cbc:ID><cbc:AddressTypeCode[^>]*>0000<\/cbc:AddressTypeCode>/);
    const anexo = invoice({ company: { ...input.company, address: { ...input.company.address, establishmentCode: '0002' } } });
    expect(generateUblXml(calculateCpe(anexo), anexo)).toContain('>0002</cbc:AddressTypeCode>');
  });

  it('3249: la factura al crédito informa monto pendiente y cuotas con vencimiento', () => {
    const input = invoice({ paymentMethod: 'CREDITO', installments: [{ amount: '100.00', dueDate: '2027-01-08' }, { amount: '136', dueDate: '2027-02-08' }] });
    const xml = generateUblXml(calculateCpe(input), input);
    expect(xml).toContain('<cbc:PaymentMeansID>Credito</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">236.00</cbc:Amount>');
    expect(xml).toContain('<cbc:PaymentMeansID>Cuota001</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">100.00</cbc:Amount><cbc:PaymentDueDate>2027-01-08</cbc:PaymentDueDate>');
    expect(xml).toContain('<cbc:PaymentMeansID>Cuota002</cbc:PaymentMeansID><cbc:Amount currencyID="PEN">136.00</cbc:Amount>');
  });

  it('valida las cuotas: obligatorias al crédito, posteriores a la emisión y que sumen el total', () => {
    expect(validateCpeInput(invoice({ paymentMethod: 'CREDITO' })).join()).toContain('3249');
    expect(validateCpeInput(invoice({ installments: [{ amount: 1, dueDate: '2027-01-01' }] })).join()).toContain('solo se indican en ventas al crédito');
    expect(validateCpeInput(invoice({ paymentMethod: 'CREDITO', installments: [{ amount: 236, dueDate: '2026-12-08' }] })).join()).toContain('posterior a la emisión');
    expect(validateCpeInput(invoice({ paymentMethod: 'CREDITO', installments: [{ amount: 0, dueDate: '2027-01-08' }] })).join()).toContain('mayor a cero');
    expect(() => calculateCpe(invoice({ paymentMethod: 'CREDITO', installments: [{ amount: '200.00', dueDate: '2027-01-08' }] }))).toThrow(/suma de las cuotas \(200.00\).*236.00/);
    expect(validateCpeInput(invoice({ cpeType: '03', series: 'B001', client: { docType: '1', docNumber: '12345678', name: 'CLIENTE FINAL' }, paymentMethod: 'CREDITO' }))).toEqual([]);
  });

  it('2992: el resumen diario informa la tasa del IGV', () => {
    const xml = buildSummaryDocumentsXml({
      issuer: { ruc: RUC, legalName: 'EMISOR' }, id: 'RC-20261208-1', referenceDate: '2026-12-08', issueDate: '2026-12-08',
      lines: [{ documentType: '03', fullNumber: 'B001-1', customerDocType: '1', customerDocNumber: '12345678', condition: '1', currency: 'PEN', totalAmount: '236.00', gravadas: '200.00', exoneradas: '0.00', inafectas: '0.00', gratuitas: '0.00', igv: '36.00' }],
    } as never);
    expect(xml).toContain('<cac:TaxCategory><cbc:Percent>18.00</cbc:Percent><cac:TaxScheme><cbc:ID>1000</cbc:ID>');
  });

  it('decodifica las entidades de los mensajes de error de SUNAT', () => {
    expect(decodeXmlEntities('informaci&#243;n &amp; c&#xF3;digo &lt;x&gt; &bogus;')).toBe('información & código <x> &bogus;');
    const fault = parseSoapFault('<s:Envelope><s:Body><s:Fault><faultcode>s:Client.3030</faultcode><faultstring>El XML no contiene informaci&#243;n</faultstring></s:Fault></s:Body></s:Envelope>');
    expect(fault).toMatchObject({ sunatErrorCode: '3030', faultString: 'El XML no contiene información' });
  });

  it('usa las rutas publicadas por SUNAT para beta y producción', () => {
    expect(SUNAT_ENDPOINTS.beta).toBe('https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService');
    expect(SUNAT_ENDPOINTS.production).toBe('https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService');
  });
});
