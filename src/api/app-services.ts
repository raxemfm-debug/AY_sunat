import { DEFAULT_REPORT_LIMITS, ReportsService, type ReportSettings } from "../modules/reports/reports.service.js";
import { AccessControlService } from "../modules/auth/access-control.service.js";
import { DEFAULT_SESSION_TTL_MS, LoginThrottle, LoginThrottleOptions, SessionService } from "../modules/auth/session.service.js";
import type { Persistence } from "../database/persistence.js";
import type { ICompanyRepository } from "../database/repositories/company.repository.js";
import type { ICpeRepository } from "../database/repositories/cpe.repository.js";
import { CpeEmissionOrchestrator } from "../modules/cpe/cpe-orchestrator.js";
import { PersistentPurchaseService } from "../modules/purchases/persistent-purchase-service.js";
import { PersistentAccountingService } from "../modules/accounting/persistent-accounting-service.js";
import type { CertificateData } from "../modules/signing/types.js";
import { CompanyCredentialsService } from "../modules/credentials/company-credentials.service.js";
import { CredentialCipher, CredentialKeyRing } from "../modules/credentials/credential-cipher.js";
import { SunatBatchService } from "../modules/sunat-batch/sunat-batch.service.js";
import { generateSelfSignedCertificate } from "../modules/signing/certificate.service.js";
import type { CompanyEntity } from "../database/repositories/types.js";
import { CpeSendService } from "../modules/sunat-queue/cpe-send.service.js";
import type { RetryPolicy } from "../modules/sunat-queue/retry-policy.js";
import { SunatQueueService } from "../modules/sunat-queue/sunat-queue.service.js";
import { SunatQueueWorker, type SunatQueueWorkerOptions } from "../modules/sunat-queue/sunat-queue.worker.js";
import { SunatContextError, type SunatContext } from "../modules/sunat-queue/types.js";
import { CompanyBrandingService } from "../modules/branding/company-branding.service.js";

export interface EmissionSettings {
  /** Envío real a SUNAT. Apagado por defecto: la API solo calcula, firma y guarda. */
  sunatSendEnabled: boolean;
  sunatEnvironment: "beta" | "production";
  /**
   * Certificado digital del servidor (SUNAT_CERT_PATH), usado solo si la empresa no tiene uno propio
   * guardado con PUT /api/companies/:id/credentials/certificate.
   */
  certificate?: CertificateData;
  /** En producción se exige certificado propio: no se firma con uno autogenerado. */
  requireCertificate: boolean;
  /** fetch hacia SUNAT (inyectable en pruebas; por defecto el global). */
  sunatFetch?: typeof fetch;
  /** Días desde la emisión para informar o dar de baja en lote (referencial: 7). */
  batchMaxDaysAfterIssue?: number;
  /** Reintentos y consultas de ticket de la cola SUNAT. */
  queuePolicy?: Partial<RetryPolicy>;
}

export interface AuthSettings {
  /** Alta libre de usuarios por POST /api/auth/register. Apagada por defecto. */
  allowSignup: boolean;
  sessionTtlMs: number;
  /** Reloj inyectable (pruebas de vencimiento de sesión). */
  now?: () => Date;
  throttle?: LoginThrottleOptions;
}

export interface ApiServices {
  companies: ICompanyRepository;
  cpe: ICpeRepository;
  emission: CpeEmissionOrchestrator;
  purchases: PersistentPurchaseService;
  accounting: PersistentAccountingService;
  emissionSettings: EmissionSettings;
  /** Usuarios y permisos por empresa: toda ruta de empresa pasa por aquí. */
  access: AccessControlService;
  sessions: SessionService;
  loginThrottle: LoginThrottle;
  authSettings: AuthSettings;
  /** Certificado y Clave SOL cifrados por empresa. */
  credentials: CompanyCredentialsService;
  /** Resumen diario (RC) y comunicación de baja (RA). */
  sunatBatches: SunatBatchService;
  /** Envío de comprobantes ya firmados (sendBill) desde la cola. */
  cpeSend: CpeSendService;
  /** Cola de envíos y consultas automáticas de ticket. */
  sunatQueue: SunatQueueService;
  /** Entorno y Clave SOL para hablar con SUNAT por una empresa. Lanza SunatContextError si no se puede. */
  sunatContext(company: CompanyEntity): Promise<SunatContext>;
  /** Trabajador de la cola sobre estos mismos servicios. */
  createSunatWorker(options?: SunatQueueWorkerOptions): SunatQueueWorker;
  /** Certificado con el que firmar para una empresa: el suyo, el del servidor o (solo desarrollo) uno autogenerado. */
  signingCertificate(companyId: string): Promise<CertificateData | null>;
  /** Registros, preliquidación, resumen del período y descargas de archivos. */
  reports: ReportsService;
  /** Logo y datos comerciales de la representación impresa. */
  branding: CompanyBrandingService;
}

export interface SecuritySettings {
  /** Clave maestra de credenciales (CREDENTIALS_MASTER_KEY). null: no se pueden guardar ni usar. */
  credentialKeyRing?: CredentialKeyRing | null;
  now?: () => Date;
}

export function createApiServices(
  persistence: Persistence,
  settings: Partial<EmissionSettings> = {},
  auth: Partial<AuthSettings> = {},
  security: SecuritySettings = {},
  reportSettings: ReportSettings = {},
): ApiServices {
  const authSettings: AuthSettings = {
    allowSignup: auth.allowSignup ?? false,
    sessionTtlMs: auth.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS,
    now: auth.now,
    throttle: auth.throttle,
  };
  const access = new AccessControlService(persistence.users);
  const emissionSettings: EmissionSettings = {
    sunatSendEnabled: settings.sunatSendEnabled ?? false,
    sunatEnvironment: settings.sunatEnvironment ?? "beta",
    certificate: settings.certificate,
    requireCertificate: settings.requireCertificate ?? false,
    sunatFetch: settings.sunatFetch,
    batchMaxDaysAfterIssue: settings.batchMaxDaysAfterIssue,
    queuePolicy: settings.queuePolicy,
  };
  const credentials = new CompanyCredentialsService(persistence.credentials, {
    cipher: security.credentialKeyRing ? new CredentialCipher(security.credentialKeyRing) : null,
    now: security.now,
  });
  let devCertificate: CertificateData | undefined;
  const signingCertificate = async (companyId: string): Promise<CertificateData | null> => {
    const own = (await credentials.getSigningCertificate(companyId)) ?? emissionSettings.certificate;
    if (own) return own;
    if (emissionSettings.requireCertificate) return null;
    devCertificate ??= generateSelfSignedCertificate("AYSUNAT DESARROLLO").certData;
    return devCertificate;
  };
  const sunatBatches = new SunatBatchService(persistence.cpe, persistence.sunatBatches, {
    maxDaysAfterIssue: emissionSettings.batchMaxDaysAfterIssue,
    now: security.now,
  });
  const cpeSend = new CpeSendService(persistence.cpe, persistence.cpeArtifacts, security.now);
  const sunatQueue = new SunatQueueService(persistence.sunatJobs, cpeSend, sunatBatches, emissionSettings.queuePolicy, security.now);
  const sunatContext = async (company: CompanyEntity): Promise<SunatContext> => {
    if (!emissionSettings.sunatSendEnabled) {
      throw new SunatContextError("SUNAT_SEND_DISABLED", "El envío a SUNAT está desactivado en este servidor (SUNAT_SEND_ENABLED).");
    }
    const sol = await credentials.getSolCredentials(company.id);
    if (emissionSettings.sunatEnvironment === "production" && !sol) {
      throw new SunatContextError("SOL_CREDENTIALS_MISSING", "La empresa no tiene credenciales SOL configuradas para producción.");
    }
    return { environment: emissionSettings.sunatEnvironment, sol, fetchFn: emissionSettings.sunatFetch };
  };
  const purchases = new PersistentPurchaseService(persistence.purchases);
  const accounting = new PersistentAccountingService(persistence.ledger);
  const branding = new CompanyBrandingService(persistence.branding);
  const reports = new ReportsService({
    cpe: persistence.cpe,
    artifacts: persistence.cpeArtifacts,
    batches: persistence.sunatBatches,
    jobs: persistence.sunatJobs,
    purchases,
    accounting,
    brandingFor: (companyId) => branding.forPrinting(companyId),
  }, DEFAULT_REPORT_LIMITS, reportSettings);
  return {
    companies: persistence.companies,
    cpe: persistence.cpe,
    emission: new CpeEmissionOrchestrator({
      companyRepo: persistence.companies,
      cpeRepo: persistence.cpe,
      defaultCertData: emissionSettings.certificate,
      defaultEnvironment: emissionSettings.sunatEnvironment,
      artifactRepo: persistence.cpeArtifacts,
    }),
    purchases,
    accounting,
    reports,
    branding,
    access,
    sessions: new SessionService(persistence.sessions, access, { ttlMs: authSettings.sessionTtlMs, now: authSettings.now }),
    loginThrottle: new LoginThrottle(persistence.loginAttempts, authSettings.throttle),
    authSettings,
    emissionSettings,
    credentials,
    sunatBatches,
    cpeSend,
    sunatQueue,
    sunatContext,
    createSunatWorker: (options) => new SunatQueueWorker({
      jobs: persistence.sunatJobs,
      queue: sunatQueue,
      companies: persistence.companies,
      batchRepo: persistence.sunatBatches,
      batches: sunatBatches,
      cpeSend,
      contextFor: sunatContext,
    }, { now: security.now, ...options }),
    signingCertificate,
  };
}
