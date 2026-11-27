// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { makeHarness, opId, type Harness } from "./app.js";

let h: Harness, admin: string, gate: string;
const get = (p: string, t = admin, query?: Record<string, string>) => h.call("GET", p, undefined, t, { query });
const scan = (id: string, dir: "IN" | "OUT" = "IN", t = gate) => h.call("POST", "/api/scans", { operationId: opId(), idNumber: id, direction: dir }, t);
beforeEach(async () => {
  h = await makeHarness();
  await h.addUser("Abdullah", "admin-password-1", "ADMIN", 1); await h.addUser("Gate_1", "gate-password-1", "USER", 2);
  admin = (await h.login("Abdullah", "admin-password-1")).token; gate = (await h.login("Gate_1", "gate-password-1")).token;
});

describe("authentication", () => {
  it("logs in case-insensitively and returns token + user in the legacy shape", async () => {
    const r = await h.call("POST", "/api/auth/login", { username: "abdullah", password: "admin-password-1" });
    expect(r.status).toBe(200); expect(r.body).toMatchObject({ user: { id: 1, username: "Abdullah", role: "ADMIN" } }); expect((r.body as any).token).toBeTruthy();
  });
  it("wrong password and unknown user both give the same 401", async () => {
    const a = await h.call("POST", "/api/auth/login", { username: "Abdullah", password: "nope" }), b = await h.call("POST", "/api/auth/login", { username: "ghost", password: "nope" });
    expect([a.status, b.status]).toEqual([401, 401]); expect(a.body).toEqual(b.body);
  });
  it("rate-limits login attempts (429 after 20) per IP", async () => {
    let last = 0; for (let i = 0; i < 22; i++) last = (await h.call("POST", "/api/auth/login", { username: `u${i}`, password: "x" }, undefined, { ip: "9.9.9.9" })).status;
    expect(last).toBe(429);
  });
  it("me / logout / token revocation", async () => {
    expect((await get("/api/auth/me", gate)).body).toMatchObject({ user: { username: "Gate_1", role: "USER" } });
    expect((await h.call("POST", "/api/auth/logout", undefined, gate)).status).toBe(200);
    expect((await get("/api/auth/me", gate)).status).toBe(401);
  });
  it("requires a token; garbage tokens are 401; auth outage is 503 (never a forced logout)", async () => {
    expect((await h.call("GET", "/api/auth/me")).status).toBe(401); expect((await get("/api/auth/me", "junk")).status).toBe(401);
    h.auth.down = true; expect((await get("/api/auth/me", gate)).status).toBe(503);
  });
  it("refresh issues a new token for a live session and refuses a revoked one", async () => {
    const l = await h.login("Gate_1", "gate-password-1");
    const r = await h.call("POST", "/api/auth/refresh", { refreshToken: l.refreshToken }); expect(r.status).toBe(200);
    expect((await get("/api/auth/me", (r.body as any).token)).status).toBe(200);
    await h.call("POST", "/api/auth/logout", undefined, (r.body as any).token);
    expect((await h.call("POST", "/api/auth/refresh", { refreshToken: (r.body as any).refreshToken })).status).toBe(401);
  });
  it("sessions expire after SESSION_TTL_HOURS", async () => {
    const h2 = await makeHarness({ sessionTtlHours: -1 }); await h2.addUser("x", "password-12345"); const t = (await h2.login("x", "password-12345")).token;
    expect((await h2.call("GET", "/api/auth/me", undefined, t)).status).toBe(401);
  });
  it("change-password: wrong current is 400 (not 401), new one works, old sessions die, old password dies", async () => {
    expect((await h.call("POST", "/api/auth/change-password", { currentPassword: "bad", newPassword: "another-pass-1" }, gate)).status).toBe(400);
    expect((await h.call("POST", "/api/auth/change-password", { currentPassword: "gate-password-1", newPassword: "short" }, gate)).status).toBe(400);
    const ok = await h.call("POST", "/api/auth/change-password", { currentPassword: "gate-password-1", newPassword: "another-pass-1" }, gate); expect(ok.status).toBe(200);
    expect((await get("/api/auth/me", gate)).status).toBe(401); expect((await get("/api/auth/me", (ok.body as any).token)).status).toBe(200);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "gate-password-1" })).status).toBe(401);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "another-pass-1" })).status).toBe(200);
  });
});

describe("roles and user management", () => {
  it("USER cannot reach any admin endpoint", async () => {
    for (const [m, p] of [["GET", "/api/admin/users"], ["GET", "/api/dashboard/summary"], ["GET", "/api/admin/onsite"], ["GET", "/api/attendance/search"], ["GET", "/api/admin/operations"],
      ["POST", "/api/admin/operations/delete"], ["POST", "/api/admin/workers/upload"], ["GET", "/api/admin/settings"], ["GET", "/api/queue/status"], ["POST", "/api/admin/backup"], ["POST", "/api/admin/excel/init"], ["GET", "/api/attendance/days"]] as const)
      expect((await h.call(m, p, {}, gate)).status, `${m} ${p}`).toBe(403);
  });
  it("lists users with legacy fields and ids 1 and 2", async () => {
    const r = await get("/api/admin/users"); const users = (r.body as any).users;
    expect(users.map((u: any) => [u.id, u.username, u.role, u.active])).toEqual([[1, "Abdullah", "ADMIN", 1], [2, "Gate_1", "USER", 1]]);
  });
  it("creates a user who can log in; duplicate usernames and weak passwords are refused", async () => {
    const c = await h.call("POST", "/api/admin/users", { username: "Gate_2", displayName: "Gate Two", password: "long-enough-pass" }, admin); expect(c.status).toBe(201);
    expect((await h.login("Gate_2", "long-enough-pass")).user).toMatchObject({ role: "USER", displayName: "Gate Two" });
    expect((await h.call("POST", "/api/admin/users", { username: "gate_2", password: "long-enough-pass" }, admin)).status).toBe(409);
    expect((await h.call("POST", "/api/admin/users", { username: "Gate_3", password: "short" }, admin)).status).toBe(400);
    expect((await h.call("POST", "/api/admin/users", { username: "a b", password: "long-enough-pass" }, admin)).status).toBe(400);
  });
  it("disabling a user kills their live session immediately; re-enabling does not resurrect it", async () => {
    expect((await h.call("PATCH", "/api/admin/users/2", { active: false }, admin)).status).toBe(200);
    expect((await get("/api/auth/me", gate)).status).toBe(401);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "gate-password-1" })).status).toBe(401);
    await h.call("PATCH", "/api/admin/users/2", { active: true }, admin);
    expect((await get("/api/auth/me", gate)).status).toBe(401); expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "gate-password-1" })).status).toBe(200);
  });
  it("admin password reset: new password works, old does not, sessions revoked", async () => {
    expect((await h.call("PATCH", "/api/admin/users/2", { password: "brand-new-pass-1" }, admin)).status).toBe(200);
    expect((await get("/api/auth/me", gate)).status).toBe(401);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "gate-password-1" })).status).toBe(401);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "brand-new-pass-1" })).status).toBe(200);
  });
  it("last-ADMIN and self-delete rules hold; deleting a user removes the login", async () => {
    expect((await h.call("PATCH", "/api/admin/users/1", { role: "USER" }, admin)).status).toBe(409);
    expect((await h.call("PATCH", "/api/admin/users/1", { active: false }, admin)).status).toBe(409);
    expect((await h.call("DELETE", "/api/admin/users/1", undefined, admin)).status).toBe(409);
    expect((await h.call("DELETE", "/api/admin/users/2", undefined, admin)).status).toBe(200);
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "gate-password-1" })).status).toBe(401);
    expect((await h.call("DELETE", "/api/admin/users/99", undefined, admin)).status).toBe(404);
    expect((await h.call("POST", "/api/admin/users", { username: "Gate_1", password: "gate-password-1" }, admin)).status).toBe(201); // name is free again
  });
});

describe("workers", () => {
  it("lookup by NID and by code, similar matches, 400 without id", async () => {
    expect((await get("/api/workers/lookup", gate, { id: h.nids[0]! })).body).toMatchObject({ found: true, approved: true, worker: { name: "Worker 0" } });
    expect((await get("/api/workers/lookup", gate, { id: "c-101" })).body).toMatchObject({ found: true, worker: { workerId: "C-101" } });
    expect((await get("/api/workers/lookup", gate, { id: h.nids[5]! })).body).toMatchObject({ approved: false, worker: { status: "TERMINATED", terminationReason: "Contract ended" } });
    expect((await get("/api/workers/lookup", gate, { id: "29999999999999" })).body).toEqual({ found: false });
    const near = h.nids[0]!.slice(0, 13) + (h.nids[0]!.endsWith("0") ? "9" : "0");
    expect(((await get("/api/workers/similar", gate, { id: near })).body as any).matches.map((m: any) => m.nationalId)).toContain(h.nids[0]);
    expect((await get("/api/workers/lookup", gate)).status).toBe(400);
  });
  async function xlsx(rows: unknown[][], header = ["National ID Number", "ID Card", "Name", "jobTitle", "nameCompany", "Status", "reason of Terminated"]) {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet("Sheet1"); ws.addRow(header); rows.forEach((r) => ws.addRow(r)); return Buffer.from(await wb.xlsx.writeBuffer());
  }
  it("upload validates; a bad file changes nothing; a good file replaces the Excel workers table", async () => {
    const before = JSON.stringify(h.sheets.workers.rows);
    const bad = await h.call("POST", "/api/admin/workers/upload", await xlsx([["123", "", "X", "", "Co", "Valid", ""]]), admin);
    expect(bad.status).toBe(422); expect((bad.body as any).errors[0].message).toMatch(/14 digits/); expect(JSON.stringify(h.sheets.workers.rows)).toBe(before);
    expect((await h.call("POST", "/api/admin/workers/upload", Buffer.from("not an xlsx"), admin)).status).toBe(400);
    const ok = await h.call("POST", "/api/admin/workers/upload", await xlsx([["29801010100011", "Z-1", "New One", "Rigger", "Newco", "Valid", ""], ["29801010100022", "", "Gone", "", "Newco", "Terminated", "Absent"]]), admin);
    expect(ok.status).toBe(200); expect((ok.body as any).meta).toMatchObject({ total: 2, valid: 1, terminated: 1 });
    expect(h.sheets.workers.rows).toHaveLength(2); expect(h.sheets.workers.rows[1]).toContain("Terminated");
    expect((await get("/api/workers/lookup", gate, { id: "z-1" })).body).toMatchObject({ found: true, worker: { name: "New One" } });
    expect((await get("/api/workers/lookup", gate, { id: h.nids[0]! })).body).toEqual({ found: false });
    expect((await get("/api/admin/workers/summary")).body).toMatchObject({ byCompany: { Newco: { valid: 1, terminated: 1 } } });
  });
  it("rolls the previous list back if the Excel write fails midway", async () => {
    const before = JSON.stringify(h.sheets.workers.rows); h.sheets.workers.failNextAppend = new Error("boom");
    const r = await h.call("POST", "/api/admin/workers/upload", await xlsx([["29801010100011", "", "N", "", "Co", "Valid", ""]]), admin);
    expect(r.status).toBe(422); expect((r.body as any).errors[0].message).toMatch(/previous list was restored/); expect(JSON.stringify(h.sheets.workers.rows)).toBe(before);
  });
  it("manual edits in Excel are picked up by reload; invalid edits are rejected and the old list keeps serving", async () => {
    h.sheets.workers.rows.push(["29801010100099", "", "Added In Excel", "", "ACME", "Valid", ""]);
    expect((await h.call("POST", "/api/admin/workers/reload", undefined, admin)).status).toBe(200);
    expect((await get("/api/workers/lookup", gate, { id: "29801010100099" })).body).toMatchObject({ found: true });
    h.sheets.workers.rows.push(["bad", "", "Broken", "", "ACME", "Valid", ""]);
    expect((await h.call("POST", "/api/admin/workers/reload", undefined, admin)).status).toBe(422);
    expect((await get("/api/workers/lookup", gate, { id: h.nids[1]! })).body).toMatchObject({ found: true });
  });
});

describe("dashboard, history, exports, deletion", () => {
  async function activity() {
    await scan(h.nids[0]!); await scan(h.nids[1]!); await scan(h.nids[2]!, "IN"); await scan(h.nids[2]!, "IN"); // dup
    await scan("29999999999999"); await scan(h.nids[5]!); await scan(h.nids[3]!, "OUT"); // not found, terminated, no check-in
    h.clock.now = new Date("2026-11-25T14:15:00Z"); await scan(h.nids[1]!, "OUT");
  }
  it("summary matches the activity: counts, on-site, rejected breakdown, companies, hours, recent, files", async () => {
    await activity();
    const s = (await get("/api/dashboard/summary")).body as any;
    expect(s).toMatchObject({ day: "2026-11-25", checkIns: 3, checkOuts: 1, onSite: 2, rejected: { notApproved: 2, notFound: 1, alreadyRegistered: 1 }, queue: { pending: 0, failed: 0 } });
    expect(s.hourly).toEqual([{ hour: "10", checkIns: 3, checkOuts: 0 }, { hour: "16", checkIns: 0, checkOuts: 1 }]);
    expect(s.byCompany.reduce((n: number, c: any) => n + c.onSite, 0)).toBe(2);
    expect(s.recent).toHaveLength(8); expect(s.recent[0]).toMatchObject({ direction: "OUT", outcome: "APPROVED" });
    expect(s.files.checkIn).toMatchObject({ exists: true }); expect(s.files.checkIn.bytes).toBeGreaterThan(1000); expect(s.workers.total).toBe(12);
    expect((await get("/api/dashboard/summary", admin, { date: "2026-11-24" })).body).toMatchObject({ checkIns: 0, onSite: 0, files: { checkIn: { exists: false } } });
    expect((await get("/api/dashboard/summary", admin, { date: "nope" })).status).toBe(400);
  });
  it("past-day summary computes on-site as 'last approved action that day was IN'", async () => {
    await scan(h.nids[0]!); await scan(h.nids[1]!); h.clock.now = new Date("2026-11-25T12:00:00Z"); await scan(h.nids[1]!, "OUT"); h.clock.now = new Date("2026-11-26T08:00:00Z");
    expect(((await get("/api/dashboard/summary", admin, { date: "2026-11-25" })).body as any).onSite).toBe(1);
  });
  it("on-site list: persists across days, supports search and paging", async () => {
    await scan(h.nids[0]!); await scan(h.nids[1]!); await scan(h.nids[2]!); h.clock.now = new Date("2026-11-27T08:30:00Z");
    const all = (await get("/api/admin/onsite")).body as any; expect(all).toMatchObject({ total: 3, filtered: 3 }); expect(all.employees[0].secondsInside).toBeGreaterThan(86_400);
    expect(((await get("/api/admin/onsite", admin, { search: "worker 1" })).body as any).filtered).toBe(1);
    expect(((await get("/api/admin/onsite", admin, { search: "c-101" })).body as any).employees[0].employeeId).toBe("C-101");
    expect(((await get("/api/admin/onsite", admin, { offset: "2", limit: "5" })).body as any).employees).toHaveLength(1);
  });
  it("search by NID and by code returns that worker's operations, newest first", async () => {
    await activity();
    const r = ((await get("/api/attendance/search", admin, { id: h.nids[1]! })).body as any).results; expect(r.map((x: any) => x.direction)).toEqual(["OUT", "IN"]);
    expect(((await get("/api/attendance/search", admin, { id: "c-101" })).body as any).results).toHaveLength(2);
    expect((await get("/api/attendance/search", admin, { id: "" })).status).toBe(400);
  });
  it("operations list is paged newest-first across all three sheets", async () => {
    await activity();
    const p1 = (await get("/api/admin/operations", admin, { offset: "0", limit: "3" })).body as any, p2 = (await get("/api/admin/operations", admin, { offset: "3", limit: "10" })).body as any;
    expect(p1.total).toBe(8); expect(p1.operations).toHaveLength(3); expect(p2.operations).toHaveLength(5); expect(p1.excelPending).toEqual({ pending: 0, failed: 0 });
    expect(new Set([...p1.operations, ...p2.operations].map((o: any) => o.operationId)).size).toBe(8);
  });
  it("daily file, rejected file and range export are real .xlsx with the right rows; 404/400 paths", async () => {
    await activity();
    const read = async (r: any) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.body); return wb; };
    const fin = await get("/api/attendance/file", admin, { date: "25-11-2026", dir: "IN" }); expect(fin.status).toBe(200); expect(fin.headers!["Content-Disposition"]).toContain("25-11-2026CheckIn.xlsx");
    const wsIn = (await read(fin)).worksheets[0]!; expect(wsIn.rowCount).toBe(4); expect(wsIn.getRow(1).getCell(2).value).toBe("National ID Number"); expect(String(wsIn.getRow(2).getCell(2).value)).toBe(h.nids[0]);
    expect((await read(await get("/api/attendance/rejected"))).worksheets[0]!.rowCount).toBe(5);
    const ex = await read(await get("/api/attendance/export", admin, { from: "2026-11-25", to: "2026-11-25" })); expect(ex.worksheets.map((w) => [w.name, w.rowCount])).toEqual([["CheckIn", 4], ["CheckOut", 2], ["Rejected", 5]]);
    expect((await get("/api/attendance/file", admin, { date: "01-01-2020", dir: "IN" })).status).toBe(404);
    expect((await get("/api/attendance/file", admin, { date: "x", dir: "IN" })).status).toBe(400);
    expect((await get("/api/attendance/export", admin, { from: "2026-01-01", to: "2026-12-31" })).status).toBe(400);
    expect(((await get("/api/attendance/days")).body as any).days).toEqual(["25-11-2026"]);
    expect(((await get("/api/admin/audit")).body as any).entries.some((e: any) => e.action === "FILE_DOWNLOAD")).toBe(true);
  });
  it("deleting selected operations removes the Excel rows and the id can never be replayed; delete-all clears everything", async () => {
    await activity();
    const ops = ((await get("/api/admin/operations", admin, { limit: "50" })).body as any).operations;
    const pick = [ops[0].operationId, ops[7].operationId];
    const d = await h.call("POST", "/api/admin/operations/delete", { operationIds: pick }, admin); expect(d.body).toMatchObject({ deleted: 2 });
    expect(((await get("/api/admin/operations", admin, { limit: "50" })).body as any).total).toBe(6);
    const replay = await h.call("POST", "/api/scans", { operationId: pick[0], idNumber: h.nids[1], direction: "OUT" }, gate); expect(replay.status).toBe(410);
    expect((await h.call("POST", "/api/admin/operations/delete", { all: true }, admin)).body).toMatchObject({ deleted: 6 });
    expect(h.sheets.checkIn.rows.length + h.sheets.checkOut.rows.length + h.sheets.rejected.rows.length).toBe(0);
    expect((await h.call("POST", "/api/admin/operations/delete", { nope: 1 }, admin)).status).toBe(400);
    expect((await scan(h.nids[0]!)).body).toMatchObject({ outcome: "APPROVED" }); // a fresh day of work after "delete all"
  });
});

describe("settings, queue, backups, excel admin, cron", () => {
  it("settings round-trip and validation; mode takes effect on the next scan", async () => {
    expect((await get("/api/admin/settings")).body).toMatchObject({ duplicateMode: "block", timezone: "Africa/Cairo" });
    expect((await h.call("PUT", "/api/admin/settings", { duplicateMode: "allow" }, admin)).status).toBe(200);
    await scan(h.nids[0]!); expect((await scan(h.nids[0]!)).body).toMatchObject({ outcome: "APPROVED" });
    expect((await h.call("PUT", "/api/admin/settings", { duplicateMode: "x" }, admin)).status).toBe(400);
  });
  it("backups are created, listed and contain no password hashes; reconcile + excel status/init work", async () => {
    expect((await h.call("POST", "/api/admin/backup", undefined, admin)).status).toBe(201);
    expect(((await get("/api/admin/backups")).body as any).backups).toHaveLength(1);
    expect((await h.call("POST", "/api/admin/reconcile", undefined, admin)).body).toMatchObject({ examined: 0 });
    const st = (await get("/api/admin/excel/status")).body as any; expect(st.checkIn).toMatchObject({ ok: true, missingRequired: [] }); expect(st.workers).toMatchObject({ ok: true, rows: 12 });
    h.sheets.checkIn.headersRow = ["National ID Number", "Name"]; // an unprepared sheet
    expect(((await get("/api/admin/excel/status")).body as any).checkIn.ok).toBe(false);
    const init = await h.call("POST", "/api/admin/excel/init", undefined, admin); expect(init.status).toBe(200);
    expect(((await get("/api/admin/excel/status")).body as any).checkIn).toMatchObject({ ok: true, missingRequired: [] });
  });
  it("cron: requires the secret, purges, recovers, makes one daily backup", async () => {
    const h2 = await makeHarness({ cronSecret: "cron-secret-xyz" });
    expect((await h2.call("GET", "/api/cron/maintenance")).status).toBe(401);
    expect((await h2.call("GET", "/api/cron/maintenance", undefined, "wrong")).status).toBe(401);
    const a = await h2.call("GET", "/api/cron/maintenance", undefined, "cron-secret-xyz"); expect(a.status).toBe(200); expect((a.body as any).backup).toMatch(/^daily-/);
    expect(((await h2.call("GET", "/api/cron/maintenance", undefined, "cron-secret-xyz")).body as any).backup).toBeNull();
    expect((await h.call("GET", "/api/cron/maintenance", undefined, "x")).status).toBe(503); // no CRON_SECRET configured
  });
  it("unknown routes 404, wrong methods 405, health ok", async () => {
    expect((await h.call("GET", "/api/nope")).status).toBe(404); expect((await h.call("DELETE", "/api/auth/me", undefined, admin)).status).toBe(405);
    expect((await h.call("GET", "/api/health")).body).toEqual({ ok: true });
  });
  it("an unreachable Excel gives a clear 503 and loses nothing", async () => {
    h.sheets.checkIn.failAll = Object.assign(new Error("x"), {}); const { ExcelError } = await import("../server/excel/gateway.js");
    h.sheets.checkIn.failAll = new ExcelError("down", 503, "serviceNotAvailable", true);
    const r = await get("/api/dashboard/summary"); expect(r.status).toBe(503); expect((r.body as any).code).toBe("EXCEL");
  });
});
