/**
 * Logo y datos comerciales de la representación impresa, por empresa.
 * No son secretos, pero solo se leen a través de la API con permiso sobre la empresa.
 */
import type { BrandingSettings } from "../../modules/branding/branding-input.js";
import type { LogoMimeType } from "../../modules/branding/logo-image.js";

export interface StoredLogoInfo {
  mimeType: LogoMimeType;
  width: number;
  height: number;
  sizeBytes: number;
  /** SHA-256 en hex: sirve de ETag y para saber si el logo cambió. */
  sha256: string;
  updatedAt: string;
}

export interface StoredBranding {
  companyId: string;
  settings: BrandingSettings;
  logo: StoredLogoInfo | null;
  updatedAt: string;
  updatedBy?: string;
}

export interface LogoToSave {
  data: Buffer;
  mimeType: LogoMimeType;
  width: number;
  height: number;
  sha256: string;
}

export interface StoredLogo {
  data: Buffer;
  mimeType: LogoMimeType;
  sha256: string;
}

export interface ICompanyBrandingRepository {
  find(companyId: string): Promise<StoredBranding | null>;
  /** Reemplaza los datos comerciales (el logo no cambia). */
  saveSettings(companyId: string, settings: BrandingSettings, actorUserId: string | null): Promise<StoredBranding>;
  /** Crea o reemplaza el logo (los datos comerciales no cambian). */
  saveLogo(companyId: string, logo: LogoToSave, actorUserId: string | null): Promise<StoredBranding>;
  /** Quita el logo. Devuelve false si no había. */
  deleteLogo(companyId: string, actorUserId: string | null): Promise<boolean>;
  getLogo(companyId: string): Promise<StoredLogo | null>;
}

const EMPTY_SETTINGS: BrandingSettings = { bankAccounts: [] };

interface MemoryRecord {
  settings: BrandingSettings;
  logo: (StoredLogoInfo & { data: Buffer }) | null;
  updatedAt: string;
  updatedBy?: string;
}

const clone = (settings: BrandingSettings): BrandingSettings => JSON.parse(JSON.stringify(settings)) as BrandingSettings;

export class MemoryCompanyBrandingRepository implements ICompanyBrandingRepository {
  private readonly records = new Map<string, MemoryRecord>();

  constructor(private readonly companyExists: (companyId: string) => Promise<boolean> = async () => true) {}

  private toStored(companyId: string, record: MemoryRecord): StoredBranding {
    const { data: _data, ...logo } = record.logo ?? { data: null };
    return {
      companyId,
      settings: clone(record.settings),
      logo: record.logo ? (logo as StoredLogoInfo) : null,
      updatedAt: record.updatedAt,
      updatedBy: record.updatedBy,
    };
  }

  private async upsert(companyId: string, actorUserId: string | null, change: (record: MemoryRecord) => void): Promise<StoredBranding> {
    if (!(await this.companyExists(companyId))) throw new Error(`Empresa con ID ${companyId} no encontrada.`);
    const now = new Date().toISOString();
    const record = this.records.get(companyId) ?? { settings: clone(EMPTY_SETTINGS), logo: null, updatedAt: now };
    change(record);
    record.updatedAt = now;
    record.updatedBy = actorUserId ?? undefined;
    this.records.set(companyId, record);
    return this.toStored(companyId, record);
  }

  async find(companyId: string): Promise<StoredBranding | null> {
    const record = this.records.get(companyId);
    return record ? this.toStored(companyId, record) : null;
  }

  saveSettings(companyId: string, settings: BrandingSettings, actorUserId: string | null): Promise<StoredBranding> {
    return this.upsert(companyId, actorUserId, (record) => {
      record.settings = clone(settings);
    });
  }

  saveLogo(companyId: string, logo: LogoToSave, actorUserId: string | null): Promise<StoredBranding> {
    return this.upsert(companyId, actorUserId, (record) => {
      record.logo = {
        data: Buffer.from(logo.data),
        mimeType: logo.mimeType,
        width: logo.width,
        height: logo.height,
        sizeBytes: logo.data.length,
        sha256: logo.sha256,
        updatedAt: new Date().toISOString(),
      };
    });
  }

  async deleteLogo(companyId: string, actorUserId: string | null): Promise<boolean> {
    const record = this.records.get(companyId);
    if (!record?.logo) return false;
    await this.upsert(companyId, actorUserId, (r) => {
      r.logo = null;
    });
    return true;
  }

  async getLogo(companyId: string): Promise<StoredLogo | null> {
    const logo = this.records.get(companyId)?.logo;
    return logo ? { data: Buffer.from(logo.data), mimeType: logo.mimeType, sha256: logo.sha256 } : null;
  }
}
