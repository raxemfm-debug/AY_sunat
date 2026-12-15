import type { Pool, QueryResultRow } from "pg";
import type { BrandingSettings } from "../../modules/branding/branding-input.js";
import type { LogoMimeType } from "../../modules/branding/logo-image.js";
import type {
  ICompanyBrandingRepository,
  LogoToSave,
  StoredBranding,
  StoredLogo,
} from "../repositories/company-branding.repository.js";
import { isForeignKeyViolation, isoTimestamp, isUuid, optional } from "./pg-utils.js";

interface BrandingRow extends QueryResultRow {
  company_id: string;
  settings: BrandingSettings;
  logo_mime: LogoMimeType | null;
  logo_width: number | null;
  logo_height: number | null;
  logo_size: number | null;
  logo_sha256: string | null;
  logo_updated_at: string | null;
  updated_at: string;
  updated_by: string | null;
}

// Nunca se selecciona logo_data aquí: solo getLogo lo lee.
const COLUMNS = `b.company_id::text AS company_id, b.settings, b.logo_mime, b.logo_width, b.logo_height, b.logo_size, b.logo_sha256,
  ${isoTimestamp("b.logo_updated_at")} AS logo_updated_at, ${isoTimestamp("b.updated_at")} AS updated_at, b.updated_by::text AS updated_by`;

function toRecord(row: BrandingRow): StoredBranding {
  return {
    companyId: row.company_id,
    settings: { ...row.settings, bankAccounts: row.settings?.bankAccounts ?? [] },
    logo: row.logo_mime && row.logo_sha256
      ? {
          mimeType: row.logo_mime,
          width: Number(row.logo_width),
          height: Number(row.logo_height),
          sizeBytes: Number(row.logo_size),
          sha256: row.logo_sha256,
          updatedAt: row.logo_updated_at ?? row.updated_at,
        }
      : null,
    updatedAt: row.updated_at,
    updatedBy: optional(row.updated_by),
  };
}

const notFound = (companyId: string) => new Error(`Empresa con ID ${companyId} no encontrada.`);

export class PostgresCompanyBrandingRepository implements ICompanyBrandingRepository {
  constructor(private readonly pool: Pool) {}

  async find(companyId: string): Promise<StoredBranding | null> {
    if (!isUuid(companyId)) return null;
    const result = await this.pool.query<BrandingRow>(`SELECT ${COLUMNS} FROM private.company_branding b WHERE b.company_id = $1`, [companyId]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  private async upsert(companyId: string, sql: string, params: unknown[]): Promise<StoredBranding> {
    if (!isUuid(companyId)) throw notFound(companyId);
    try {
      const result = await this.pool.query<BrandingRow>(sql, params);
      return toRecord(result.rows[0]);
    } catch (error) {
      if (isForeignKeyViolation(error)) throw notFound(companyId);
      throw error;
    }
  }

  saveSettings(companyId: string, settings: BrandingSettings, actorUserId: string | null): Promise<StoredBranding> {
    return this.upsert(
      companyId,
      `INSERT INTO private.company_branding AS b (company_id, settings, updated_by)
       VALUES ($1, $2, $3)
       ON CONFLICT (company_id) DO UPDATE SET settings = EXCLUDED.settings, updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [companyId, JSON.stringify(settings), actorUserId],
    );
  }

  saveLogo(companyId: string, logo: LogoToSave, actorUserId: string | null): Promise<StoredBranding> {
    return this.upsert(
      companyId,
      `INSERT INTO private.company_branding AS b
         (company_id, logo_data, logo_mime, logo_width, logo_height, logo_size, logo_sha256, logo_updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8)
       ON CONFLICT (company_id) DO UPDATE SET
         logo_data = EXCLUDED.logo_data, logo_mime = EXCLUDED.logo_mime, logo_width = EXCLUDED.logo_width,
         logo_height = EXCLUDED.logo_height, logo_size = EXCLUDED.logo_size, logo_sha256 = EXCLUDED.logo_sha256,
         logo_updated_at = NOW(), updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING ${COLUMNS}`,
      [companyId, logo.data, logo.mimeType, logo.width, logo.height, logo.data.length, logo.sha256, actorUserId],
    );
  }

  async deleteLogo(companyId: string, actorUserId: string | null): Promise<boolean> {
    if (!isUuid(companyId)) return false;
    const result = await this.pool.query(
      `UPDATE private.company_branding SET logo_data = NULL, logo_mime = NULL, logo_width = NULL, logo_height = NULL,
         logo_size = NULL, logo_sha256 = NULL, logo_updated_at = NULL, updated_by = $2, updated_at = NOW()
       WHERE company_id = $1 AND logo_data IS NOT NULL`,
      [companyId, actorUserId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getLogo(companyId: string): Promise<StoredLogo | null> {
    if (!isUuid(companyId)) return null;
    const result = await this.pool.query<{ logo_data: Buffer; logo_mime: LogoMimeType; logo_sha256: string }>(
      `SELECT logo_data, logo_mime, logo_sha256 FROM private.company_branding WHERE company_id = $1 AND logo_data IS NOT NULL`,
      [companyId],
    );
    const row = result.rows[0];
    return row ? { data: row.logo_data, mimeType: row.logo_mime, sha256: row.logo_sha256 } : null;
  }
}
