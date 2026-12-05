import type { ICpeArtifactRepository } from '../../database/repositories/cpe-artifact.repository.js';
import type { ICpeRepository } from '../../database/repositories/cpe.repository.js';
import type { CompanyEntity, CpeDatabaseStatus } from '../../database/repositories/types.js';
import { createCpeZip } from '../packaging/zip-packager.js';
import { SunatSoapClient } from '../sunat-soap/sunat-soap-client.js';
import { classifySunatCode, isTransientHttp } from './retry-policy.js';
import type { AttemptOutcome, SunatContext } from './types.js';

/** Estados desde los que un comprobante se puede (re)enviar con sendBill. */
export const SENDABLE_CPE_STATUSES: readonly CpeDatabaseStatus[] = ['FIRMADO_XML', 'ENVIADO_SUNAT'];
const FINAL_STATUSES: readonly CpeDatabaseStatus[] = ['ACEPTADO', 'ACEPTADO_CON_OBSERVACIONES', 'RECHAZADO', 'DE_BAJA'];

export type CpeSendCheck =
  | { ok: true }
  | { ok: false; code: 'CPE_NOT_FOUND' | 'CPE_NOT_SENDABLE' | 'CPE_XML_MISSING'; message: string };

/**
 * Envía con sendBill un comprobante ya firmado y guardado, y aplica la CDR.
 * No vuelve a firmar: reenvía exactamente el mismo XML (mismo hash que el impreso).
 */
export class CpeSendService {
  constructor(
    private readonly cpeRepo: ICpeRepository,
    private readonly artifacts: ICpeArtifactRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** ¿Se puede encolar este comprobante? */
  async check(companyId: string, cpeId: string): Promise<CpeSendCheck> {
    const aggregate = await this.cpeRepo.findById(cpeId);
    if (!aggregate || aggregate.document.companyId !== companyId) {
      return { ok: false, code: 'CPE_NOT_FOUND', message: 'Comprobante no encontrado.' };
    }
    const { document } = aggregate;
    if (!SENDABLE_CPE_STATUSES.includes(document.status)) {
      return {
        ok: false,
        code: 'CPE_NOT_SENDABLE',
        message: `El comprobante ${document.fullNumber} está ${document.status}; solo se envía uno FIRMADO_XML o ENVIADO_SUNAT.`,
      };
    }
    if (!(await this.artifacts.find(cpeId))) {
      return {
        ok: false,
        code: 'CPE_XML_MISSING',
        message: `No hay XML firmado guardado para ${document.fullNumber} (se emitió antes de la cola). Emítelo de nuevo o envíalo al emitir.`,
      };
    }
    return { ok: true };
  }

  async send(company: CompanyEntity, cpeId: string, ctx: SunatContext): Promise<AttemptOutcome> {
    const aggregate = await this.cpeRepo.findById(cpeId);
    if (!aggregate || aggregate.document.companyId !== company.id) {
      return { kind: 'FAILED', code: 'CPE_NOT_FOUND', message: 'Comprobante no encontrado.' };
    }
    const doc = aggregate.document;
    // Otro envío ya lo resolvió (p. ej. el envío al emitir): no se repite.
    if (FINAL_STATUSES.includes(doc.status)) {
      return { kind: 'DONE', result: `Sin envío: el comprobante ya está ${doc.status}.` };
    }
    if (!SENDABLE_CPE_STATUSES.includes(doc.status)) {
      return { kind: 'FAILED', code: 'CPE_NOT_SENDABLE', message: `El comprobante está ${doc.status}.` };
    }
    const artifact = await this.artifacts.find(cpeId);
    if (!artifact) {
      return { kind: 'FAILED', code: 'CPE_XML_MISSING', message: `No hay XML firmado guardado para ${doc.fullNumber}.` };
    }

    const { zipBuffer, zipFileName } = await createCpeZip(
      { ruc: company.ruc, cpeType: doc.cpeType as '01' | '03' | '07', series: doc.series, correlative: doc.correlative },
      artifact.xmlSigned,
    );
    const client = new SunatSoapClient({
      credentials: {
        ruc: company.ruc,
        // MODDATOS/moddatos es el usuario genérico de homologación: solo en beta.
        username: ctx.sol?.usuarioSol ?? 'MODDATOS',
        password: ctx.sol?.claveSol ?? 'moddatos',
      },
      environment: ctx.environment,
      fetchFn: ctx.fetchFn,
      customUrl: ctx.customUrl,
    });
    const result = await client.sendBillZip(zipFileName, zipBuffer);
    const now = this.now().toISOString();

    if (result.cdr) {
      await this.artifacts.attachCdr(cpeId, result.cdr.xmlContent);
      const status: CpeDatabaseStatus = result.status === 'ACCEPTED'
        ? 'ACEPTADO'
        : result.status === 'ACCEPTED_WITH_OBSERVATIONS' ? 'ACEPTADO_CON_OBSERVACIONES' : 'RECHAZADO';
      await this.cpeRepo.updateStatus(cpeId, {
        status,
        sunatResponseCode: result.cdr.responseCode,
        sunatDescription: result.cdr.description || result.message,
        cdrReceivedAt: now,
      });
      return { kind: 'DONE', result: `${status} (${result.cdr.responseCode}): ${result.cdr.description || result.message}` };
    }

    if (result.status === 'NETWORK_ERROR') {
      await this.cpeRepo.updateStatus(cpeId, { status: 'ENVIADO_SUNAT', sunatDescription: result.message });
      return { kind: 'RETRY', code: 'NETWORK_ERROR', message: result.message };
    }

    // SOAP Fault o respuesta sin CDR.
    const code = result.fault?.sunatErrorCode;
    const kind = code ? classifySunatCode(code) : isTransientHttp(result.httpStatusCode) ? 'TRANSIENT' : classifySunatCode(undefined);
    const label = code ?? (result.httpStatusCode ? `HTTP_${result.httpStatusCode}` : 'SOAP_FAULT');
    if (kind === 'REJECTED') {
      await this.cpeRepo.updateStatus(cpeId, { status: 'RECHAZADO', sunatResponseCode: code, sunatDescription: result.message });
      return { kind: 'DONE', result: `RECHAZADO (${code}): ${result.message}` };
    }
    if (kind === 'TRANSIENT') {
      await this.cpeRepo.updateStatus(cpeId, { status: 'ENVIADO_SUNAT', sunatResponseCode: code, sunatDescription: result.message });
      return { kind: 'RETRY', code: label, message: result.message };
    }
    // Algo a corregir: el comprobante queda firmado para reenviarlo después.
    await this.cpeRepo.updateStatus(cpeId, { status: 'FIRMADO_XML', sunatResponseCode: code, sunatDescription: result.message });
    return { kind: 'FAILED', code: label, message: result.message };
  }
}
