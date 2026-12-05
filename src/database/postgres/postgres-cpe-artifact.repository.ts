import type { Pool, QueryResultRow } from 'pg';
import type { CpeArtifactEntity, ICpeArtifactRepository, SaveCpeArtifactDto } from '../repositories/cpe-artifact.repository.js';
import { isoTimestamp, isUuid, optional } from './pg-utils.js';

interface ArtifactRow extends QueryResultRow {
  cpe_id: string;
  company_id: string;
  zip_file_name: string;
  xml_signed: string;
  cdr_xml: string | null;
  created_at: string;
  updated_at: string;
}

export class PostgresCpeArtifactRepository implements ICpeArtifactRepository {
  constructor(private readonly pool: Pool) {}

  async save(dto: SaveCpeArtifactDto): Promise<void> {
    await this.pool.query(
      `INSERT INTO private.cpe_artifacts (cpe_id, company_id, zip_file_name, xml_signed)
       VALUES ($1::uuid, $2::uuid, $3, $4)
       ON CONFLICT (cpe_id) DO UPDATE SET zip_file_name = EXCLUDED.zip_file_name,
         xml_signed = EXCLUDED.xml_signed, updated_at = NOW()`,
      [dto.cpeId, dto.companyId, dto.zipFileName, dto.xmlSigned],
    );
  }

  async attachCdr(cpeId: string, cdrXml: string): Promise<void> {
    if (!isUuid(cpeId)) return;
    await this.pool.query(
      `UPDATE private.cpe_artifacts SET cdr_xml = $2, updated_at = NOW() WHERE cpe_id = $1::uuid`,
      [cpeId, cdrXml],
    );
  }

  async find(cpeId: string): Promise<CpeArtifactEntity | null> {
    if (!isUuid(cpeId)) return null;
    const { rows } = await this.pool.query<ArtifactRow>(
      `SELECT cpe_id::text AS cpe_id, company_id::text AS company_id, zip_file_name, xml_signed, cdr_xml,
         ${isoTimestamp('created_at')} AS created_at, ${isoTimestamp('updated_at')} AS updated_at
       FROM private.cpe_artifacts WHERE cpe_id = $1::uuid`,
      [cpeId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      cpeId: row.cpe_id,
      companyId: row.company_id,
      zipFileName: row.zip_file_name,
      xmlSigned: row.xml_signed,
      cdrXml: optional(row.cdr_xml),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
