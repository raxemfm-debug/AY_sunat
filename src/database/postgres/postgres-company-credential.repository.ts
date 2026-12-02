import type { Pool, QueryResultRow } from "pg";
import {
  deleteActionFor,
  type CredentialEvent,
  type CredentialEventAction,
  type CredentialKind,
  type CredentialMetadata,
  type ICompanyCredentialRepository,
  type SaveCredentialInput,
  type StoredCredential,
} from "../repositories/company-credential.repository.js";
import { isoTimestamp, isUuid, optional, withTransaction } from "./pg-utils.js";

interface CredentialRow extends QueryResultRow {
  company_id: string;
  kind: CredentialKind;
  key_id: string;
  ciphertext: string;
  metadata: CredentialMetadata;
  created_at: string;
  updated_at: string;
  updated_by: string | null;
}

interface EventRow extends QueryResultRow {
  id: string;
  company_id: string;
  kind: CredentialKind;
  action: CredentialEventAction;
  actor_user_id: string | null;
  detail: CredentialMetadata;
  created_at: string;
}

const COLUMNS = `c.company_id::text AS company_id, c.kind, c.key_id, c.ciphertext, c.metadata,
  ${isoTimestamp("c.created_at")} AS created_at, ${isoTimestamp("c.updated_at")} AS updated_at, c.updated_by::text AS updated_by`;

function toRecord(row: CredentialRow): StoredCredential {
  return {
    companyId: row.company_id,
    kind: row.kind,
    keyId: row.key_id,
    ciphertext: row.ciphertext,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: optional(row.updated_by),
  };
}

const EVENT_SQL = `INSERT INTO private.company_credential_events (company_id, kind, action, actor_user_id, detail)
  VALUES ($1, $2, $3, $4, $5)`;

export class PostgresCompanyCredentialRepository implements ICompanyCredentialRepository {
  constructor(private readonly pool: Pool) {}

  async save(input: SaveCredentialInput): Promise<StoredCredential> {
    if (!isUuid(input.companyId)) throw new Error(`Empresa con ID ${input.companyId} no encontrada.`);
    return withTransaction(this.pool, async (client) => {
      const company = await client.query(`SELECT 1 FROM public.companies WHERE id = $1 FOR SHARE`, [input.companyId]);
      if (company.rowCount === 0) throw new Error(`Empresa con ID ${input.companyId} no encontrada.`);
      const result = await client.query<CredentialRow>(
        `INSERT INTO private.company_credentials AS c (company_id, kind, key_id, ciphertext, metadata, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (company_id, kind) DO UPDATE SET
           key_id = EXCLUDED.key_id, ciphertext = EXCLUDED.ciphertext, metadata = EXCLUDED.metadata,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()
         RETURNING ${COLUMNS}`,
        [input.companyId, input.kind, input.keyId, input.ciphertext, JSON.stringify(input.metadata), input.actorUserId],
      );
      await client.query(EVENT_SQL, [input.companyId, input.kind, input.action, input.actorUserId, JSON.stringify(input.eventDetail ?? {})]);
      return toRecord(result.rows[0]);
    });
  }

  async find(companyId: string, kind: CredentialKind): Promise<StoredCredential | null> {
    if (!isUuid(companyId)) return null;
    const result = await this.pool.query<CredentialRow>(
      `SELECT ${COLUMNS} FROM private.company_credentials c WHERE c.company_id = $1 AND c.kind = $2`,
      [companyId, kind],
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async listByCompany(companyId: string): Promise<StoredCredential[]> {
    if (!isUuid(companyId)) return [];
    const result = await this.pool.query<CredentialRow>(
      `SELECT ${COLUMNS} FROM private.company_credentials c WHERE c.company_id = $1 ORDER BY c.kind`,
      [companyId],
    );
    return result.rows.map(toRecord);
  }

  async delete(companyId: string, kind: CredentialKind, actorUserId: string | null): Promise<boolean> {
    if (!isUuid(companyId)) return false;
    return withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `DELETE FROM private.company_credentials WHERE company_id = $1 AND kind = $2`,
        [companyId, kind],
      );
      if (!result.rowCount) return false;
      await client.query(EVENT_SQL, [companyId, kind, deleteActionFor(kind), actorUserId, "{}"]);
      return true;
    });
  }

  async listEvents(companyId: string, limit: number): Promise<CredentialEvent[]> {
    if (!isUuid(companyId)) return [];
    const result = await this.pool.query<EventRow>(
      `SELECT e.id::text AS id, e.company_id::text AS company_id, e.kind, e.action, e.actor_user_id::text AS actor_user_id,
              e.detail, ${isoTimestamp("e.created_at")} AS created_at
       FROM private.company_credential_events e WHERE e.company_id = $1 ORDER BY e.id DESC LIMIT $2`,
      [companyId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      companyId: row.company_id,
      kind: row.kind,
      action: row.action,
      actorUserId: optional(row.actor_user_id),
      detail: row.detail ?? {},
      createdAt: row.created_at,
    }));
  }

  async listNotUsingKey(activeKeyId: string, limit: number): Promise<StoredCredential[]> {
    const result = await this.pool.query<CredentialRow>(
      `SELECT ${COLUMNS} FROM private.company_credentials c WHERE c.key_id <> $1 ORDER BY c.company_id, c.kind LIMIT $2`,
      [activeKeyId, limit],
    );
    return result.rows.map(toRecord);
  }

  async replaceCiphertext(companyId: string, kind: CredentialKind, expectedCiphertext: string, keyId: string, ciphertext: string): Promise<boolean> {
    if (!isUuid(companyId)) return false;
    return withTransaction(this.pool, async (client) => {
      const result = await client.query(
        `UPDATE private.company_credentials SET key_id = $4, ciphertext = $5
         WHERE company_id = $1 AND kind = $2 AND ciphertext = $3`,
        [companyId, kind, expectedCiphertext, keyId, ciphertext],
      );
      if (!result.rowCount) return false;
      await client.query(EVENT_SQL, [companyId, kind, "KEY_ROTATED", null, JSON.stringify({ keyId })]);
      return true;
    });
  }
}
