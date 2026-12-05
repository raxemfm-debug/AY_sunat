import forge from "node-forge";

export interface TestPfx {
  pfx: Buffer;
  password: string;
  certificatePem: string;
}

let sharedKeys: forge.pki.rsa.KeyPair | undefined;
function keys(): forge.pki.rsa.KeyPair {
  // Una sola clave RSA por proceso: generarla es lo lento.
  sharedKeys ??= forge.pki.rsa.generateKeyPair(2048);
  return sharedKeys;
}

/** PFX de prueba con validez y titular a medida (por ejemplo con el RUC en el serialNumber). */
export function buildTestPfx(options: {
  ruc?: string;
  password?: string;
  notBefore?: Date;
  notAfter?: Date;
  /** Usa otra clave privada que no corresponde al certificado. */
  mismatchedKey?: boolean;
} = {}): TestPfx {
  const pair = keys();
  const cert = forge.pki.createCertificate();
  cert.publicKey = pair.publicKey;
  cert.serialNumber = "0" + Math.floor(Math.random() * 1e12).toString(16);
  const now = Date.now();
  cert.validity.notBefore = options.notBefore ?? new Date(now - 24 * 3600 * 1000);
  cert.validity.notAfter = options.notAfter ?? new Date(now + 365 * 24 * 3600 * 1000);
  const attrs: forge.pki.CertificateField[] = [
    { name: "commonName", value: "EMPRESA DE PRUEBA" },
    { name: "countryName", value: "PE" },
  ];
  if (options.ruc) attrs.push({ shortName: "OU", value: `RUC ${options.ruc}` } as forge.pki.CertificateField);
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(pair.privateKey, forge.md.sha256.create());
  const password = options.password ?? "clave-del-pfx";
  const privateKey = options.mismatchedKey ? forge.pki.rsa.generateKeyPair(1024).privateKey : pair.privateKey;
  const asn1 = forge.pkcs12.toPkcs12Asn1(privateKey, [cert], password, { algorithm: "3des" });
  return {
    pfx: Buffer.from(forge.asn1.toDer(asn1).getBytes(), "binary"),
    password,
    certificatePem: forge.pki.certificateToPem(cert),
  };
}

/** Clave maestra de prueba determinista (nunca usar fuera de pruebas). */
export function testMasterKey(seed: number): Buffer {
  return Buffer.from(Array.from({ length: 32 }, (_, index) => (seed * 31 + index * 7) % 256));
}
