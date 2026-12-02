import { CredentialKeyRing, decodeMasterKey, KEY_ID_PATTERN, type MasterKey } from "./credential-cipher.js";

export const DEFAULT_CREDENTIALS_KEY_ID = "k1";

export type KeyRingConfig =
  | { ok: true; ring: CredentialKeyRing | null }
  | { ok: false; message: string };

/**
 * Lee la clave maestra de credenciales desde el entorno:
 * - CREDENTIALS_MASTER_KEY: 32 bytes en base64 (44 caracteres) o hex (64). Genérala con `npm run credentials:keygen`.
 * - CREDENTIALS_KEY_ID: nombre corto de esa clave (por defecto "k1"); cámbialo al rotar.
 * - CREDENTIALS_PREVIOUS_KEYS: claves anteriores "id:clave,id:clave", solo para descifrar mientras rotas.
 * Sin CREDENTIALS_MASTER_KEY devuelve ring null (la API arranca, pero no guarda ni usa credenciales).
 */
export function parseCredentialKeyRing(env: NodeJS.ProcessEnv): KeyRingConfig {
  const raw = env.CREDENTIALS_MASTER_KEY?.trim() ?? "";
  const previousRaw = env.CREDENTIALS_PREVIOUS_KEYS?.trim() ?? "";
  if (raw === "") {
    if (previousRaw !== "") {
      return { ok: false, message: "CREDENTIALS_PREVIOUS_KEYS está definida pero falta CREDENTIALS_MASTER_KEY (la clave activa)." };
    }
    return { ok: true, ring: null };
  }
  const key = decodeMasterKey(raw);
  if (!key) {
    return { ok: false, message: "CREDENTIALS_MASTER_KEY no es válida: debe ser una clave de 32 bytes en base64 (44 caracteres) o hexadecimal (64)." };
  }
  if (key.every((byte) => byte === key[0])) {
    return { ok: false, message: "CREDENTIALS_MASTER_KEY no es aleatoria (todos sus bytes son iguales). Genera una con `npm run credentials:keygen`." };
  }
  const id = env.CREDENTIALS_KEY_ID?.trim() || DEFAULT_CREDENTIALS_KEY_ID;
  if (!KEY_ID_PATTERN.test(id)) {
    return { ok: false, message: `CREDENTIALS_KEY_ID="${id}" no es válido: usa hasta 32 letras, números, guion o guion bajo.` };
  }

  const previous: MasterKey[] = [];
  if (previousRaw !== "") {
    for (const entry of previousRaw.split(",").map((part) => part.trim()).filter(Boolean)) {
      const separator = entry.indexOf(":");
      const previousId = separator > 0 ? entry.slice(0, separator) : "";
      const previousKey = separator > 0 ? decodeMasterKey(entry.slice(separator + 1)) : undefined;
      if (!KEY_ID_PATTERN.test(previousId) || !previousKey) {
        return { ok: false, message: "CREDENTIALS_PREVIOUS_KEYS no es válida: usa el formato id:clave separado por comas (por ejemplo k1:<clave base64>)." };
      }
      if (previousId === id && !previousKey.equals(key)) {
        return { ok: false, message: `CREDENTIALS_PREVIOUS_KEYS repite el identificador activo "${id}" con otra clave; usa un CREDENTIALS_KEY_ID nuevo al rotar.` };
      }
      previous.push({ id: previousId, key: previousKey });
    }
  }
  try {
    return { ok: true, ring: new CredentialKeyRing({ id, key }, previous) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
