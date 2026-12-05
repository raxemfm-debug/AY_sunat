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
  /** Certificado con el que firmar para una empresa: el suyo, el del servidor o (solo desarrollo) uno autogenerado. */
  signingCertificate(companyId: string): Promise<CertificateData | null>;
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
  return {
    companies: persistence.companies,
    cpe: persistence.cpe,
    emission: new CpeEmissionOrchestrator({
      companyRepo: persistence.companies,
      cpeRepo: persistence.cpe,
      defaultCertData: emissionSettings.certificate,
      defaultEnvironment: emissionSettings.sunatEnvironment,
    }),
    purchases: new PersistentPurchaseService(persistence.purchases),
    accounting: new PersistentAccountingService(persistence.ledger),
    access,
    sessions: new SessionService(persistence.sessions, access, { ttlMs: authSettings.sessionTtlMs, now: authSettings.now }),
    loginThrottle: new LoginThrottle(persistence.loginAttempts, authSettings.throttle),
    authSettings,
    emissionSettings,
    credentials,
    sunatBatches: new SunatBatchService(persistence.cpe, persistence.sunatBatches, {
      maxDaysAfterIssue: emissionSettings.batchMaxDaysAfterIssue,
      now: security.now,
    }),
    signingCertificate,
  };
}
