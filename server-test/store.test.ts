// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { SystemStore, StoreError } from "../server/systemStore.js";
import { testDb } from "./helpers.js";
import crypto from "node:crypto";

let s: SystemStore;
const uid = () => crypto.randomUUID();
async function seed() {
  // stub auth rows are created by inserting into auth.users via the store's db: use createProfile with fresh uuids
}
beforeEach(async () => { const db = await testDb(); s = new SystemStore(db, "test-secret"); (s as any)._db = db; });

async function mkUser(name: string, role: "ADMIN" | "USER", active = true) {
  const db = (s as any)._db; const id = uid();
  await db.query(`insert into auth.users (id,email) values ($1,$2)`, [id, `${name}@x`]);
  const p = await s.createProfile({ authId: id, username: name, displayName: name, role });
  if (!active) await db.query(`update profiles set active=false where id=$1`, [p.id]);
  return p;
}

describe("profiles", () => {
  it("enforces case-insensitive unique usernames", async () => {
    await mkUser("Abdullah", "ADMIN");
    await expect(mkUser("abdullah", "USER")).rejects.toMatchObject({ status: 409 });
  });
  it("keeps legacy integer ids and moves the sequence past them", async () => {
    const db = (s as any)._db; const a = uid(), b = uid(), c = uid();
    for (const [x, n] of [[a, "a"], [b, "b"], [c, "c"]]) await db.query(`insert into auth.users (id,email) values ($1,$2)`, [x, n]);
    await s.createProfile({ id: 1, authId: a, username: "Abdullah", displayName: "", role: "ADMIN" });
    await s.createProfile({ id: 2, authId: b, username: "Gate_1", displayName: "Gate_1", role: "USER" });
    await s.syncProfileSequence();
    const p = await s.createProfile({ authId: c, username: "new", displayName: "new", role: "USER" });
    expect(p.id).toBe(3);
  });
  it("refuses to demote, disable or delete the last active ADMIN", async () => {
    const admin = await mkUser("root", "ADMIN"); const other = await mkUser("gate", "USER");
    await expect(s.updateProfile(admin.id, admin.id, { role: "USER" })).rejects.toMatchObject({ status: 409 });
    await expect(s.updateProfile(admin.id, admin.id, { active: false })).rejects.toMatchObject({ status: 409 });
    await expect(s.deleteProfile(admin.id, admin.id)).rejects.toMatchObject({ status: 409, message: "You cannot delete your own account" });
    const second = await mkUser("root2", "ADMIN");
    await expect(s.updateProfile(admin.id, second.id, { role: "USER" })).resolves.toMatchObject({ role: "USER" });
    await expect(s.deleteProfile(second.id, admin.id)).rejects.toBeInstanceOf(StoreError); // second is now USER -> 403
    await expect(s.deleteProfile(admin.id, other.id)).resolves.toBeTypeOf("string");
  });
  it("only an active ADMIN may change users", async () => {
    const admin = await mkUser("root", "ADMIN"); const u = await mkUser("gate", "USER");
    await expect(s.updateProfile(u.id, admin.id, { displayName: "x" })).rejects.toMatchObject({ status: 403 });
  });
});

describe("sessions", () => {
  it("is valid until revoked, expired or the account disabled", async () => {
    const admin = await mkUser("root", "ADMIN"); const u = await mkUser("gate", "USER");
    await s.createSession("s1", u.id, 12);
    expect((await s.profileForSession("s1"))?.username).toBe("gate");
    await s.updateProfile(admin.id, u.id, { active: false });
    expect(await s.profileForSession("s1")).toBeNull();
    await s.updateProfile(admin.id, u.id, { active: true });
    expect(await s.profileForSession("s1")).toBeNull(); // security change revoked the session
    await s.createSession("s2", u.id, 12); await s.revokeSession("s2");
    expect(await s.profileForSession("s2")).toBeNull();
    await s.createSession("s3", u.id, -1);
    expect(await s.profileForSession("s3")).toBeNull();
  });
});

describe("locks, ledger, rate limit", () => {
  it("lock is exclusive, re-entrant for the owner, and expires", async () => {
    expect(await s.acquireLock("k", "a", 5000)).toBe(true);
    expect(await s.acquireLock("k", "b", 5000)).toBe(false);
    expect(await s.acquireLock("k", "a", 5000)).toBe(true);
    await s.releaseLock("k", "b"); expect(await s.acquireLock("k", "b", 5000)).toBe(false);
    await s.releaseLock("k", "a"); expect(await s.acquireLock("k", "b", 5000)).toBe(true);
    expect(await s.acquireLock("e", "a", -1000)).toBe(true);
    expect(await s.acquireLock("e", "b", 5000)).toBe(true); // expired lock is taken over
  });
  it("only one of many concurrent claims of the same operation id wins", async () => {
    const claims = await Promise.all(Array.from({ length: 10 }, () => s.claimOperation({ operationId: "op-12345678", userId: 1, direction: "IN", fingerprint: "f", payload: { a: 1 } })));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
  it("ledger state machine: write_started survives requeue, commit clears the payload, delete is a tombstone", async () => {
    await s.claimOperation({ operationId: "op-aaaaaaaa", userId: 1, direction: "IN", fingerprint: "f", payload: { id: "1" } });
    await s.markWriteStarted("op-aaaaaaaa"); await s.fail("op-aaaaaaaa", "boom", true);
    let l = (await s.ledger("op-aaaaaaaa"))!; expect([l.state, l.writeStarted, l.attempts]).toEqual(["FAILED", true, 1]);
    expect(await s.requeue(["op-aaaaaaaa"])).toBe(1);
    l = (await s.ledger("op-aaaaaaaa"))!; expect([l.state, l.writeStarted, l.attempts]).toEqual(["PENDING", true, 0]);
    await s.commit("op-aaaaaaaa", "APPROVED");
    l = (await s.ledger("op-aaaaaaaa"))!; expect([l.state, l.payload]).toEqual(["COMMITTED", null]);
    expect(await s.markDeleted(["op-aaaaaaaa"])).toBe(1);
    await s.commit("op-aaaaaaaa", "APPROVED"); // a late commit must not resurrect a deleted operation
    expect((await s.ledger("op-aaaaaaaa"))!.state).toBe("DELETED");
  });
  it("rate limit blocks after max hits and resets with the window", async () => {
    for (let i = 0; i < 3; i++) expect((await s.hit("login:x", 60_000, 3)).allowed).toBe(true);
    expect((await s.hit("login:x", 60_000, 3)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect((await s.hit("login:x", 10, 3)).allowed).toBe(true);
  });
  it("settings, audit and backups work; backups never contain password hashes", async () => {
    expect(await s.getSetting("duplicateMode", "x")).toBe("block");
    await s.setSetting("duplicateMode", "warn"); expect(await s.getSetting("duplicateMode", "x")).toBe("warn");
    await s.audit(1, "LOGIN"); expect((await s.recentAudit(5))[0]).toMatchObject({ action: "LOGIN" });
    const b = await s.createBackup("manual"); expect((await s.listBackups())[0]!.name).toBe(b.name);
    const row = (await (s as any)._db.query(`select data from system_backups`))[0].data;
    expect(JSON.stringify(row)).not.toMatch(/\$2[aby]\$/);
  });
});
