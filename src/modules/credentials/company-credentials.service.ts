import { createPrivateKey, X509Certificate } from "node:crypto";
import type {
  CredentialEvent,
  CredentialKind,
  CredentialMetadata,
  ICompanyCredentialRepository,
  StoredCredential,
} from "../../database/repositories/company-credential.repository.js";
import { loadCertificateFromPfx } from "../signing/certificate.service.js";
import type { CertificateData } from "../signing/types.js";
import { CredentialCipher, credentialAad, CredentialCryptoError } from "./credential-cipher.js";

export type CredentialErrorCode =
  | "ENCRYPTION_NOT_CONFIGURED"
  | "INVALID_CERTIFICATE"
  | "CERTIFICATE_EXPIRED"
  | "CERTIFICATE_NOT_YET_VALID"
  | "INVALID_SOL_CREDENTIALS"
  | "CREDENTIAL_NOT_FOUND"
  | "CREDENTIAL_UNREADABLE";

export class CredentialError extends Error {
  constructor(
    public readonly code: CredentialErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CredentialError";
  }
}

export interface CompanyRef {
  id: string;
  ruc: string;
}

export interface SetCertificateInput {
  /** Contenido del archivo .pfx/.p12. */
  pfx: Buffer;
  password: string;
}

export interface SetSolInput {
  /** Usuario secundario SOL (sin el RUC delante). */
  solUser: string;
  solPassword: string;
}

export type CertificateStatus = "VALID" | "EXPIRING_SOON" | "EXPIRED";

export interface CertificateInfo {
  subject: string;
  issuer: string;
  serialNumber: string;
  validFrom: string;
  validTo: string;
  fingerprintSha256: string;
  /** El RUC de la empresa aparece en el titular del certificado. */
  rucMatches: boolean;
  status: CertificateStatus;
  daysToExpiry: number;
  keyId: string;
  updatedAt: string;
  updatedBy: string | null;
}

export interface SolInfo {
  solUserHint: string;
  /** Usuario completo que se envía a SUNAT, enmascarado: RUC + usuario. */
  sunatUsernameHint: string;
  keyId: string;
  updatedAt: string;
  updatedBy: string | null;
}

export interface CredentialsStatus {
  encryptionConfigured: boolean;
  activeKeyId: string | null;
  certificate: CertificateInfo | null;
  sol: SolInfo | null;
}

export interface SaveResult<T> {
  info: T;
  warnings: string[];
}

export interface SolCredentials {
  usuarioSol: string;
  claveSol: string;
}

export interface RotationResult {
  rotated: number;
  skipped: number;
  failed: { companyId: string; kind: CredentialKind; reason: string }[];
}

export const EXPIRING_SOON_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PFX_BYTES = 64 * 1024;
const SOL_USER_PATTERN = /^[A-Z0-9]{3,30}$/;

export interface CompanyCredentialsServiceOptions {
  /** null si el servidor no tiene CREDENTIALS_MASTER_KEY: se puede consultar el estado, no guardar ni usar. */
  cipher: CredentialCipher | null;
  now?: () => Date;
}

/**
 * Guarda y entrega el certificado digital y la Clave SOL de cada empresa.
 * - Lo que sale hacia la API son solo metadatos (getStatus); los secretos nunca.
 * - getSigningCertificate y getSolCredentials son de uso interno del servidor (emisión).
 */
export class CompanyCredentialsService {
  private readonly cipher: CredentialCipher | null;
  private readonly now: () => Date;

  constructor(
    private readonly repository: ICompanyCredentialRepository,
    options: CompanyCredentialsServiceOptions,
  ) {
    this.cipher = options.cipher;
    this.now = options.now ?? (() => new Date());
  }

  get encryptionConfigured(): boolean {
    return this.cipher !== null;
  }

  private requireCipher(): CredentialCipher {
    if (!this.cipher) {
      throw new CredentialError(
        "ENCRYPTION_NOT_CONFIGURED",
        "El servidor no tiene CREDENTIALS_MASTER_KEY configurada; no puede guardar ni usar credenciales. Ejecuta `npm run doctor`.",
      );
    }
    return this.cipher;
  }

  async getStatus(companyId: string): Promise<CredentialsStatus> {
    const records = await this.repository.listByCompany(companyId);
    const certificate = records.find((record) => record.kind === "CERTIFICATE");
    const sol = records.find((record) => record.kind === "SOL");
    return {
      encryptionConfigured: this.encryptionConfigured,
      activeKeyId: this.cipher?.activeKeyId ?? null,
      certificate: certificate ? this.certificateInfo(certificate) : null,
      sol: sol ? solInfo(sol) : null,
    };
  }

  async setCertificate(company: CompanyRef, actorUserId: string | null, input: SetCertificateInput): Promise<SaveResult<CertificateInfo>> {
    const cipher = this.requireCipher();
    if (input.pfx.length === 0 || input.pfx.length > MAX_PFX_BYTES) {
      throw new CredentialError("INVALID_CERTIFICATE", `El archivo del certificado debe pesar entre 1 byte y ${MAX_PFX_BYTES / 1024} KB.`);
    }
    if (input.password.length > 200) {
      throw new CredentialError("INVALID_CERTIFICATE", "La contraseña del certificado es demasiado larga.");
    }

    let data: CertificateData;
    try {
      data = loadCertificateFromPfx(input.pfx, input.password);
    } catch {
      throw new CredentialError("INVALID_CERTIFICATE", "No se pudo abrir el certificado: revisa que sea un .pfx/.p12 válido y que la contraseña sea correcta.");
    }

    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(data.certificatePem);
      const key = createPrivateKey(data.privateKeyPem);
      if (key.asymmetricKeyType !== "rsa") {
        throw new CredentialError("INVALID_CERTIFICATE", "SUNAT exige un certificado con clave RSA.");
      }
      if (!x509.checkPrivateKey(key)) {
        throw new CredentialError("INVALID_CERTIFICATE", "La clave privada del archivo no corresponde al certificado.");
      }
    } catch (error) {
      if (error instanceof CredentialError) throw error;
      throw new CredentialError("INVALID_CERTIFICATE", "El certificado o su clave privada no tienen un formato válido.");
    }

    const now = this.now();
    const validFrom = new Date(x509.validFrom);
    const validTo = new Date(x509.validTo);
    if (validTo.getTime() <= now.getTime()) {
      throw new CredentialError("CERTIFICATE_EXPIRED", `El certificado venció el ${validTo.toISOString().slice(0, 10)}.`);
    }
    if (validFrom.getTime() > now.getTime()) {
      throw new CredentialError("CERTIFICATE_NOT_YET_VALID", `El certificado recién será válido desde el ${validFrom.toISOString().slice(0, 10)}.`);
    }

    const subject = singleLine(x509.subject);
    const rucMatches = new RegExp(`(^|\\D)${company.ruc}(\\D|$)`).test(`${x509.subject} ${x509.subjectAltName ?? ""}`);
    const fingerprint = x509.fingerprint256.replace(/:/g, "").toLowerCase();
    const metadata: CredentialMetadata = {
      subject: truncate(subject, 500),
      issuer: truncate(singleLine(x509.issuer), 500),
      serialNumber: truncate(x509.serialNumber, 100),
      validFrom: validFrom.toISOString(),
      validTo: validTo.toISOString(),
      fingerprintSha256: fingerprint,
      rucMatches,
    };

    const plaintext = Buffer.from(JSON.stringify({ privateKeyPem: data.privateKeyPem, certificatePem: data.certificatePem }), "utf8");
    let encrypted: { keyId: string; ciphertext: string };
    try {
      encrypted = cipher.encrypt(plaintext, credentialAad(company.id, "CERTIFICATE"));
    } finally {
      plaintext.fill(0);
    }
    const stored = await this.repository.save({
      companyId: company.id,
      kind: "CERTIFICATE",
      keyId: encrypted.keyId,
      ciphertext: encrypted.ciphertext,
      metadata,
      actorUserId,
      action: "CERTIFICATE_SET",
      eventDetail: { fingerprintSha256: fingerprint, validTo: metadata.validTo as string, keyId: encrypted.keyId },
    });

    const warnings: string[] = [];
    if (!rucMatches) warnings.push(`El RUC ${company.ruc} no aparece en el titular del certificado; confirma que sea el certificado de esta empresa.`);
    const info = this.certificateInfo(stored);
    if (info.status === "EXPIRING_SOON") warnings.push(`El certificado vence en ${info.daysToExpiry} día(s).`);
    return { info, warnings };
  }

  async setSolCredentials(company: CompanyRef, actorUserId: string | null, input: SetSolInput): Promise<SaveResult<SolInfo>> {
    const cipher = this.requireCipher();
    const warnings: string[] = [];
    let user = input.solUser.trim().toUpperCase();
    if (user.length > 11 && user.startsWith(company.ruc)) {
      user = user.slice(11);
      warnings.push("Quitamos el RUC del inicio del usuario SOL: se añade solo al enviar a SUNAT.");
    }
    if (!SOL_USER_PATTERN.test(user)) {
      throw new CredentialError("INVALID_SOL_CREDENTIALS", "El usuario SOL debe tener entre 3 y 30 letras o números, sin espacios.");
    }
    const password = input.solPassword;
    if (password.length < 1 || password.length > 100 || /[\u0000-\u001f\u007f]/.test(password)) {
      throw new CredentialError("INVALID_SOL_CREDENTIALS", "La Clave SOL debe tener entre 1 y 100 caracteres, sin caracteres de control.");
    }
    if (user === "MODDATOS") {
      warnings.push("MODDATOS es el usuario genérico de pruebas de SUNAT: solo funciona en el entorno beta.");
    }

    const plaintext = Buffer.from(JSON.stringify({ usuarioSol: user, claveSol: password }), "utf8");
    let encrypted: { keyId: string; ciphertext: string };
    try {
      encrypted = cipher.encrypt(plaintext, credentialAad(company.id, "SOL"));
    } finally {
      plaintext.fill(0);
    }
    const hint = maskUser(user);
    const stored = await this.repository.save({
      companyId: company.id,
      kind: "SOL",
      keyId: encrypted.keyId,
      ciphertext: encrypted.ciphertext,
      metadata: { solUserHint: hint, sunatUsernameHint: `${company.ruc}${hint}` },
      actorUserId,
      action: "SOL_SET",
      eventDetail: { solUserHint: hint, keyId: encrypted.keyId },
    });
    return { info: solInfo(stored), warnings };
  }

  async delete(companyId: string, kind: CredentialKind, actorUserId: string | null): Promise<void> {
    const deleted = await this.repository.delete(companyId, kind, actorUserId);
    if (!deleted) {
      throw new CredentialError("CREDENTIAL_NOT_FOUND", kind === "CERTIFICATE" ? "La empresa no tiene certificado guardado." : "La empresa no tiene credenciales SOL guardadas.");
    }
  }

  listEvents(companyId: string, limit = 50): Promise<CredentialEvent[]> {
    return this.repository.listEvents(companyId, limit);
  }

  /** Uso interno (firma). null si la empresa no tiene certificado guardado. */
  async getSigningCertificate(companyId: string): Promise<CertificateData | null> {
    const stored = await this.repository.find(companyId, "CERTIFICATE");
    if (!stored) return null;
    const parsed = this.decryptJson(stored) as { privateKeyPem?: unknown; certificatePem?: unknown };
    if (typeof parsed.privateKeyPem !== "string" || typeof parsed.certificatePem !== "string") {
      throw new CredentialError("CREDENTIAL_UNREADABLE", "El certificado guardado está incompleto; vuelve a subirlo.");
    }
    return {
      privateKeyPem: parsed.privateKeyPem,
      certificatePem: parsed.certificatePem,
      subject: stringOrUndefined(stored.metadata.subject),
      issuer: stringOrUndefined(stored.metadata.issuer),
      serialNumber: stringOrUndefined(stored.metadata.serialNumber),
      validFrom: typeof stored.metadata.validFrom === "string" ? new Date(stored.metadata.validFrom) : undefined,
      validTo: typeof stored.metadata.validTo === "string" ? new Date(stored.metadata.validTo) : undefined,
    };
  }

  /** Uso interno (envío SOAP). null si la empresa no tiene credenciales SOL guardadas. */
  async getSolCredentials(companyId: string): Promise<SolCredentials | null> {
    const stored = await this.repository.find(companyId, "SOL");
    if (!stored) return null;
    const parsed = this.decryptJson(stored) as { usuarioSol?: unknown; claveSol?: unknown };
    if (typeof parsed.usuarioSol !== "string" || typeof parsed.claveSol !== "string") {
      throw new CredentialError("CREDENTIAL_UNREADABLE", "Las credenciales SOL guardadas están incompletas; vuelve a registrarlas.");
    }
    return { usuarioSol: parsed.usuarioSol, claveSol: parsed.claveSol };
  }

  /** Re-envuelve con la clave activa todas las credenciales cifradas con claves anteriores. */
  async rotateToActiveKey(batchSize = 100): Promise<RotationResult> {
    const cipher = this.requireCipher();
    const result: RotationResult = { rotated: 0, skipped: 0, failed: [] };
    // Registros ya intentados (fallidos o cambiados por otro proceso): no se reintentan en esta pasada.
    const attempted = new Set<string>();
    for (;;) {
      const batch = (await this.repository.listNotUsingKey(cipher.activeKeyId, batchSize + attempted.size))
        .filter((record) => !attempted.has(`${record.companyId}|${record.kind}`));
      if (batch.length === 0) break;
      for (const record of batch.slice(0, batchSize)) {
        try {
          const next = cipher.rewrap(record.ciphertext, credentialAad(record.companyId, record.kind));
          const applied = await this.repository.replaceCiphertext(record.companyId, record.kind, record.ciphertext, next.keyId, next.ciphertext);
          if (applied) result.rotated++;
          else {
            result.skipped++;
            attempted.add(`${record.companyId}|${record.kind}`);
          }
        } catch (error) {
          attempted.add(`${record.companyId}|${record.kind}`);
          result.failed.push({ companyId: record.companyId, kind: record.kind, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    return result;
  }

  private decryptJson(stored: StoredCredential): unknown {
    const cipher = this.requireCipher();
    let plaintext: Buffer | undefined;
    try {
      plaintext = cipher.decrypt(stored.ciphertext, credentialAad(stored.companyId, stored.kind));
      return JSON.parse(plaintext.toString("utf8"));
    } catch (error) {
      if (error instanceof CredentialCryptoError) throw new CredentialError("CREDENTIAL_UNREADABLE", error.message);
      throw new CredentialError("CREDENTIAL_UNREADABLE", "La credencial guardada no se pudo leer; vuelve a registrarla.");
    } finally {
      plaintext?.fill(0);
    }
  }

  private certificateInfo(stored: StoredCredential): CertificateInfo {
    const validTo = String(stored.metadata.validTo ?? "");
    const remainingMs = Date.parse(validTo) - this.now().getTime();
    const daysToExpiry = Math.floor(remainingMs / DAY_MS);
    const status: CertificateStatus = remainingMs <= 0 ? "EXPIRED" : daysToExpiry < EXPIRING_SOON_DAYS ? "EXPIRING_SOON" : "VALID";
    return {
      subject: String(stored.metadata.subject ?? ""),
      issuer: String(stored.metadata.issuer ?? ""),
      serialNumber: String(stored.metadata.serialNumber ?? ""),
      validFrom: String(stored.metadata.validFrom ?? ""),
      validTo,
      fingerprintSha256: String(stored.metadata.fingerprintSha256 ?? ""),
      rucMatches: stored.metadata.rucMatches === true,
      status,
      daysToExpiry: Math.max(daysToExpiry, 0),
      keyId: stored.keyId,
      updatedAt: stored.updatedAt,
      updatedBy: stored.updatedBy ?? null,
    };
  }
}

function solInfo(stored: StoredCredential): SolInfo {
  return {
    solUserHint: String(stored.metadata.solUserHint ?? ""),
    sunatUsernameHint: String(stored.metadata.sunatUsernameHint ?? ""),
    keyId: stored.keyId,
    updatedAt: stored.updatedAt,
    updatedBy: stored.updatedBy ?? null,
  };
}

/** "MODDATOS" -> "MO*****S": suficiente para reconocerlo, no para usarlo. */
export function maskUser(user: string): string {
  if (user.length <= 3) return `${user[0]}${"*".repeat(user.length - 1)}`;
  return `${user.slice(0, 2)}${"*".repeat(user.length - 3)}${user.slice(-1)}`;
}

function singleLine(value: string): string {
  return value.split("\n").map((part) => part.trim()).filter(Boolean).join(", ");
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
