import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { ICompanyRepository } from '../../database/repositories/company.repository.js';
import type { ISunatBatchRepository } from '../../database/repositories/sunat-batch.repository.js';
import type { ISunatJobRepository, SunatJobEntity } from '../../database/repositories/sunat-job.repository.js';
import type { CompanyEntity } from '../../database/repositories/types.js';
import { SunatBatchError, type SunatBatchService } from '../sunat-batch/sunat-batch.service.js';
import type { CpeSendService } from './cpe-send.service.js';
import { classifySunatCode, pollDelayMs, retryDelayMs, type RetryPolicy } from './retry-policy.js';
import type { SunatQueueService } from './sunat-queue.service.js';
import { SunatContextError, type AttemptOutcome, type SunatContext } from './types.js';

export interface QueueLogger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface SunatQueueWorkerDeps {
  jobs: ISunatJobRepository;
  queue: SunatQueueService;
  companies: ICompanyRepository;
  batchRepo: ISunatBatchRepository;
  batches: SunatBatchService;
  cpeSend: CpeSendService;
  /** Credenciales y entorno SUNAT de la empresa; lanza SunatContextError si no se puede enviar. */
  contextFor(company: CompanyEntity): Promise<SunatContext>;
}

export interface SunatQueueWorkerOptions {
  workerId?: string;
  /** Trabajos por vuelta (se procesan en paralelo). */
  batchSize?: number;
  /** Tiempo que un trabajador reserva un trabajo; si se cae, otro lo retoma al vencer. */
  leaseMs?: number;
  /** Espera entre vueltas cuando no hay trabajo. */
  intervalMs?: number;
  /** Los trabajos DONE se borran tras este tiempo. */
  keepDoneMs?: number;
  now?: () => Date;
  random?: () => number;
  logger?: QueueLogger;
}

export interface RunSummary {
  claimed: number;
  done: number;
  retried: number;
  failed: number;
  /** Consultas de ticket programadas para lotes EN_PROCESO que no tenían ninguna. */
  pollsScheduled: number;
}

type HandlerOutcome = AttemptOutcome | { kind: 'IN_PROCESS'; result: string; message?: string };

const SILENT: QueueLogger = { info: () => undefined, error: () => undefined };

/** Mensaje de error sin pilas ni datos internos, recortado para guardarlo. */
function safeMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 500);
}

/**
 * Ejecuta la cola: envía comprobantes y lotes, reintenta con espera creciente y consulta
 * los tickets hasta que SUNAT responda. Se pueden correr varios a la vez.
 */
export class SunatQueueWorker {
  readonly workerId: string;
  private readonly batchSize: number;
  private readonly leaseMs: number;
  private readonly intervalMs: number;
  private readonly keepDoneMs: number;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly logger: QueueLogger;
  private readonly policy: RetryPolicy;
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private stopped = true;
  private lastPurge = 0;

  constructor(private readonly deps: SunatQueueWorkerDeps, options: SunatQueueWorkerOptions = {}) {
    this.workerId = options.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.batchSize = options.batchSize ?? 5;
    this.leaseMs = options.leaseMs ?? 5 * 60_000;
    this.intervalMs = options.intervalMs ?? 5_000;
    this.keepDoneMs = options.keepDoneMs ?? 30 * 24 * 60 * 60_000;
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? Math.random;
    this.logger = options.logger ?? SILENT;
    this.policy = deps.queue.policy;
  }

  /** Una vuelta: programa consultas pendientes, toma trabajos vencidos y los ejecuta. */
  async runOnce(): Promise<RunSummary> {
    const summary: RunSummary = { claimed: 0, done: 0, retried: 0, failed: 0, pollsScheduled: 0 };
    summary.pollsScheduled = await this.scheduleMissingPolls();

    const now = this.now();
    const jobs = await this.deps.jobs.claimDue(
      now.toISOString(), this.batchSize, this.workerId, new Date(now.getTime() + this.leaseMs).toISOString(),
    );
    summary.claimed = jobs.length;
    const results = await Promise.all(jobs.map((job) => this.process(job)));
    for (const result of results) summary[result]++;
    return summary;
  }

  /** Lotes enviados (también a mano o antes de la cola) quedan con su consulta automática. */
  private async scheduleMissingPolls(): Promise<number> {
    let scheduled = 0;
    for (const batch of await this.deps.batchRepo.listInProcess(100)) {
      const created = await this.deps.queue.enqueuePoll(batch.companyId, batch.id, { delayMs: 0, onlyIfNoHistory: true });
      if (created?.created) scheduled++;
    }
    return scheduled;
  }

  private async process(job: SunatJobEntity): Promise<'done' | 'retried' | 'failed'> {
    let outcome: HandlerOutcome;
    try {
      const company = await this.deps.companies.findById(job.companyId);
      if (!company) {
        outcome = { kind: 'FAILED', code: 'COMPANY_NOT_FOUND', message: 'La empresa ya no existe.' };
      } else {
        const ctx = await this.deps.contextFor(company);
        outcome = job.kind === 'SEND_CPE'
          ? await this.deps.cpeSend.send(company, job.targetId, ctx)
          : job.kind === 'SEND_BATCH'
            ? await this.sendBatch(company, job, ctx)
            : await this.pollBatch(company, job, ctx);
      }
    } catch (error) {
      outcome = error instanceof SunatContextError
        ? { kind: 'FAILED', code: error.code, message: error.message }
        : { kind: 'RETRY', code: 'INTERNAL_ERROR', message: safeMessage(error) };
      if (!(error instanceof SunatContextError)) this.logger.error(`[cola SUNAT] ${job.kind} ${job.targetId}`, error);
    }
    return this.apply(job, outcome);
  }

  private async apply(job: SunatJobEntity, outcome: HandlerOutcome): Promise<'done' | 'retried' | 'failed'> {
    const now = this.now();
    const iso = now.toISOString();
    const later = (ms: number) => new Date(now.getTime() + ms).toISOString();

    if (outcome.kind === 'DONE') {
      await this.deps.jobs.finish(job.id, this.workerId, { status: 'DONE', result: outcome.result, lastErrorCode: null, lastError: null }, iso);
      return 'done';
    }
    if (outcome.kind === 'FAILED') {
      await this.deps.jobs.finish(job.id, this.workerId, {
        status: 'FAILED', result: outcome.result, lastErrorCode: outcome.code, lastError: outcome.message,
      }, iso);
      this.logger.info(`[cola SUNAT] ${job.kind} ${job.targetId} falló: ${outcome.code} ${outcome.message}`);
      return 'failed';
    }
    if (outcome.kind === 'IN_PROCESS') {
      if (job.attempts >= job.maxAttempts) {
        await this.deps.jobs.finish(job.id, this.workerId, {
          status: 'FAILED', result: outcome.result, lastErrorCode: 'TICKET_TIMEOUT',
          lastError: `SUNAT no resolvió el ticket tras ${job.attempts} consultas. Consulta el lote más tarde o reintenta el trabajo.`,
        }, iso);
        return 'failed';
      }
      await this.deps.jobs.reschedule(job.id, this.workerId, {
        runAt: later(pollDelayMs(job.attempts, this.policy, this.random)),
        result: outcome.result,
        lastErrorCode: outcome.message ? 'POLL_ERROR' : null,
        lastError: outcome.message ?? null,
      }, iso);
      return 'retried';
    }
    // RETRY
    if (job.attempts >= job.maxAttempts) {
      await this.deps.jobs.finish(job.id, this.workerId, {
        status: 'FAILED', lastErrorCode: outcome.code,
        lastError: `Sin éxito tras ${job.attempts} intentos. Último error: ${outcome.message}`,
      }, iso);
      this.logger.info(`[cola SUNAT] ${job.kind} ${job.targetId} agotó sus intentos: ${outcome.code}`);
      return 'failed';
    }
    await this.deps.jobs.reschedule(job.id, this.workerId, {
      runAt: later(retryDelayMs(job.attempts, this.policy, this.random)),
      lastErrorCode: outcome.code,
      lastError: outcome.message,
    }, iso);
    return 'retried';
  }

  private async sendBatch(company: CompanyEntity, job: SunatJobEntity, ctx: SunatContext): Promise<HandlerOutcome> {
    const found = await this.deps.batches.get(company, job.targetId);
    if (!found) return { kind: 'FAILED', code: 'BATCH_NOT_FOUND', message: 'Lote no encontrado.' };
    let batch = found.batch;
    if (batch.status === 'GENERADO' || batch.status === 'ERROR_ENVIO') {
      try {
        batch = (await this.deps.batches.send(company, batch.id, ctx)).batch;
      } catch (error) {
        // Otro proceso lo envió a la vez: se continúa con el estado actual.
        if (!(error instanceof SunatBatchError && error.code === 'INVALID_STATE')) throw error;
        batch = (await this.deps.batches.get(company, batch.id))?.batch ?? batch;
      }
    }
    if (batch.status === 'EN_PROCESO') {
      await this.deps.queue.enqueuePoll(company.id, batch.id, { createdBy: job.createdBy });
      return { kind: 'DONE', result: `${batch.identifier} enviado; ticket ${batch.ticket}.` };
    }
    if (batch.status === 'ACEPTADO' || batch.status === 'RECHAZADO') {
      return { kind: 'DONE', result: `${batch.identifier} ya está ${batch.status}.` };
    }
    // ERROR_ENVIO: el servicio guarda "CÓDIGO: mensaje" cuando SUNAT devuelve un código.
    const message = batch.lastError ?? 'SUNAT no entregó ticket.';
    const code = message.match(/^(\d{4}):/)?.[1];
    const kind = classifySunatCode(code);
    if (kind === 'TRANSIENT') return { kind: 'RETRY', code: code ?? 'SEND_ERROR', message };
    return { kind: 'FAILED', code: code ?? 'SEND_ERROR', message };
  }

  private async pollBatch(company: CompanyEntity, job: SunatJobEntity, ctx: SunatContext): Promise<HandlerOutcome> {
    const found = await this.deps.batches.get(company, job.targetId);
    if (!found) return { kind: 'FAILED', code: 'BATCH_NOT_FOUND', message: 'Lote no encontrado.' };
    if (found.batch.status !== 'EN_PROCESO') {
      return { kind: 'DONE', result: `${found.batch.identifier} ${found.batch.status}.` };
    }
    let batch;
    try {
      batch = (await this.deps.batches.checkStatus(company, found.batch.id, ctx)).batch;
    } catch (error) {
      if (!(error instanceof SunatBatchError && error.code === 'INVALID_STATE')) throw error;
      batch = (await this.deps.batches.get(company, found.batch.id))?.batch ?? found.batch;
    }
    if (batch.status === 'EN_PROCESO') {
      return { kind: 'IN_PROCESS', result: `${batch.identifier}: SUNAT aún procesa el ticket ${batch.ticket}.`, message: batch.lastError };
    }
    return {
      kind: 'DONE',
      result: `${batch.identifier} ${batch.status}${batch.sunatResponseCode ? ` (${batch.sunatResponseCode})` : ''}${batch.sunatDescription ? `: ${batch.sunatDescription}` : ''}`,
    };
  }

  /** Corre en bucle hasta stop(). Si una vuelta llena el lote, la siguiente empieza enseguida. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const loop = async () => {
      if (this.stopped) return;
      let full = false;
      try {
        const work = this.runOnce();
        this.running = work;
        const summary = await work;
        full = summary.claimed >= this.batchSize;
        await this.purgeIfDue();
      } catch (error) {
        this.logger.error('[cola SUNAT] vuelta fallida', error);
      } finally {
        this.running = undefined;
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => void loop(), full ? 0 : this.intervalMs);
        this.timer.unref?.();
      }
    };
    void loop();
  }

  /** Deja de tomar trabajos y espera a que termine la vuelta en curso. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running?.catch(() => undefined);
  }

  private async purgeIfDue(): Promise<void> {
    const now = this.now().getTime();
    if (now - this.lastPurge < 60 * 60_000) return;
    this.lastPurge = now;
    const removed = await this.deps.jobs.purgeDone(new Date(now - this.keepDoneMs).toISOString());
    if (removed) this.logger.info(`[cola SUNAT] ${removed} trabajos terminados borrados.`);
  }
}
