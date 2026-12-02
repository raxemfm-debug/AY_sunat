import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Cifrado de credenciales por empresa (certificado digital y Clave SOL).
 *
 * Esquema de sobre (envelope encryption) con AES-256-GCM:
 * - Cada registro tiene su propia clave de datos aleatoria (DEK) de 256 bits.
 * - El contenido se cifra con la DEK; la DEK se cifra ("envuelve") con la clave maestra.
 * - Ambas capas usan como datos autenticados (AAD) la empresa y el tipo de credencial:
 *   copiar el texto cifrado de una empresa a otra hace fallar el descifrado.
 * - La clave maestra vive solo en el entorno del servidor (CREDENTIALS_MASTER_KEY), nunca en la base de datos.
 * - Rotar la clave maestra solo re-envuelve la DEK de cada registro.
 */

export const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT = "aysv1";
export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface MasterKey {
  id: string;
  key: Buffer;
}

export class CredentialCryptoError extends Error {
  constructor(
    public readonly code: "UNKNOWN_KEY" | "INVALID_FORMAT" | "DECRYPT_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "CredentialCryptoError";
  }
}

/** Clave maestra activa (cifra) más claves anteriores (solo descifran, para rotar sin cortes). */
export class CredentialKeyRing {
  private readonly keys = new Map<string, Buffer>();

  constructor(
    public readonly active: MasterKey,
    previous: MasterKey[] = [],
  ) {
    for (const key of [active, ...previous]) {
      if (!KEY_ID_PATTERN.test(key.id)) throw new Error(`Identificador de clave inválido: "${key.id}".`);
      if (key.key.length !== MASTER_KEY_BYTES) throw new Error(`La clave "${key.id}" debe tener ${MASTER_KEY_BYTES} bytes.`);
      const existing = this.keys.get(key.id);
      if (existing && !timingSafeEqual(existing, key.key)) {
        throw new Error(`El identificador de clave "${key.id}" está repetido con valores distintos.`);
      }
      this.keys.set(key.id, Buffer.from(key.key));
    }
  }

  get activeKeyId(): string {
    return this.active.id;
  }

  get(id: string): Buffer | undefined {
    return this.keys.get(id);
  }

  keyIds(): string[] {
    return [...this.keys.keys()];
  }
}

/** AAD que ata el texto cifrado a una empresa y a un tipo de credencial. */
export function credentialAad(companyId: string, kind: string): Buffer {
  return Buffer.from(`aysunat/credential/v1|${companyId}|${kind}`, "utf8");
}

function seal(key: Buffer, plaintext: Buffer, aad: Buffer): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

function open(key: Buffer, iv: Buffer, tag: Buffer, ciphertext: Buffer, aad: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const b64 = (buffer: Buffer) => buffer.toString("base64url");

interface Envelope {
  keyId: string;
  wrapIv: Buffer;
  wrapTag: Buffer;
  wrappedKey: Buffer;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

function parseEnvelope(value: string): Envelope {
  const parts = value.split(":");
  if (parts.length !== 8 || parts[0] !== FORMAT || !KEY_ID_PATTERN.test(parts[1])) {
    throw new CredentialCryptoError("INVALID_FORMAT", "El texto cifrado no tiene el formato esperado.");
  }
  const [, keyId, ...encoded] = parts;
  if (encoded.some((part) => !/^[A-Za-z0-9_-]*$/.test(part))) {
    throw new CredentialCryptoError("INVALID_FORMAT", "El texto cifrado no tiene el formato esperado.");
  }
  const [wrapIv, wrapTag, wrappedKey, iv, tag, ciphertext] = encoded.map((part) => Buffer.from(part, "base64url"));
  if (wrapIv.length !== IV_BYTES || iv.length !== IV_BYTES || wrapTag.length !== TAG_BYTES || tag.length !== TAG_BYTES || wrappedKey.length !== MASTER_KEY_BYTES) {
    throw new CredentialCryptoError("INVALID_FORMAT", "El texto cifrado no tiene el formato esperado.");
  }
  return { keyId, wrapIv, wrapTag, wrappedKey, iv, tag, ciphertext };
}

export class CredentialCipher {
  constructor(private readonly ring: CredentialKeyRing) {}

  get activeKeyId(): string {
    return this.ring.activeKeyId;
  }

  /** Cifra y devuelve un texto autocontenido: aysv1:<keyId>:<6 partes base64url>. */
  encrypt(plaintext: Buffer, aad: Buffer): { keyId: string; ciphertext: string } {
    const dek = randomBytes(MASTER_KEY_BYTES);
    try {
      const payload = seal(dek, plaintext, aad);
      const wrapped = seal(this.ring.active.key, dek, aad);
      const keyId = this.ring.activeKeyId;
      const text = [FORMAT, keyId, b64(wrapped.iv), b64(wrapped.tag), b64(wrapped.ciphertext), b64(payload.iv), b64(payload.tag), b64(payload.ciphertext)].join(":");
      return { keyId, ciphertext: text };
    } finally {
      dek.fill(0);
    }
  }

  decrypt(value: string, aad: Buffer): Buffer {
    const envelope = parseEnvelope(value);
    const master = this.ring.get(envelope.keyId);
    if (!master) {
      throw new CredentialCryptoError("UNKNOWN_KEY", `La credencial se cifró con la clave "${envelope.keyId}", que no está configurada en este servidor.`);
    }
    let dek: Buffer | undefined;
    try {
      dek = open(master, envelope.wrapIv, envelope.wrapTag, envelope.wrappedKey, aad);
      return open(dek, envelope.iv, envelope.tag, envelope.ciphertext, aad);
    } catch {
      throw new CredentialCryptoError("DECRYPT_FAILED", "No se pudo descifrar la credencial: la clave no corresponde o los datos fueron alterados.");
    } finally {
      dek?.fill(0);
    }
  }

  /** Identificador de la clave maestra con la que se cifró el texto, sin descifrarlo. */
  keyIdOf(value: string): string {
    return parseEnvelope(value).keyId;
  }

  /** Re-envuelve la DEK con la clave activa; el contenido cifrado no cambia. */
  rewrap(value: string, aad: Buffer): { keyId: string; ciphertext: string } {
    const envelope = parseEnvelope(value);
    const master = this.ring.get(envelope.keyId);
    if (!master) {
      throw new CredentialCryptoError("UNKNOWN_KEY", `La credencial se cifró con la clave "${envelope.keyId}", que no está configurada en este servidor.`);
    }
    let dek: Buffer | undefined;
    try {
      dek = open(master, envelope.wrapIv, envelope.wrapTag, envelope.wrappedKey, aad);
      // Comprueba que el contenido también se descifra antes de re-envolver.
      open(dek, envelope.iv, envelope.tag, envelope.ciphertext, aad).fill(0);
      const wrapped = seal(this.ring.active.key, dek, aad);
      const keyId = this.ring.activeKeyId;
      return {
        keyId,
        ciphertext: [FORMAT, keyId, b64(wrapped.iv), b64(wrapped.tag), b64(wrapped.ciphertext), b64(envelope.iv), b64(envelope.tag), b64(envelope.ciphertext)].join(":"),
      };
    } catch (error) {
      if (error instanceof CredentialCryptoError) throw error;
      throw new CredentialCryptoError("DECRYPT_FAILED", "No se pudo descifrar la credencial: la clave no corresponde o los datos fueron alterados.");
    } finally {
      dek?.fill(0);
    }
  }
}

/** Nueva clave maestra aleatoria en base64 (para `npm run credentials:keygen`). */
export function generateMasterKey(): string {
  return randomBytes(MASTER_KEY_BYTES).toString("base64");
}

/** Acepta base64 (44 caracteres) o hexadecimal (64 caracteres) de exactamente 32 bytes. */
export function decodeMasterKey(raw: string): Buffer | undefined {
  const text = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9+/]{43}=$/.test(text)) {
    const key = Buffer.from(text, "base64");
    return key.length === MASTER_KEY_BYTES ? key : undefined;
  }
  return undefined;
}
