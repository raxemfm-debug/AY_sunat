import {
  SunatJobConflictError,
  type ISunatJobRepository,
  type SunatJobEntity,
  type SunatJobFilter,
  type SunatJobKind,
  type SunatJobSummary,
} from '../../database/repositories/sunat-job.repository.js';
import type { CompanyEntity } from '../../database/repositories/types.js';
import type { SunatBatchService } from '../sunat-batch/sunat-batch.service.js';
import type { CpeSendService } from './cpe-send.service.js';
import { DEFAULT_RETRY_POLICY, type RetryPolicy } from './retry-policy.js';

export type QueueErrorCode =
  | 'CPE_NOT_FOUND'
  | 'CPE_NOT_SENDABLE'
  | 'CPE_XML_MISSING'
  | 'BATCH_NOT_FOUND'
  | 'BATCH_NOT_SENDABLE'
  | 'JOB_NOT_FOUND'
  | 'JOB_NOT_RETRYABLE'
  | 'JOB_CONFLICT';

export class SunatQueueError extends Error {
  constructor(public readonly code: QueueErrorCode, message: string) {
    super(message);
    this.name = 'SunatQueueError';
  }
}

export interface EnqueueResult {
  job: SunatJobEntity;
  /** false: ya había un trabajo pendiente o en curso para lo mismo y se devuelve ese. */
  created: boolean;
}

/** Un pendiente que lleva más de esto vencido indica que no hay trabajador tomando la cola. */
export const OVERDUE_GRACE_MS = 2 * 60_000;

/** Encola envíos y consultas de ticket. Quien los ejecuta es SunatQueueWorker. */
export class SunatQueueService {
  readonly policy: RetryPolicy;

  constructor(
    private readonly jobs: ISunatJobRepository,
    private readonly cpeSend: CpeSendService,
    private readonly batches: SunatBatchService,
    policy: Partial<RetryPolicy> = {},
    private readonly now: () => Date = () => new Date(),
  ) {
    this.policy = { ...DEFAULT_RETRY_POLICY, ...policy };
  }

  maxAttemptsFor(kind: SunatJobKind): number {
    return kind === 'POLL_BATCH' ? this.policy.maxPolls : this.policy.maxAttempts;
  }

  private at(delayMs = 0): string {
    return new Date(this.now().getTime() + delayMs).toISOString();
  }

  /** Encola el envío (sendBill) de un comprobante firmado. */
  async enqueueCpe(company: CompanyEntity, cpeId: string, createdBy?: string): Promise<EnqueueResult> {
    const check = await this.cpeSend.check(company.id, cpeId);
    if (!check.ok) throw new SunatQueueError(check.code, check.message);
    return (await this.jobs.enqueue({
      companyId: company.id, kind: 'SEND_CPE', targetId: cpeId,
      maxAttempts: this.policy.maxAttempts, runAt: this.at(), createdBy,
    }))!;
  }

  /** Encola el envío (sendSummary) de un resumen diario o comunicación de baja. */
  async enqueueBatchSend(company: CompanyEntity, batchId: string, createdBy?: string): Promise<EnqueueResult> {
    const found = await this.batches.get(company, batchId);
    if (!found) throw new SunatQueueError('BATCH_NOT_FOUND', 'Lote no encontrado.');
    if (found.batch.status !== 'GENERADO' && found.batch.status !== 'ERROR_ENVIO') {
      throw new SunatQueueError('BATCH_NOT_SENDABLE', `El lote ${found.batch.identifier} está ${found.batch.status}; solo se envía uno GENERADO o con ERROR_ENVIO.`);
    }
    return (await this.jobs.enqueue({
      companyId: company.id, kind: 'SEND_BATCH', targetId: batchId,
      maxAttempts: this.policy.maxAttempts, runAt: this.at(), createdBy,
    }))!;
  }

  /** Programa la consulta automática del ticket de un lote EN_PROCESO. */
  async enqueuePoll(companyId: string, batchId: string, options: { delayMs?: number; onlyIfNoHistory?: boolean; createdBy?: string } = {}) {
    return this.jobs.enqueue({
      companyId, kind: 'POLL_BATCH', targetId: batchId,
      maxAttempts: this.policy.maxPolls,
      runAt: this.at(options.delayMs ?? this.policy.pollInitialDelayMs),
      onlyIfNoHistory: options.onlyIfNoHistory,
      createdBy: options.createdBy,
    });
  }

  list(company: CompanyEntity, filter?: SunatJobFilter): Promise<SunatJobEntity[]> {
    return this.jobs.list(company.id, filter);
  }

  /** Conteo por estado; `overdue` cuenta los que llevan más de `graceMs` esperando a un trabajador. */
  summary(company: CompanyEntity, graceMs = OVERDUE_GRACE_MS): Promise<SunatJobSummary> {
    const now = this.now().getTime();
    return this.jobs.summary(company.id, new Date(now - graceMs).toISOString(), new Date(now).toISOString());
  }

  async get(company: CompanyEntity, jobId: string): Promise<SunatJobEntity | null> {
    const job = await this.jobs.findById(jobId);
    return job && job.companyId === company.id ? job : null;
  }

  /** Vuelve a poner en cola un trabajo FAILED (p. ej. tras corregir la Clave SOL). */
  async retry(company: CompanyEntity, jobId: string): Promise<SunatJobEntity> {
    const job = await this.get(company, jobId);
    if (!job) throw new SunatQueueError('JOB_NOT_FOUND', 'Trabajo no encontrado.');
    if (job.status !== 'FAILED') {
      throw new SunatQueueError('JOB_NOT_RETRYABLE', `El trabajo está ${job.status}; solo se reintenta uno FAILED.`);
    }
    if (job.kind === 'SEND_CPE') {
      const check = await this.cpeSend.check(company.id, job.targetId);
      if (!check.ok) throw new SunatQueueError(check.code, check.message);
    }
    try {
      const requeued = await this.jobs.requeue(job.id, this.at(), this.maxAttemptsFor(job.kind));
      if (!requeued) throw new SunatQueueError('JOB_NOT_RETRYABLE', 'El trabajo cambió de estado; vuelve a consultarlo.');
      return requeued;
    } catch (error) {
      if (error instanceof SunatJobConflictError) {
        throw new SunatQueueError('JOB_CONFLICT', 'Ya hay otro trabajo pendiente para lo mismo.');
      }
      throw error;
    }
  }
}
