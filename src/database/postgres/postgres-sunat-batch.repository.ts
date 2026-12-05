import type { Pool, QueryResultRow } from 'pg';
import {
  ACTIVE_BATCH_STATUSES,
  BatchLineConflictError,
  type CreateSunatBatchDto,
  type ISunatBatchRepository,
  type RenderBatch,
  type SunatBatchEntity,
  type SunatBatchFilter,
  type SunatBatchLineEntity,
  type SunatBatchUpdate,
} from '../repositories/sunat-batch.repository.js';
import type { SunatBatchKind, SunatBatchStatus } from '../../modules/sunat-batch/types.js';
import { isoTimestamp, isUuid, optional, withTransaction } from './pg-utils.js';

interface BatchRow extends QueryResultRow {
  id: string;
  company_id: string;
  kind: SunatBatchKind;
  identifier: string;
  correlative: number;
  reference_date: string;
  issue_date: string;
  status: SunatBatchStatus;
  ticket: string | null;
  xml_signed: string;
  xml_hash: string;
  sunat_response_code: string | null;
  sunat_description: string | null;
  cdr_xml: string | null;
  last_error: string | null;
  send_attempts: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
  resolved_at: string | null;
}

const COLUMNS = `b.id::text AS id, b.company_id::text AS company_id, b.kind, b.identifier, b.correlative,
  to_char(b.reference_date, 'YYYY-MM-DD') AS reference_date, to_char(b.issue_date, 'YYYY-MM-DD') AS issue_date,
  b.status, b.ticket, b.xml_signed, b.xml_hash, b.sunat_response_code, b.sunat_description, b.cdr_xml,
  b.last_error, b.send_attempts, b.created_by::text AS created_by,
  ${isoTimestamp('b.created_at')} AS created_at, ${isoTimestamp('b.updated_at')} AS updated_at,
  CASE WHEN b.sent_at IS NULL THEN NULL ELSE ${isoTimestamp('b.sent_at')} END AS sent_at,
  CASE WHEN b.resolved_at IS NULL THEN NULL ELSE ${isoTimestamp('b.resolved_at')} END AS resolved_at`;

function toEntity(row: BatchRow): SunatBatchEntity {
  return {
    id: row.id,
    companyId: row.company_id,
    kind: row.kind,
    identifier: row.identifier,
    correlative: row.correlative,
    referenceDate: row.reference_date,
    issueDate: row.issue_date,
    status: row.status,
    ticket: optional(row.ticket),
    xmlSigned: row.xml_signed,
    xmlHash: row.xml_hash,
    sunatResponseCode: optional(row.sunat_response_code),
    sunatDescription: optional(row.sunat_description),
    cdrXml: optional(row.cdr_xml),
    lastError: optional(row.last_error),
    sendAttempts: row.send_attempts,
    createdBy: optional(row.created_by),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: optional(row.sent_at),
    resolvedAt: optional(row.resolved_at),
  };
}

export class PostgresSunatBatchRepository implements ISunatBatchRepository {
  constructor(private readonly pool: Pool) {}

  async create(dto: CreateSunatBatchDto, render: RenderBatch): Promise<SunatBatchEntity> {
    if (!isUuid(dto.companyId)) throw new Error(`Empresa con ID ${dto.companyId} no encontrada.`);
    return withTransaction(this.pool, async (client) => {
      // Un lote a la vez por empresa: correlativo y control de duplicados sin carreras.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('sunat_batch:' || $1::text))`, [dto.companyId]);
      const cpeIds = dto.lines.map((line) => line.cpeId);
      const conflicts = await client.query<{ full_number: string; identifier: string }>(
        `SELECT l.full_number, b.identifier
           FROM private.sunat_batch_lines l
           JOIN private.sunat_batches b ON b.id = l.batch_id
           JOIN unnest($2::uuid[], $3::text[]) AS wanted(cpe_id, action) ON wanted.cpe_id = l.cpe_id AND wanted.action = l.action
          WHERE b.company_id = $1 AND b.status = ANY($4::text[])
          ORDER BY l.full_number`,
        [dto.companyId, cpeIds, dto.lines.map((line) => line.action), ACTIVE_BATCH_STATUSES],
      );
      if (conflicts.rowCount) {
        throw new BatchLineConflictError(conflicts.rows.map((row) => ({ fullNumber: row.full_number, identifier: row.identifier })));
      }
      const next = await client.query<{ correlative: number }>(
        `SELECT COALESCE(MAX(correlative), 0) + 1 AS correlative FROM private.sunat_batches
          WHERE company_id = $1 AND kind = $2 AND issue_date = $3`,
        [dto.companyId, dto.kind, dto.issueDate],
      );
      const correlative = Number(next.rows[0].correlative);
      const identifier = `${dto.kind}-${dto.issueDate.replace(/-/g, '')}-${correlative}`;
      const { xmlSigned, xmlHash } = await render(identifier, correlative);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO private.sunat_batches (company_id, kind, identifier, correlative, reference_date, issue_date, xml_signed, xml_hash, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text AS id`,
        [dto.companyId, dto.kind, identifier, correlative, dto.referenceDate, dto.issueDate, xmlSigned, xmlHash, dto.createdBy && isUuid(dto.createdBy) ? dto.createdBy : null],
      );
      const batchId = inserted.rows[0].id;
      for (const line of dto.lines) {
        await client.query(
          `INSERT INTO private.sunat_batch_lines (batch_id, line_number, cpe_id, cpe_type, full_number, action, condition_code, void_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [batchId, line.lineNumber, line.cpeId, line.cpeType, line.fullNumber, line.action, line.conditionCode ?? null, line.voidReason ?? null],
        );
      }
      const row = await client.query<BatchRow>(`SELECT ${COLUMNS} FROM private.sunat_batches b WHERE b.id = $1`, [batchId]);
      return toEntity(row.rows[0]);
    });
  }

  async findById(id: string): Promise<SunatBatchEntity | null> {
    if (!isUuid(id)) return null;
    const result = await this.pool.query<BatchRow>(`SELECT ${COLUMNS} FROM private.sunat_batches b WHERE b.id = $1`, [id]);
    return result.rows[0] ? toEntity(result.rows[0]) : null;
  }

  async getLines(id: string): Promise<SunatBatchLineEntity[]> {
    if (!isUuid(id)) return [];
    const result = await this.pool.query<{
      line_number: number; cpe_id: string; cpe_type: SunatBatchLineEntity['cpeType']; full_number: string;
      action: SunatBatchLineEntity['action']; condition_code: SunatBatchLineEntity['conditionCode'] | null; void_reason: string | null;
    }>(
      `SELECT line_number, cpe_id::text AS cpe_id, cpe_type, full_number, action, condition_code, void_reason
         FROM private.sunat_batch_lines WHERE batch_id = $1 ORDER BY line_number`,
      [id],
    );
    return result.rows.map((row) => ({
      lineNumber: row.line_number,
      cpeId: row.cpe_id,
      cpeType: row.cpe_type,
      fullNumber: row.full_number,
      action: row.action,
      conditionCode: optional(row.condition_code) ?? undefined,
      voidReason: optional(row.void_reason),
    }));
  }

  async listInProcess(limit: number): Promise<SunatBatchEntity[]> {
    const { rows } = await this.pool.query<BatchRow>(
      `SELECT ${COLUMNS} FROM private.sunat_batches b
        WHERE b.status = 'EN_PROCESO' ORDER BY COALESCE(b.sent_at, b.created_at) LIMIT $1`,
      [limit],
    );
    return rows.map(toEntity);
  }

  async list(companyId: string, filter: SunatBatchFilter = {}): Promise<SunatBatchEntity[]> {
    if (!isUuid(companyId)) return [];
    const result = await this.pool.query<BatchRow>(
      `SELECT ${COLUMNS} FROM private.sunat_batches b
        WHERE b.company_id = $1 AND ($2::text IS NULL OR b.kind = $2) AND ($3::text IS NULL OR b.status = $3)
        ORDER BY b.created_at DESC, b.identifier DESC
        LIMIT $4 OFFSET $5`,
      [companyId, filter.kind ?? null, filter.status ?? null, filter.limit ?? 50, filter.offset ?? 0],
    );
    return result.rows.map(toEntity);
  }

  async update(id: string, expected: SunatBatchStatus[], patch: SunatBatchUpdate): Promise<SunatBatchEntity | null> {
    if (!isUuid(id)) return null;
    const result = await this.pool.query<BatchRow>(
      `UPDATE private.sunat_batches b SET
          status = $3,
          ticket = COALESCE($4, ticket),
          sunat_response_code = COALESCE($5, sunat_response_code),
          sunat_description = COALESCE($6, sunat_description),
          cdr_xml = COALESCE($7, cdr_xml),
          last_error = CASE WHEN $8::boolean THEN NULL ELSE COALESCE($9, last_error) END,
          send_attempts = send_attempts + CASE WHEN $10::boolean THEN 1 ELSE 0 END,
          sent_at = COALESCE($11::timestamptz, sent_at),
          resolved_at = COALESCE($12::timestamptz, resolved_at),
          updated_at = NOW()
        WHERE b.id = $1 AND b.status = ANY($2::text[])
        RETURNING ${COLUMNS}`,
      [
        id, expected, patch.status, patch.ticket ?? null, patch.sunatResponseCode ?? null, patch.sunatDescription ?? null,
        patch.cdrXml ?? null, patch.lastError === null, patch.lastError ?? null, patch.incrementAttempts ?? false,
        patch.sentAt ?? null, patch.resolvedAt ?? null,
      ],
    );
    return result.rows[0] ? toEntity(result.rows[0]) : null;
  }
}
