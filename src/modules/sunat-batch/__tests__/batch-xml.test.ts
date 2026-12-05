import { describe, expect, it } from 'vitest';
import { DOMParser } from '@xmldom/xmldom';
import { generateSelfSignedCertificate } from '../../signing/certificate.service.js';
import { signUblXml, verifySignedXml } from '../../signing/xml-signer.js';
import { batchFileBaseName, buildSummaryDocumentsXml, buildVoidedDocumentsXml, formatBatchId } from '../batch-xml.js';
import { zipBatchXml } from '../sunat-batch.service.js';
import type { SummaryLineInput } from '../types.js';
import JSZip from 'jszip';

const issuer = { ruc: '10445533811', legalName: 'Jose Barrientos & Negocios' };
const boleta = (over: Partial<SummaryLineInput> = {}): SummaryLineInput => ({
  documentType: '03',
  fullNumber: 'B001-00000001',
  customerDocType: '1',
  customerDocNumber: '45678912',
  condition: '1',
  currency: 'PEN',
  totalAmount: '118.00',
  gravadas: '100.00',
  exoneradas: '0.00',
  inafectas: '0.00',
  gratuitas: '0.00',
  igv: '18.00',
  ...over,
});

function text(xml: string, ns: string, local: string): string[] {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  return Array.from(doc.getElementsByTagNameNS(ns, local) as unknown as ArrayLike<{ textContent: string | null }>).map((n) => n.textContent ?? '');
}
const CBC = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
const SAC = 'urn:sunat:names:specification:ubl:peru:schema:xsd:SunatAggregateComponents-1';

describe('XML de resumen diario (RC) y comunicación de baja (RA)', () => {
  it('arma identificadores y nombres de archivo oficiales', () => {
    expect(formatBatchId('RC', '2026-12-05', 1)).toBe('RC-20261205-1');
    expect(formatBatchId('RA', '2026-12-05', 12)).toBe('RA-20261205-12');
    expect(batchFileBaseName('10445533811', 'RC-20261205-1')).toBe('10445533811-RC-20261205-1');
    expect(() => formatBatchId('RC', '05/12/2026', 1)).toThrow(/Fecha/);
    expect(() => formatBatchId('RC', '2026-12-05', 0)).toThrow(/Correlativo/);
    expect(() => batchFileBaseName('123', 'RC-20261205-1')).toThrow(/RUC/);
  });

  it('genera SummaryDocuments con boleta, nota de crédito y totales por tipo de operación', () => {
    const xml = buildSummaryDocumentsXml({
      issuer,
      id: 'RC-20261205-1',
      referenceDate: '2026-12-04',
      issueDate: '2026-12-05',
      lines: [
        boleta({ exoneradas: '50.00', totalAmount: '168.00' }),
        boleta({ documentType: '07', fullNumber: 'BC01-00000001', reference: { documentType: '03', fullNumber: 'B001-00000001' } }),
      ],
    });
    expect(xml).toContain('xmlns="urn:sunat:names:specification:ubl:peru:schema:xsd:SummaryDocuments-1"');
    expect(text(xml, CBC, 'CustomizationID')).toEqual(['1.1']);
    expect(text(xml, CBC, 'ReferenceDate')).toEqual(['2026-12-04']);
    expect(text(xml, CBC, 'LineID')).toEqual(['1', '2']);
    expect(text(xml, CBC, 'ConditionCode')).toEqual(['1', '1']);
    // Línea 1: gravadas (01) y exoneradas (02); línea 2: solo gravadas.
    expect(text(xml, CBC, 'InstructionID')).toEqual(['01', '02', '01']);
    expect(text(xml, SAC, 'TotalAmount')).toEqual(['168.00', '118.00']);
    expect(xml).toContain('<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>B001-00000001</cbc:ID><cbc:DocumentTypeCode>03</cbc:DocumentTypeCode>');
    expect(xml).toContain('Jose Barrientos &amp; Negocios');
  });

  it('genera VoidedDocuments con serie, número y motivo', () => {
    const xml = buildVoidedDocumentsXml({
      issuer,
      id: 'RA-20261205-1',
      referenceDate: '2026-12-03',
      issueDate: '2026-12-05',
      lines: [{ documentType: '01', series: 'F001', correlative: 7, reason: 'Error en el RUC del cliente' }],
    });
    expect(xml).toContain('xmlns="urn:sunat:names:specification:ubl:peru:schema:xsd:VoidedDocuments-1"');
    expect(text(xml, CBC, 'CustomizationID')).toEqual(['1.0']);
    expect(text(xml, SAC, 'DocumentSerialID')).toEqual(['F001']);
    expect(text(xml, SAC, 'DocumentNumberID')).toEqual(['7']);
    expect(text(xml, SAC, 'VoidReasonDescription')).toEqual(['Error en el RUC del cliente']);
  });

  it('rechaza datos que SUNAT no aceptaría', () => {
    const base = { issuer, id: 'RC-20261205-1', referenceDate: '2026-12-04', issueDate: '2026-12-05' };
    expect(() => buildSummaryDocumentsXml({ ...base, lines: [] })).toThrow(/al menos una/);
    expect(() => buildSummaryDocumentsXml({ ...base, lines: [boleta(), boleta()] })).toThrow(/dos veces/);
    expect(() => buildSummaryDocumentsXml({ ...base, lines: [boleta({ documentType: '07' })] })).toThrow(/necesita el comprobante/);
    expect(() => buildSummaryDocumentsXml({ ...base, lines: [boleta({ igv: '18' })] })).toThrow(/Importe/);
    expect(() => buildSummaryDocumentsXml({ ...base, referenceDate: '2026-12-06', lines: [boleta()] })).toThrow(/posterior/);
    expect(() => buildSummaryDocumentsXml({ ...base, id: 'RA-20261205-1', lines: [boleta()] })).toThrow(/Identificador/);
    expect(() => buildSummaryDocumentsXml({ ...base, lines: Array.from({ length: 501 }, (_, i) => boleta({ fullNumber: `B001-${i + 1}` })) })).toThrow(/500/);
    const ra = { issuer, id: 'RA-20261205-1', referenceDate: '2026-12-04', issueDate: '2026-12-05' };
    expect(() => buildVoidedDocumentsXml({ ...ra, lines: [{ documentType: '01', series: 'F001', correlative: 1, reason: ' ' }] })).toThrow(/motivo/);
    expect(() => buildVoidedDocumentsXml({ ...ra, lines: [{ documentType: '01', series: 'F01', correlative: 1, reason: 'x' }] })).toThrow(/Serie/);
  });

  it('se firma con el mismo firmador de los comprobantes y la firma verifica', async () => {
    const { certData } = generateSelfSignedCertificate('PRUEBA RC');
    for (const xml of [
      buildSummaryDocumentsXml({ issuer, id: 'RC-20261205-1', referenceDate: '2026-12-04', issueDate: '2026-12-05', lines: [boleta()] }),
      buildVoidedDocumentsXml({ issuer, id: 'RA-20261205-1', referenceDate: '2026-12-04', issueDate: '2026-12-05', lines: [{ documentType: '01', series: 'F001', correlative: 1, reason: 'Anulación' }] }),
    ]) {
      const signed = signUblXml(xml, certData);
      expect(signed.signedXml).toMatch(/<ext:ExtensionContent><(ds:)?Signature Id="SignatureSP"/);
      expect(verifySignedXml(signed.signedXml).isValid).toBe(true);
      expect(signed.hashCpe.length).toBeGreaterThan(10);
    }
    const zipped = await zipBatchXml(issuer.ruc, 'RC-20261205-1', '<x/>');
    expect(zipped.fileName).toBe('10445533811-RC-20261205-1.zip');
    expect(Object.keys((await JSZip.loadAsync(zipped.zip)).files)).toEqual(['10445533811-RC-20261205-1.xml']);
  });
});
