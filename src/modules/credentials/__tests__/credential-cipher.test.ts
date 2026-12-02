import { describe, expect, it } from "vitest";
import {
  CredentialCipher,
  CredentialCryptoError,
  CredentialKeyRing,
  credentialAad,
  decodeMasterKey,
  generateMasterKey,
} from "../credential-cipher.js";
import { parseCredentialKeyRing } from "../key-config.js";
import { testMasterKey } from "./test-certificates.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const ringK1 = new CredentialKeyRing({ id: "k1", key: testMasterKey(1) });
const secret = Buffer.from("clave-sol-super-secreta", "utf8");

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof CredentialCryptoError ? error.code : "OTHER";
  }
  return undefined;
}

describe("Cifrado de credenciales (AES-256-GCM con sobre)", () => {
  it("cifra y descifra; el texto cifrado no contiene el secreto y cambia en cada cifrado", () => {
    const cipher = new CredentialCipher(ringK1);
    const aad = credentialAad(COMPANY_A, "SOL");
    const first = cipher.encrypt(secret, aad);
    const second = cipher.encrypt(secret, aad);
    expect(first.keyId).toBe("k1");
    expect(first.ciphertext.startsWith("aysv1:k1:")).toBe(true);
    expect(first.ciphertext).not.toContain("secreta");
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(cipher.decrypt(first.ciphertext, aad).toString("utf8")).toBe("clave-sol-super-secreta");
  });

  it("no descifra si el texto se copia a otra empresa u otro tipo de credencial", () => {
    const cipher = new CredentialCipher(ringK1);
    const { ciphertext } = cipher.encrypt(secret, credentialAad(COMPANY_A, "SOL"));
    expect(errorCode(() => cipher.decrypt(ciphertext, credentialAad(COMPANY_B, "SOL")))).toBe("DECRYPT_FAILED");
    expect(errorCode(() => cipher.decrypt(ciphertext, credentialAad(COMPANY_A, "CERTIFICATE")))).toBe("DECRYPT_FAILED");
  });

  it("detecta cualquier alteración del texto cifrado", () => {
    const cipher = new CredentialCipher(ringK1);
    const aad = credentialAad(COMPANY_A, "SOL");
    const parts = cipher.encrypt(secret, aad).ciphertext.split(":");
    for (const index of [2, 3, 4, 5, 6, 7]) {
      const tampered = [...parts];
      const bytes = Buffer.from(tampered[index], "base64url");
      bytes[0] ^= 0x01;
      tampered[index] = bytes.toString("base64url");
      expect(errorCode(() => cipher.decrypt(tampered.join(":"), aad))).toMatch(/DECRYPT_FAILED|INVALID_FORMAT/);
    }
    expect(errorCode(() => cipher.decrypt("texto-plano", aad))).toBe("INVALID_FORMAT");
  });

  it("con otra clave maestra no se puede descifrar", () => {
    const aad = credentialAad(COMPANY_A, "SOL");
    const { ciphertext } = new CredentialCipher(ringK1).encrypt(secret, aad);
    const otherSameId = new CredentialCipher(new CredentialKeyRing({ id: "k1", key: testMasterKey(2) }));
    expect(errorCode(() => otherSameId.decrypt(ciphertext, aad))).toBe("DECRYPT_FAILED");
    const otherId = new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) }));
    expect(errorCode(() => otherId.decrypt(ciphertext, aad))).toBe("UNKNOWN_KEY");
  });

  it("rota: la clave nueva re-envuelve lo cifrado con la anterior, que luego ya no hace falta", () => {
    const aad = credentialAad(COMPANY_A, "CERTIFICATE");
    const old = new CredentialCipher(ringK1).encrypt(secret, aad);
    const rotating = new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) }, [{ id: "k1", key: testMasterKey(1) }]));
    expect(rotating.decrypt(old.ciphertext, aad).toString()).toBe(secret.toString());
    const next = rotating.rewrap(old.ciphertext, aad);
    expect(next.keyId).toBe("k2");
    expect(rotating.keyIdOf(next.ciphertext)).toBe("k2");
    const onlyNew = new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) }));
    expect(onlyNew.decrypt(next.ciphertext, aad).toString()).toBe(secret.toString());
    expect(errorCode(() => onlyNew.decrypt(old.ciphertext, aad))).toBe("UNKNOWN_KEY");
  });

  it("genera y decodifica claves de 32 bytes (base64 o hex) y rechaza el resto", () => {
    const generated = generateMasterKey();
    expect(decodeMasterKey(generated)?.length).toBe(32);
    expect(generateMasterKey()).not.toBe(generated);
    expect(decodeMasterKey("ab".repeat(32))?.length).toBe(32);
    expect(decodeMasterKey("corta")).toBeUndefined();
    expect(decodeMasterKey(Buffer.alloc(16, 1).toString("base64"))).toBeUndefined();
  });
});

describe("Configuración de la clave maestra (CREDENTIALS_*)", () => {
  const key = testMasterKey(5).toString("base64");
  const previous = testMasterKey(6).toString("base64");

  it("sin clave: la API puede arrancar pero sin credenciales", () => {
    expect(parseCredentialKeyRing({})).toEqual({ ok: true, ring: null });
  });

  it("acepta clave activa con ID por defecto y claves anteriores", () => {
    const parsed = parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: key });
    expect(parsed.ok && parsed.ring?.activeKeyId).toBe("k1");
    const rotated = parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: key, CREDENTIALS_KEY_ID: "k2", CREDENTIALS_PREVIOUS_KEYS: `k1:${previous}` });
    expect(rotated.ok && rotated.ring?.keyIds()).toEqual(["k2", "k1"]);
  });

  it("rechaza claves mal escritas, no aleatorias, IDs inválidos o anteriores sin activa", () => {
    expect(parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: "12345" }).ok).toBe(false);
    expect(parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") }).ok).toBe(false);
    expect(parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: key, CREDENTIALS_KEY_ID: "con espacio" }).ok).toBe(false);
    expect(parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: key, CREDENTIALS_PREVIOUS_KEYS: "sin-formato" }).ok).toBe(false);
    expect(parseCredentialKeyRing({ CREDENTIALS_MASTER_KEY: key, CREDENTIALS_PREVIOUS_KEYS: `k1:${previous}` }).ok).toBe(false);
    expect(parseCredentialKeyRing({ CREDENTIALS_PREVIOUS_KEYS: `k1:${previous}` }).ok).toBe(false);
  });
});
