import type { Pool, QueryResultRow } from 'pg';
import {
  SunatJobConflictError,
  type EnqueueSunatJobDto,
  type FinishJobUpdate,
  type ISunatJobRepository,
  type RescheduleJobUpdate,
  type SunatJobEntity,
  type SunatJobFilter,
  type SunatJobSummary,
  type SunatJobKind,
  type SunatJobStatus,
} from '../repositories/sunat-job.repository.js';
import { isoTimestamp, isUniqueViolation, isUuid, optional } from './pg-utils.js';

interface JobRow extends QueryResultRow {
  id: string;
  company_id: string;
  kind: SunatJobKind;
  target_id: string;
  status: SunatJobStatus;
  attempts: number;
  max_attempts: number;
  run_at: string;
  locked_by: string | null;
  locked_until: string | null;
  last_error_code: string | null;
  last_error: string | null;
  result: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

const ts = (column: string) => `CASE WHEN ${column} IS NULL THEN NULL ELSE ${isoTimestamp(column)} END`;

const COLUMNS = `id::text AS id, company_id::text AS company_id, kind, target_id::text AS target_id, status,
  attempts, max_attempts, ${isoTimestamp('run_at')} AS run_at, locked_by, ${ts('locked_until')} AS locked_until,
  last_error_code, last_error, result, created_by::text AS created_by,
  ${isoTimestamp('created_at')} AS created_at, ${isoTimestamp('updated_at')} AS updated_at,
  ${ts('finished_at')} AS finished_at`;

function toEntity(row: JobRow): SunatJobEntity {
  return {
    id: row.id,
    companyId: row.company_id,
    kind: row.kind,
    targetId: row.target_id,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at,
    lockedBy: optional(row.locked_by),
    lockedUntil: optional(row.locked_until),
    lastErrorCode: optional(row.last_error_code),
    lastError: optional(row.last_error),
    result: optional(row.result),
    createdBy: optional(row.created_by),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: optional(row.finished_at),
  };
}

/** undefined: no tocar la columna; null: borrarla. */
function patchValue(value: string | null | undefined): [boolean, string | null] {
  return [value !== undefined, value ?? null];
}

export class PostgresSunatJobRepository implements ISunatJobRepository {
  constructor(private readonly pool: Pool) {}

  async enqueue(dto: EnqueueSunatJobDto): Promise<{ job: SunatJobEntity; created: boolean } | null> {
    if (!isUuid(dto.companyId) || !isUuid(dto.targetId)) throw new Error('Identificador inválido para la cola SUNAT.');
    // Dos vueltas: si el trabajo activo termina justo entre el INSERT y el SELECT, se reintenta una vez.
    for (let round = 0; round < 2; round++) {
      const { rows } = await this.pool.query<JobRow>(
        `INSERT INTO private.sunat_jobs (company_id, kind, target_id, max_attempts, run_at, created_by)
         SELECT $1::uuid, $2::text, $3::uuid, $4::integer, $5::timestamptz, $6::uuid
          WHERE NOT $7::boolean OR NOT EXISTS (
            SELECT 1 FROM private.sunat_jobs WHERE kind = $2::text AND target_id = $3::uuid)
         ON CONFLICT (kind, target_id) WHERE status IN ('PENDING', 'RUNNING') DO NOTHING
         RETURNING ${COLUMNS}`,
        [dto.companyId, dto.kind, dto.targetId, dto.maxAttempts, dto.runAt, dto.createdBy ?? null, dto.onlyIfNoHistory ?? false],
      );
      if (rows[0]) return { job: toEntity(rows[0]), created: true };
      if (dto.onlyIfNoHistory) return null;
      const existing = await this.pool.query<JobRow>(
        `SELECT ${COLUMNS} FROM private.sunat_jobs
          WHERE kind = $1::text AND target_id = $2::uuid AND status IN ('PENDING', 'RUNNING')`,
        [dto.kind, dto.targetId],
      );
      if (existing.rows[0]) return { job: toEntity(existing.rows[0]), created: false };
    }
    throw new Error('No se pudo encolar el trabajo SUNAT; vuelve a intentarlo.');
  }

  async claimDue(now: string, limit: number, workerId: string, lockedUntil: string): Promise<SunatJobEntity[]> {
    const { rows } = await this.pool.query<JobRow>(
      `WITH claimed AS (
         UPDATE private.sunat_jobs j
            SET status = 'RUNNING', locked_by = $3::text, locked_until = $4::timestamptz,
                attempts = j.attempts + 1, updated_at = $1::timestamptz
          WHERE j.id IN (
            SELECT id FROM private.sunat_jobs
             WHERE (status = 'PENDING' AND run_at <= $1::timestamptz)
                OR (status = 'RUNNING' AND locked_until < $1::timestamptz)
             ORDER BY run_at, created_at
             LIMIT $2
             FOR UPDATE SKIP LOCKED)
          RETURNING j.*)
       SELECT ${COLUMNS} FROM claimed`,
      [now, limit, workerId, lockedUntil],
    );
    return rows.map(toEntity).sort((a, b) => a.runAt.localeCompare(b.runAt));
  }

  async finish(id: string, workerId: string, update: FinishJobUpdate, now: string): Promise<SunatJobEntity | null> {
    const [setCode, code] = patchValue(update.lastErrorCode);
    const [setError, error] = patchValue(update.lastError);
    const { rows } = await this.pool.query<JobRow>(
      `UPDATE private.sunat_jobs
          SET status = $3::text, result = COALESCE($4::text, result),
              last_error_code = CASE WHEN $5::boolean THEN $6::text ELSE last_error_code END,
              last_error = CASE WHEN $7::boolean THEN $8::text ELSE last_error END,
              locked_by = NULL, locked_until = NULL, finished_at = $9::timestamptz, updated_at = $9::timestamptz
        WHERE id = $1::uuid AND status = 'RUNNING' AND locked_by = $2::text
        RETURNING ${COLUMNS}`,
      [id, workerId, update.status, update.result ?? null, setCode, code, setError, error, now],
    );
    return rows[0] ? toEntity(rows[0]) : null;
  }

  async reschedule(id: string, workerId: string, update: RescheduleJobUpdate, now: string): Promise<SunatJobEntity | null> {
    const [setCode, code] = patchValue(update.lastErrorCode);
    const [setError, error] = patchValue(update.lastError);
    const { rows } = await this.pool.query<JobRow>(
      `UPDATE private.sunat_jobs
          SET status = 'PENDING', run_at = $3::timestamptz, result = COALESCE($4::text, result),
              attempts = CASE WHEN $5::boolean THEN GREATEST(attempts - 1, 0) ELSE attempts END,
              last_error_code = CASE WHEN $6::boolean THEN $7::text ELSE last_error_code END,
              last_error = CASE WHEN $8::boolean THEN $9::text ELSE last_error END,
              locked_by = NULL, locked_until = NULL, updated_at = $10::timestamptz
        WHERE id = $1::uuid AND status = 'RUNNING' AND locked_by = $2::text
        RETURNING ${COLUMNS}`,
      [id, workerId, update.runAt, update.result ?? null, update.refundAttempt ?? false, setCode, code, setError, error, now],
    );
    return rows[0] ? toEntity(rows[0]) : null;
  }

  async requeue(id: string, runAt: string, maxAttempts: number): Promise<SunatJobEntity | null> {
    if (!isUuid(id)) return null;
    try {
      const { rows } = await this.pool.query<JobRow>(
        `UPDATE private.sunat_jobs
            SET status = 'PENDING', attempts = 0, max_attempts = $3::integer, run_at = $2::timestamptz,
                finished_at = NULL, updated_at = NOW()
          WHERE id = $1::uuid AND status = 'FAILED'
          RETURNING ${COLUMNS}`,
        [id, runAt, maxAttempts],
      );
      return rows[0] ? toEntity(rows[0]) : null;
    } catch (error) {
      if (isUniqueViolation(error, 'uq_sunat_jobs_active')) throw new SunatJobConflictError();
      throw error;
    }
  }

  async findById(id: string): Promise<SunatJobEntity | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.pool.query<JobRow>(`SELECT ${COLUMNS} FROM private.sunat_jobs WHERE id = $1::uuid`, [id]);
    return rows[0] ? toEntity(rows[0]) : null;
  }

  async list(companyId: string, filter: SunatJobFilter = {}): Promise<SunatJobEntity[]> {
    if (!isUuid(companyId)) return [];
    if (filter.targetId && !isUuid(filter.targetId)) return [];
    const { rows } = await this.pool.query<JobRow>(
      `SELECT ${COLUMNS} FROM private.sunat_jobs
        WHERE company_id = $1::uuid
          AND ($2::text IS NULL OR kind = $2)
          AND ($3::text IS NULL OR status = $3)
          AND ($4::uuid IS NULL OR target_id = $4::uuid)
        ORDER BY created_at DESC, id DESC
        LIMIT $5 OFFSET $6`,
      [companyId, filter.kind ?? null, filter.status ?? null, filter.targetId ?? null, filter.limit ?? 50, filter.offset ?? 0],
    );
    return rows.map(toEntity);
  }

  async summary(companyId: string, overdueBefore: string, now: string): Promise<SunatJobSummary> {
    const empty: SunatJobSummary = { pending: 0, running: 0, failed: 0, done: 0, overdue: 0 };
    if (!isUuid(companyId)) return empty;
    const { rows } = await this.pool.query<{ pending: string; running: string; failed: string; done: string; overdue: string }>(
      `SELECT count(*) FILTER (WHERE status = 'PENDING') AS pending,
              count(*) FILTER (WHERE status = 'RUNNING') AS running,
              count(*) FILTER (WHERE status = 'FAILED') AS failed,
              count(*) FILTER (WHERE status = 'DONE') AS done,
              count(*) FILTER (WHERE (status = 'PENDING' AND run_at < $2::timestamptz)
                                  OR (status = 'RUNNING' AND (locked_until IS NULL OR locked_until < $3::timestamptz))) AS overdue
         FROM private.sunat_jobs WHERE company_id = $1::uuid`,
      [companyId, overdueBefore, now],
    );
    const row = rows[0];
    return row
      ? { pending: Number(row.pending), running: Number(row.running), failed: Number(row.failed), done: Number(row.done), overdue: Number(row.overdue) }
      : empty;
  }

  async purgeDone(before: string): Promise<number> {
    const { rowCount } = await this.pool.query(
      `DELETE FROM private.sunat_jobs WHERE status = 'DONE' AND finished_at < $1::timestamptz`,
      [before],
    );
    return rowCount ?? 0;
  }
}
