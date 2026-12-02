/**
 * Re-cifra todas las credenciales guardadas con la clave maestra activa.
 * Uso (después de cambiar CREDENTIALS_MASTER_KEY / CREDENTIALS_KEY_ID y poner la anterior en CREDENTIALS_PREVIOUS_KEYS):
 *   npm run credentials:rotate
 * Cuando termine sin fallos, ya puedes quitar la clave anterior de CREDENTIALS_PREVIOUS_KEYS.
 */
import { createPersistence } from "../../database/persistence.js";
import { CompanyCredentialsService } from "../../modules/credentials/company-credentials.service.js";
import { CredentialCipher } from "../../modules/credentials/credential-cipher.js";
import { parseCredentialKeyRing } from "../../modules/credentials/key-config.js";

async function main(): Promise<void> {
  const config = parseCredentialKeyRing(process.env);
  if (!config.ok) throw new Error(config.message);
  if (!config.ring) throw new Error("Falta CREDENTIALS_MASTER_KEY en el .env.");
  const persistence = createPersistence({ databaseUrl: process.env.DATABASE_URL, allowMemory: false });
  try {
    const service = new CompanyCredentialsService(persistence.credentials, { cipher: new CredentialCipher(config.ring) });
    const result = await service.rotateToActiveKey();
    process.stdout.write(`Clave activa: ${config.ring.activeKeyId}. Re-cifradas: ${result.rotated}. Cambiadas por otro proceso: ${result.skipped}.\n`);
    for (const failure of result.failed) {
      process.stderr.write(`✖ ${failure.companyId} (${failure.kind}): ${failure.reason}\n`);
    }
    if (result.failed.length > 0) {
      process.stderr.write("Algunas credenciales no se pudieron re-cifrar: no quites todavía sus claves de CREDENTIALS_PREVIOUS_KEYS.\n");
      process.exitCode = 1;
    } else if (result.rotated + result.skipped > 0) {
      process.stdout.write("Listo. Ya puedes quitar las claves anteriores de CREDENTIALS_PREVIOUS_KEYS.\n");
    }
  } finally {
    await persistence.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
