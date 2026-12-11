/**
 * Establecimiento anexo por empresa y cuotas de facturas al crédito:
 * se guardan, llegan al XML y se imprimen en el PDF y el ticket.
 * Corre en memoria siempre y en PostgreSQL cuando TEST_DATABASE_URL está definido.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPersistence, type Persistence } from '../../../database/persistence.js';
import { createTestDatabase, truncateAll, type TestDatabase } from '../../../database/__tests__/helpers/pg-test-database.js';
import { companyDto } from '../../../database/__tests__/fixtures.js';
import { CpeEmissionOrchestrator } from '../cpe-orchestrator.js';
import { CpePrintService } from '../../printing/pdf-renderer.js';
import { validateAndSanitizeCpe } from '../../printing/cpe-validator.js';
import { printableFromStored } from '../../reports/cpe-files.js';
import { generateSelfSignedCertificate } from '../../signing/certificate.service.js';
import type { EmitCpeRequest } from '../types.js';
import type { PrintableCpe } from '../../printing/types.js';

const certificate = generateSelfSignedCertificate().certData;
const adminUrl = process.env.TEST_DATABASE_URL;

/** Texto de un PDF con pdftotext, si está instalado (poppler). */
function pdfText(pdf: Buffer): string | null {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'ays-pdf-'));
    const file = join(dir, 'doc.pdf');
    writeFileSync(file, pdf);
    return execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
  } catch {
    return null;
  }
}

const creditInvoice = (companyId: string): EmitCpeRequest => ({
  companyId,
  cpeType: '01',
  series: 'F001',
  issueDate: '2026-12-08',
  client: { docType: '6', docNumber: '20100070970', name: 'CLIENTE CREDITO SAC' },
  paymentMethod: 'CREDITO',
  installments: [
    { amount: '100', dueDate: '2027-01-07' },
    { amount: '136.00', dueDate: '2027-02-06' },
  ],
  items: [{ description: 'SERVICIO A CREDITO', quantity: '2', unitPrice: '118.00', priceIncludesIgv: true, affectationType: '10' }],
});

const backends: Array<[string, boolean]> = [['memoria', true], ['PostgreSQL', Boolean(adminUrl)]];

describe.each(backends)('Establecimiento y cuotas (%s)', (backend, enabled) => {
  let db: TestDatabase | undefined;
  let persistence: Persistence;
  let orchestrator: CpeEmissionOrchestrator;

  beforeAll(async () => {
    if (!enabled) return;
    if (backend === 'PostgreSQL') db = await createTestDatabase(adminUrl!);
  }, 60_000);

  afterAll(async () => {
    await db?.drop();
  });

  beforeEach(async () => {
    if (!enabled) return;
    if (db) await truncateAll(db.pool);
    persistence = createPersistence(db ? { pool: db.pool } : {});
    orchestrator = new CpeEmissionOrchestrator({
      companyRepo: persistence.companies,
      cpeRepo: persistence.cpe,
      artifactRepo: persistence.cpeArtifacts,
      printService: new CpePrintService(),
      defaultCertData: certificate,
    });
  });

  it.skipIf(!enabled)('la empresa nueva queda con 0000 y se puede registrar o cambiar a un anexo', async () => {
    const company = await persistence.companies.create(companyDto());
    expect(company.establishmentCode).toBe('0000');

    const updated = await persistence.companies.update(company.id, { establishmentCode: ' 0002 ' });
    expect(updated.establishmentCode).toBe('0002');
    expect((await persistence.companies.findById(company.id))?.establishmentCode).toBe('0002');

    await expect(persistence.companies.update(company.id, { establishmentCode: '12' })).rejects.toThrow(/4 dígitos/);
    await expect(persistence.companies.create(companyDto({ ruc: '20100070970', establishmentCode: 'ABCD' }))).rejects.toThrow(/4 dígitos/);
    expect((await persistence.companies.findById(company.id))?.establishmentCode).toBe('0002');
  });

  it.skipIf(!enabled)('el XML usa el establecimiento guardado de la empresa', async () => {
    const company = await persistence.companies.create(companyDto({ establishmentCode: '0003' }));
    const result = await orchestrator.emitDocument(creditInvoice(company.id), { sendToSunat: false });
    expect(result.xmlSigned).toMatch(/<cbc:AddressTypeCode[^>]*>0003<\/cbc:AddressTypeCode>/);
  }, 30_000);

  it.skipIf(!enabled)('guarda el monto pendiente y las cuotas, y las vuelve a imprimir igual desde la base', async () => {
    const company = await persistence.companies.create(companyDto());
    const result = await orchestrator.emitDocument(creditInvoice(company.id), { sendToSunat: false });
    expect(result.xmlSigned).toContain('<cbc:PaymentMeansID>Cuota002</cbc:PaymentMeansID>');

    const stored = await persistence.cpe.findById(result.cpeId);
    expect(stored?.document.pendingAmount).toBe('236.00');
    expect(stored?.document.installments).toEqual([
      { number: 1, amount: '100.00', dueDate: '2027-01-07' },
      { number: 2, amount: '136.00', dueDate: '2027-02-06' },
    ]);

    const printable = printableFromStored(company, stored!.document, stored!.items);
    expect(printable.credit).toEqual({
      pendingAmount: 236,
      installments: [
        { number: 1, amount: 100, dueDate: '2027-01-07' },
        { number: 2, amount: 136, dueDate: '2027-02-06' },
      ],
    });
    expect(validateAndSanitizeCpe(printable).warnings).toEqual([]);

    for (const pdf of [result.pdfA4!, result.ticket80mm!, await new CpePrintService().render(printable, 'a4')]) {
      const text = pdfText(pdf);
      if (text === null) continue; // sin poppler instalado solo se comprueba que el PDF se generó
      expect(text).toContain('FORMA DE PAGO: CRÉDITO');
      expect(text).toMatch(/Monto neto pendiente/);
      expect(text).toMatch(/Cuota 001[\s\S]*2027-01-07[\s\S]*100\.00/);
      expect(text).toMatch(/Cuota 002[\s\S]*2027-02-06[\s\S]*136\.00/);
    }
  }, 30_000);

  it.skipIf(!enabled)('una factura al contado no guarda cuotas', async () => {
    const company = await persistence.companies.create(companyDto());
    const { installments: _cuotas, ...rest } = creditInvoice(company.id);
    const result = await orchestrator.emitDocument({ ...rest, paymentMethod: 'CONTADO' }, { sendToSunat: false });
    const stored = await persistence.cpe.findById(result.cpeId);
    expect(stored?.document.pendingAmount).toBeUndefined();
    expect(stored?.document.installments).toBeUndefined();
    const text = pdfText(result.pdfA4!);
    if (text !== null) {
      expect(text).toMatch(/Forma de pago:\s+Contado/);
      expect(text).not.toContain('Cuota 001');
    }
  }, 30_000);
});

describe('Validación de las cuotas en la representación impresa', () => {
  const base = (over: Partial<PrintableCpe> = {}): PrintableCpe => ({
    type: '01',
    series: 'F001',
    number: '1',
    issueDate: '2026-12-08',
    paymentMethod: 'CREDITO',
    issuer: { ruc: '10445533811', legalName: 'EMISOR', address: 'AV 1' },
    customer: { documentType: '6', documentNumber: '20100070970', name: 'CLIENTE' },
    lines: [{ quantity: 1, unitCode: 'NIU', description: 'X', unitValue: 200, unitPrice: 236, lineExtensionAmount: 200, igvAmount: 36, totalAmount: 236 }],
    totals: { taxable: 200, exempt: 0, unaffected: 0, free: 0, igv: 36, total: 236, currency: 'PEN' },
    hashCpe: 'abc=',
    credit: { pendingAmount: 236, installments: [{ number: 1, amount: 236, dueDate: '2027-01-07' }] },
    ...over,
  });

  it('acepta cuotas coherentes', () => {
    expect(validateAndSanitizeCpe(base()).errors).toEqual([]);
  });

  it('rechaza cuotas que no suman el pendiente, vencidas o en una factura al contado', () => {
    expect(validateAndSanitizeCpe(base({ credit: { pendingAmount: 236, installments: [{ number: 1, amount: 200, dueDate: '2027-01-07' }] } })).errors.join())
      .toContain('no coincide con el monto neto pendiente');
    expect(validateAndSanitizeCpe(base({ credit: { pendingAmount: 236, installments: [{ number: 1, amount: 236, dueDate: '2026-12-08' }] } })).errors.join())
      .toContain('posterior a la emisión');
    expect(validateAndSanitizeCpe(base({ paymentMethod: 'CONTADO' })).errors.join()).toContain('solo se imprimen en facturas (01) con forma de pago al crédito');
  });

  it('una factura al crédito antigua, sin cuotas guardadas, se imprime con aviso', () => {
    const result = validateAndSanitizeCpe(base({ credit: undefined }));
    expect(result.isValid).toBe(true);
    expect(result.warnings.join()).toContain('Factura al crédito sin cuotas');
  });
});
