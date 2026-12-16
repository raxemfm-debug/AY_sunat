import { createHash } from "node:crypto";
import PDFDocument from "pdfkit";
import type { ICompanyBrandingRepository, StoredLogo, StoredLogoInfo } from "../../database/repositories/company-branding.repository.js";
import type { CompanyEntity } from "../../database/repositories/types.js";
import { CpePrintService } from "../printing/pdf-renderer.js";
import { DEFAULT_ACCENT_COLOR, DEFAULT_PRIMARY_COLOR } from "../printing/branding-validator.js";
import type { CompanyBranding, PrintFormat } from "../printing/types.js";
import {
  BrandingValidationError,
  parseBrandingSettings,
  parseLogoDataUri,
  toPrintableAccounts,
  type BrandingSettings,
} from "./branding-input.js";
import { sampleCpe, PREVIEW_WATERMARK } from "./sample-cpe.js";

export interface BrandingView {
  settings: BrandingSettings;
  /** Colores con los que se imprime (los guardados o los de AYSunat). */
  effectiveColors: { primaryColor: string; accentColor: string };
  logo: StoredLogoInfo | null;
  /** null: la empresa aún no configuró nada y se imprime con los valores por defecto. */
  updatedAt: string | null;
}

/** PDFKit debe poder abrir la imagen: así un PNG raro no rompe después cada PDF. */
function assertPdfCanEmbed(data: Buffer): void {
  try {
    const doc = new PDFDocument({ autoFirstPage: false });
    (doc as unknown as { openImage(src: Buffer): unknown }).openImage(data);
  } catch {
    throw new BrandingValidationError([{ field: "image", message: "No se pudo leer la imagen para el PDF. Vuelve a exportarla como PNG o JPG." }]);
  }
}

export class CompanyBrandingService {
  private readonly printer = new CpePrintService();

  constructor(private readonly repository: ICompanyBrandingRepository) {}

  async get(companyId: string): Promise<BrandingView> {
    const stored = await this.repository.find(companyId);
    const settings = stored?.settings ?? { bankAccounts: [] };
    return {
      settings,
      effectiveColors: {
        primaryColor: settings.primaryColor ?? DEFAULT_PRIMARY_COLOR,
        accentColor: settings.accentColor ?? DEFAULT_ACCENT_COLOR,
      },
      logo: stored?.logo ?? null,
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  async saveSettings(companyId: string, input: unknown, actorUserId: string | null): Promise<BrandingView> {
    const settings = parseBrandingSettings(input);
    await this.repository.saveSettings(companyId, settings, actorUserId);
    return this.get(companyId);
  }

  async saveLogo(companyId: string, dataUri: unknown, actorUserId: string | null): Promise<BrandingView> {
    const logo = parseLogoDataUri(dataUri);
    assertPdfCanEmbed(logo.data);
    const sha256 = createHash("sha256").update(logo.data).digest("hex");
    await this.repository.saveLogo(companyId, { ...logo, sha256 }, actorUserId);
    return this.get(companyId);
  }

  async deleteLogo(companyId: string, actorUserId: string | null): Promise<boolean> {
    return this.repository.deleteLogo(companyId, actorUserId);
  }

  getLogo(companyId: string): Promise<StoredLogo | null> {
    return this.repository.getLogo(companyId);
  }

  /** Branding para el PDF y el ticket. `draft` reemplaza los datos guardados (vista previa sin guardar). */
  async forPrinting(companyId: string, draft?: BrandingSettings): Promise<CompanyBranding | undefined> {
    const stored = await this.repository.find(companyId);
    const settings = draft ?? stored?.settings;
    const logo = stored?.logo ? await this.repository.getLogo(companyId) : null;
    if (!settings && !logo) return undefined;
    const { bankAccounts = [], ...rest } = settings ?? { bankAccounts: [] };
    return {
      ...rest,
      bankAccounts: toPrintableAccounts(bankAccounts),
      ...(logo ? { logo: logo.data } : {}),
    };
  }

  /**
   * PDF de muestra con los datos de la empresa y una marca de agua "sin valor tributario".
   * Con `draftInput` se ven los datos del formulario antes de guardarlos (se validan igual que al guardar).
   */
  async preview(company: CompanyEntity, format: PrintFormat, draftInput?: unknown): Promise<Buffer> {
    const draft = draftInput === undefined ? undefined : parseBrandingSettings(draftInput);
    const branding = await this.forPrinting(company.id, draft);
    return this.printer.render(sampleCpe(company, format), format, { branding, watermark: PREVIEW_WATERMARK });
  }
}
