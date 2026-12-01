import { describe, expect, it } from "vitest";
import { MemorySessionRepository } from "../../../database/repositories/session.repository.js";
import { MemoryUserRepository } from "../../../database/repositories/user.repository.js";
import { AccessControlService } from "../access-control.service.js";
import { hashSessionToken, SessionService } from "../session.service.js";

const PASSWORD = "clave-segura-de-prueba";

async function setup(ttlMs = 60 * 60 * 1000) {
  let now = new Date("2026-11-28T12:00:00.000Z");
  const repo = new MemorySessionRepository();
  const access = new AccessControlService(new MemoryUserRepository());
  const sessions = new SessionService(repo, access, { ttlMs, now: () => now });
  const user = await access.registerUser({ email: "ana@aysunat.test", fullName: "Ana Prueba", password: PASSWORD });
  return { repo, access, sessions, user, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

describe("Sesiones de usuario", () => {
  it("emite tokens opacos de 256 bits y guarda solo su hash", async () => {
    const { sessions, repo, user } = await setup();
    const issued = await sessions.login("ana@aysunat.test", PASSWORD);
    expect(issued?.token).toMatch(/^ays_[A-Za-z0-9_-]{43}$/);
    expect(await repo.findActiveByTokenHash(issued!.token, new Date())).toBeNull();
    expect(await repo.findActiveByTokenHash(hashSessionToken(issued!.token), new Date("2026-11-28T12:00:01Z"))).toMatchObject({ userId: user.id });
    expect(await sessions.login("ana@aysunat.test", "otra-clave-larga")).toBeNull();
  });

  it("rechaza tokens mal formados, vencidos y revocados", async () => {
    const { sessions, user, advance } = await setup(60 * 60 * 1000);
    expect(await sessions.authenticate(undefined)).toBeNull();
    expect(await sessions.authenticate("Bearer abc")).toBeNull();
    const issued = await sessions.issue(user);
    expect((await sessions.authenticate(issued.token))?.user.id).toBe(user.id);
    advance(60 * 60 * 1000);
    expect(await sessions.authenticate(issued.token)).toBeNull();

    const second = await sessions.issue(user);
    const auth = await sessions.authenticate(second.token);
    await sessions.logout(auth!.tokenHash);
    expect(await sessions.authenticate(second.token)).toBeNull();
  });

  it("corta la sesión cuando la cuenta se desactiva y limpia sesiones vencidas", async () => {
    const { sessions, access, user, advance } = await setup(60 * 60 * 1000);
    const issued = await sessions.issue(user);
    await access.deactivateUser(user.id);
    expect(await sessions.authenticate(issued.token)).toBeNull();
    advance(2 * 60 * 60 * 1000);
    expect(await sessions.purgeExpired()).toBe(1);
  });

  it("revoca las demás sesiones del usuario sin tocar la actual", async () => {
    const { sessions, user } = await setup();
    const current = await sessions.issue(user);
    const other = await sessions.issue(user);
    expect(await sessions.revokeOtherSessions(user.id, hashSessionToken(current.token))).toBe(1);
    expect(await sessions.authenticate(current.token)).not.toBeNull();
    expect(await sessions.authenticate(other.token)).toBeNull();
  });
});
