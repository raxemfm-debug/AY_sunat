/**
 * Genera una clave maestra aleatoria para CREDENTIALS_MASTER_KEY.
 * Uso: npm run credentials:keygen
 * La clave se imprime solo en tu terminal: cópiala al .env del servidor y a tu gestor de contraseñas.
 */
import { generateMasterKey } from "../../modules/credentials/credential-cipher.js";

process.stdout.write(`CREDENTIALS_MASTER_KEY=${generateMasterKey()}\n`);
process.stderr.write(
  "Copia esa línea a tu .env. Guárdala también en un gestor de contraseñas: si se pierde, los certificados y Claves SOL guardados no se pueden descifrar.\n",
);
