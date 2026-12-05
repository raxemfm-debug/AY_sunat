import { beforeEach, describe, expect, it } from "vitest";
import { MemoryCompanyCredentialRepository } from "../../../database/repositories/company-credential.repository.js";
import { CompanyCredentialsService, CredentialError, maskUser } from "../company-credentials.service.js";
import { CredentialCipher, CredentialKeyRing } from "../credential-cipher.js";
import { buildTestPfx, testMasterKey } from "./test-certificates.js";

const company = { id: "11111111-1111-4111-8111-111111111111", ruc: "10445533811" };
const other = { id: "22222222-2222-4222-8222-222222222222", ruc: "20123456786" };
const actor = "33333333-3333-4333-8333-333333333333";
const DAY = 24 * 3600 * 1000;

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return error instanceof CredentialError ? error.code : `OTHER: ${String(error)}`;
  }
  return undefined;
}

describe("CompanyCredentialsService", () => {
  let repo: MemoryCompanyCredentialRepository;
  let service: CompanyCredentialsService;
  const cipher = () => new CredentialCipher(new CredentialKeyRing({ id: "k1", key: testMasterKey(1) }));

  beforeEach(() => {
    repo = new MemoryCompanyCredentialRepository();
    service = new CompanyCredentialsService(repo, { cipher: cipher() });
  });

  it("guarda el certificado cifrado, expone solo metadatos y lo entrega para firmar", async () => {
    const test = buildTestPfx({ ruc: company.ruc });
    const saved = await service.setCertificate(company, actor, { pfx: test.pfx, password: test.password });
    expect(saved.warnings).toEqual([]);
    expect(saved.info).toMatchObject({ rucMatches: true, status: "VALID", keyId: "k1", updatedBy: actor });
    expect(saved.info.fingerprintSha256).toMatch(/^[0-9a-f]{64}$/);

    const stored = await repo.find(company.id, "CERTIFICATE");
    expect(stored!.ciphertext).not.toContain("PRIVATE KEY");
    expect(JSON.stringify(stored)).not.toContain(test.password);

    const status = await service.getStatus(company.id);
    expect(JSON.stringify(status)).not.toMatch(/PRIVATE KEY|BEGIN CERTIFICATE|clave-del-pfx/);
    expect(status.certificate?.subject).toContain(company.ruc);

    const signing = await service.getSigningCertificate(company.id);
    expect(signing?.privateKeyPem).toContain("PRIVATE KEY");
    expect(signing?.certificatePem.replace(/\r/g, "")).toBe(test.certificatePem.replace(/\r/g, ""));
    expect(await service.getSigningCertificate(other.id)).toBeNull();
  });

  it("rechaza contraseña incorrecta, archivo inválido, certificado vencido o aún no vigente y clave que no corresponde", async () => {
    const test = buildTestPfx({ ruc: company.ruc });
    expect(await code(service.setCertificate(company, actor, { pfx: test.pfx, password: "otra" }))).toBe("INVALID_CERTIFICATE");
    expect(await code(service.setCertificate(company, actor, { pfx: Buffer.from("no es un pfx"), password: "" }))).toBe("INVALID_CERTIFICATE");
    const expired = buildTestPfx({ ruc: company.ruc, notBefore: new Date(Date.now() - 400 * DAY), notAfter: new Date(Date.now() - DAY) });
    expect(await code(service.setCertificate(company, actor, { pfx: expired.pfx, password: expired.password }))).toBe("CERTIFICATE_EXPIRED");
    const future = buildTestPfx({ ruc: company.ruc, notBefore: new Date(Date.now() + 5 * DAY) });
    expect(await code(service.setCertificate(company, actor, { pfx: future.pfx, password: future.password }))).toBe("CERTIFICATE_NOT_YET_VALID");
    const mismatched = buildTestPfx({ ruc: company.ruc, mismatchedKey: true });
    expect(await code(service.setCertificate(company, actor, { pfx: mismatched.pfx, password: mismatched.password }))).toBe("INVALID_CERTIFICATE");
    expect(await repo.find(company.id, "CERTIFICATE")).toBeNull();
  });

  it("avisa si el RUC no aparece en el certificado o si vence pronto", async () => {
    const test = buildTestPfx({ ruc: other.ruc, notAfter: new Date(Date.now() + 10 * DAY) });
    const saved = await service.setCertificate(company, actor, { pfx: test.pfx, password: test.password });
    expect(saved.info.rucMatches).toBe(false);
    expect(saved.info.status).toBe("EXPIRING_SOON");
    expect(saved.warnings.join(" ")).toMatch(/RUC 10445533811 no aparece/);
    expect(saved.warnings.join(" ")).toMatch(/vence en \d+ día/);
  });

  it("marca como vencido un certificado guardado cuando pasa su fecha", async () => {
    const test = buildTestPfx({ ruc: company.ruc, notAfter: new Date(Date.now() + 2 * DAY) });
    await service.setCertificate(company, actor, { pfx: test.pfx, password: test.password });
    const later = new CompanyCredentialsService(repo, { cipher: cipher(), now: () => new Date(Date.now() + 3 * DAY) });
    expect((await later.getStatus(company.id)).certificate).toMatchObject({ status: "EXPIRED", daysToExpiry: 0 });
  });

  it("guarda la Clave SOL cifrada, la entrega solo internamente y valida el formato", async () => {
    const saved = await service.setSolCredentials(company, actor, { solUser: " usuario1 ", solPassword: " Clave Con Espacios " });
    expect(saved.info).toMatchObject({ solUserHint: "US*****1", sunatUsernameHint: "10445533811US*****1" });
    expect(JSON.stringify(await service.getStatus(company.id))).not.toMatch(/USUARIO1|Clave Con Espacios/);
    expect(await service.getSolCredentials(company.id)).toEqual({ usuarioSol: "USUARIO1", claveSol: " Clave Con Espacios " });

    const withRuc = await service.setSolCredentials(company, actor, { solUser: "10445533811USUARIO2", solPassword: "x" });
    expect(withRuc.warnings[0]).toMatch(/Quitamos el RUC/);
    expect((await service.getSolCredentials(company.id))?.usuarioSol).toBe("USUARIO2");

    expect(await code(service.setSolCredentials(company, actor, { solUser: "con espacio", solPassword: "x" }))).toBe("INVALID_SOL_CREDENTIALS");
    expect(await code(service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "" }))).toBe("INVALID_SOL_CREDENTIALS");
    expect(await code(service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "a\nb" }))).toBe("INVALID_SOL_CREDENTIALS");
    expect((await service.setSolCredentials(company, actor, { solUser: "MODDATOS", solPassword: "moddatos" })).warnings[0]).toMatch(/beta/);
  });

  it("una credencial copiada a otra empresa no se puede usar", async () => {
    await service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "secreta" });
    const stored = await repo.find(company.id, "SOL");
    await repo.save({ ...stored!, companyId: other.id, actorUserId: null, action: "SOL_SET" });
    expect(await code(service.getSolCredentials(other.id))).toBe("CREDENTIAL_UNREADABLE");
  });

  it("sin clave maestra: informa el estado pero no guarda ni descifra", async () => {
    await service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "secreta" });
    const noKey = new CompanyCredentialsService(repo, { cipher: null });
    expect(await noKey.getStatus(company.id)).toMatchObject({ encryptionConfigured: false, activeKeyId: null, sol: { solUserHint: "US*****1" } });
    expect(await code(noKey.getSolCredentials(company.id))).toBe("ENCRYPTION_NOT_CONFIGURED");
    expect(await code(noKey.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "x" }))).toBe("ENCRYPTION_NOT_CONFIGURED");
  });

  it("borra credenciales, registra el historial sin secretos y responde NOT_FOUND si no había", async () => {
    const test = buildTestPfx({ ruc: company.ruc });
    await service.setCertificate(company, actor, { pfx: test.pfx, password: test.password });
    await service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "secreta" });
    await service.delete(company.id, "SOL", actor);
    expect(await service.getSolCredentials(company.id)).toBeNull();
    expect(await code(service.delete(company.id, "SOL", actor))).toBe("CREDENTIAL_NOT_FOUND");
    const events = await service.listEvents(company.id);
    expect(events.map((event) => event.action)).toEqual(["SOL_DELETED", "SOL_SET", "CERTIFICATE_SET"]);
    expect(JSON.stringify(events)).not.toMatch(/secreta|PRIVATE KEY|clave-del-pfx/);
  });

  it("rota todas las credenciales a la clave nueva y deja constancia", async () => {
    await service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "secreta" });
    await service.setSolCredentials(other, actor, { solUser: "USUARIO2", solPassword: "otra" });
    const rotated = new CompanyCredentialsService(repo, {
      cipher: new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) }, [{ id: "k1", key: testMasterKey(1) }])),
    });
    expect(await rotated.rotateToActiveKey()).toEqual({ rotated: 2, skipped: 0, failed: [] });
    expect(await rotated.rotateToActiveKey()).toEqual({ rotated: 0, skipped: 0, failed: [] });
    const onlyNew = new CompanyCredentialsService(repo, { cipher: new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) })) });
    expect(await onlyNew.getSolCredentials(other.id)).toEqual({ usuarioSol: "USUARIO2", claveSol: "otra" });
    expect((await onlyNew.listEvents(company.id))[0].action).toBe("KEY_ROTATED");
  });

  it("si falta una clave anterior, la rotación informa el fallo sin quedarse en bucle", async () => {
    await service.setSolCredentials(company, actor, { solUser: "USUARIO1", solPassword: "secreta" });
    const missingOld = new CompanyCredentialsService(repo, { cipher: new CredentialCipher(new CredentialKeyRing({ id: "k2", key: testMasterKey(2) })) });
    const result = await missingOld.rotateToActiveKey();
    expect(result.rotated).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0].reason).toMatch(/"k1"/);
  });

  it("enmascara usuarios cortos y largos", () => {
    expect(maskUser("MODDATOS")).toBe("MO*****S");
    expect(maskUser("ABC")).toBe("A**");
  });
});
