import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let form: any;
beforeAll(async () => {
  form = await import(pathToFileURL(resolve(import.meta.dirname, "../app/members-form.js")).href);
});

const member = (userId: string, role: string, extra: Record<string, unknown> = {}) => ({ userId, role, email: `${userId}@demo.pe`, fullName: userId.toUpperCase(), ...extra });

describe("alta de miembros", () => {
  it("valida el correo y el rol, y avisa si ya es miembro", () => {
    const members = [member("ana", "OWNER")];
    expect(form.validateMemberForm({ email: "", role: "BILLING" }, members).email).toMatch(/Escribe/);
    expect(form.validateMemberForm({ email: "sin-arroba", role: "BILLING" }, members).email).toMatch(/nombre@dominio/);
    expect(form.validateMemberForm({ email: " ANA@demo.pe ", role: "BILLING" }, members).email).toMatch(/ya pertenece/);
    expect(form.validateMemberForm({ email: "luis@demo.pe", role: "JEFE" }, members).role).toMatch(/Elige/);
    expect(form.validateMemberForm({ email: "Luis@Demo.pe", role: "VIEWER" }, members)).toEqual({});
  });

  it("solo el titular puede dar el rol de titular", () => {
    expect(form.assignableRoles("OWNER")).toContain("OWNER");
    expect(form.assignableRoles("ADMIN")).toEqual(["ADMIN", "ACCOUNTANT", "BILLING", "VIEWER"]);
    expect(form.assignableRoles("BILLING")).toEqual([]);
  });
});

describe("acciones sobre cada miembro", () => {
  const members = [member("ana", "OWNER"), member("beto", "ADMIN"), member("caro", "BILLING")];

  it("un titular cambia y quita a otros, pero no puede quitarse si es el único titular", () => {
    const owner = { actorRole: "OWNER", actorId: "ana", canManage: true };
    const caro = form.memberActions(owner, members[2], members);
    expect(caro.roles).toEqual(form.ROLES);
    expect(caro.canRemove).toBe(true);
    const self = form.memberActions(owner, members[0], members);
    expect(self.roles).toEqual(["OWNER"]);
    expect(self.canRemove).toBe(false);
    expect(self.canLeave).toBe(false);
    expect(self.note).toMatch(/único titular/);
  });

  it("con dos titulares, uno puede bajar su rol o salir", () => {
    const two = [...members, member("dani", "OWNER")];
    const self = form.memberActions({ actorRole: "OWNER", actorId: "ana", canManage: true }, two[0], two);
    expect(self.roles).toEqual(form.ROLES);
    expect(self.canLeave).toBe(true);
    expect(self.canRemove).toBe(false);
  });

  it("un administrador no toca titulares ni puede subirse de rol", () => {
    const admin = { actorRole: "ADMIN", actorId: "beto", canManage: true };
    const ana = form.memberActions(admin, members[0], members);
    expect(ana.roles).toEqual(["OWNER"]);
    expect(ana.canRemove).toBe(false);
    expect(ana.note).toMatch(/Solo un titular/);
    const self = form.memberActions(admin, members[1], members);
    expect(self.roles).toEqual(["ADMIN", "ACCOUNTANT", "BILLING", "VIEWER"]);
    expect(self.canLeave).toBe(true);
    const caro = form.memberActions(admin, members[2], members);
    expect(caro.roles).not.toContain("OWNER");
    expect(caro.canRemove).toBe(true);
  });

  it("quien no administra solo puede salir", () => {
    const viewer = { actorRole: "BILLING", actorId: "caro", canManage: false };
    expect(form.memberActions(viewer, members[1], members)).toMatchObject({ roles: ["ADMIN"], canRemove: false, canLeave: false });
    expect(form.memberActions(viewer, members[2], members)).toMatchObject({ roles: ["BILLING"], canRemove: false, canLeave: true });
  });

  it("avisa al bajar el propio rol o al nombrar un titular", () => {
    expect(form.roleChangeWarning({ self: true, from: "OWNER", to: "ADMIN" })).toMatch(/No podrás volver/);
    expect(form.roleChangeWarning({ self: false, from: "ADMIN", to: "OWNER" })).toMatch(/puede hacer todo/);
    expect(form.roleChangeWarning({ self: false, from: "VIEWER", to: "BILLING" })).toBe("");
  });

  it("ordena titulares primero y luego por nombre", () => {
    const sorted = form.sortMembers([member("zoe", "VIEWER"), member("luis", "OWNER"), member("abel", "VIEWER")]);
    expect(sorted.map((m: any) => m.userId)).toEqual(["luis", "abel", "zoe"]);
  });
});

describe("historial", () => {
  const name = (id: string) => ({ ana: "Ana", caro: "Caro" } as Record<string, string>)[id] ?? "Usuario retirado";
  it("describe altas, cambios, retiros y salidas", () => {
    expect(form.describeMembershipEvent({ userId: "caro", actorUserId: "ana", previousRole: null, newRole: "BILLING" }, name)).toEqual({ action: "Agregado", detail: "Caro como Facturador" });
    expect(form.describeMembershipEvent({ userId: "caro", actorUserId: "ana", previousRole: "BILLING", newRole: "ADMIN" }, name).detail).toBe("Caro: Facturador → Administrador");
    expect(form.describeMembershipEvent({ userId: "x", actorUserId: "ana", previousRole: "VIEWER", newRole: null }, name)).toEqual({ action: "Retirado", detail: "Usuario retirado (era Consulta)" });
    expect(form.describeMembershipEvent({ userId: "caro", actorUserId: "caro", previousRole: "VIEWER", newRole: null }, name).action).toBe("Salió");
  });

  it("muestra los más recientes primero y limita la cantidad", () => {
    const events = Array.from({ length: 40 }, (_, i) => ({ createdAt: `2026-12-${String(1 + (i % 28)).padStart(2, "0")}T10:${String(i).padStart(2, "0")}:00Z` }));
    const recent = form.recentEvents(events);
    expect(recent).toHaveLength(30);
    expect(recent[0].createdAt >= recent[1].createdAt).toBe(true);
  });

  it("formatea fechas en hora de Lima", () => {
    expect(form.formatDateTime("2026-12-18T03:30:00Z")).toBe("17/12/2026 22:30");
  });
});
