// @vitest-environment node
import { describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { migrateLegacy, openLegacy } from "../server/migrate.js";
import { makeHarness, syntheticWorkers } from "./app.js";

async function legacyDb(file: string, hashA: string, hashB: string) {
  const { DatabaseSync } = await import("node:sqlite" as string);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, role TEXT, active INTEGER, token_version INTEGER, created_at TEXT, last_login_at TEXT, display_name TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE audit_log (id INTEGER PRIMARY KEY, ts TEXT, user_id INTEGER, action TEXT, detail TEXT);
    CREATE TABLE operations (id INTEGER PRIMARY KEY, operation_id TEXT, direction TEXT, id_input TEXT, national_id TEXT, worker_id TEXT, name TEXT, job_title TEXT, company TEXT, worker_status TEXT, termination_reason TEXT,
      outcome TEXT, warning TEXT, note TEXT, state TEXT, gate_id TEXT, user_id INTEGER, ts_iso TEXT, date_key TEXT, day TEXT, time_text TEXT, created_at TEXT, id_type TEXT, scanned_by TEXT, scanned_username TEXT, scan_method TEXT, deleted_at TEXT);`);
  db.prepare("INSERT INTO users VALUES (1,'Abdullah',?, 'ADMIN',1,0,'2026-11-18T10:18:51Z',NULL,'')").run(hashA);
  db.prepare("INSERT INTO users VALUES (2,'Gate_1',?, 'USER',1,0,'2026-11-18T11:26:14Z',NULL,'Gate_1')").run(hashB);
  db.prepare("INSERT INTO settings VALUES ('lastHourlyBackup','1'),('duplicateMode','warn')").run();
  db.prepare("INSERT INTO audit_log VALUES (1,'2026-11-18T10:19:49Z',1,'LOGIN',''),(2,'2026-11-18T10:20:02Z',1,'WORKERS_UPLOADED','total=187')").run();
  const w = syntheticWorkers(3);
  const ins = db.prepare("INSERT INTO operations (id,operation_id,direction,id_input,national_id,worker_id,name,job_title,company,worker_status,termination_reason,outcome,warning,note,state,gate_id,user_id,ts_iso,date_key,day,time_text,created_at,id_type,scanned_by,scanned_username,scan_method,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'COMPLETED','Gate_1',2,?,'18-11-2026','2026-11-18',?,?, 'auto','Gate_1','Gate_1','SCANNER',?)");
  const ts = "2026-11-18T10:24:07.411Z";
  ins.run(1, "op-approved-0001", "IN", w[0]![0], w[0]![0], w[0]![1], w[0]![2], "Fitter", "ACME", "VALID", null, "APPROVED", null, null, ts, "12:24", ts, null);
  ins.run(2, "op-dup-00000002", "IN", w[0]![0], w[0]![0], w[0]![1], w[0]![2], "Fitter", "ACME", "VALID", null, "ALREADY_REGISTERED", null, "IN 12:24", ts, "13:28", ts, null);
  ins.run(3, "op-term-00000003", "IN", w[2]![0], w[2]![0], w[2]![1], w[2]![2], "Fitter", "ACME", "TERMINATED", "Left site", "NOT_APPROVED", null, null, ts, "13:30", ts, null);
  ins.run(4, "op-nf-000000004", "IN", "29999999999999", "29999999999999", null, null, null, null, null, null, "NOT_FOUND", null, null, ts, "13:31", ts, null);
  ins.run(5, "op-noin-00000005", "OUT", w[1]![0], w[1]![0], w[1]![1], w[1]![2], "Welder", "ZTPC", "VALID", null, "NOT_APPROVED", null, "NO_CHECK_IN", ts, "13:32", ts, null);
  ins.run(6, "op-deleted-0006", "IN", w[1]![0], w[1]![0], w[1]![1], w[1]![2], "Welder", "ZTPC", "VALID", null, "APPROVED", null, null, ts, "09:00", ts, "2026-11-18T10:32:09Z");
  db.close();
}

describe("legacy migration", () => {
  it("moves users (bcrypt hashes intact), settings, audit and active operations; tombstones deleted ones; is idempotent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-")), file = path.join(dir, "app.db");
    const hashA = bcrypt.hashSync("OldAdminPassword!", 12), hashB = bcrypt.hashSync("OldGatePassword!", 10); // $2b$ hashes like bcryptjs produced
    expect(hashA.startsWith("$2b$12$") || hashA.startsWith("$2a$12$")).toBe(true);
    await legacyDb(file, hashA, hashB);
    const h = await makeHarness();
    const legacy = await openLegacy(file);
    const rep = await migrateLegacy(legacy, { sys: h.sys, auth: h.auth, book: h.app.book }, { authEmailDomain: h.app.cfg.authEmailDomain });
    expect(rep.users.migrated).toEqual(["Abdullah", "Gate_1"]); expect(rep.settings).toEqual(["duplicateMode"]); expect(rep.audit.imported).toBe(2);
    expect(rep.operations).toMatchObject({ appended: 5, tombstoned: 1, alreadyPresent: 0, perSheet: { checkIn: 1, rejected: 4, checkOut: 0 } });

    // the SAME old passwords still work, ids are preserved, roles are preserved
    const a = await h.login("Abdullah", "OldAdminPassword!"); expect(a.user).toMatchObject({ id: 1, role: "ADMIN" });
    expect((await h.login("Gate_1", "OldGatePassword!")).user).toMatchObject({ id: 2, role: "USER" });
    expect((await h.call("POST", "/api/auth/login", { username: "Gate_1", password: "wrong-password" })).status).toBe(401);
    expect(await h.sys.getSetting("duplicateMode", "block")).toBe("warn");

    // operations are in Excel in the right sheets with the right fields
    const ci = h.sheets.checkIn, hd = ci.headersRow;
    expect(ci.rows).toHaveLength(1); expect(ci.rows[0]![hd.indexOf("Operation ID")]).toBe("op-approved-0001"); expect(ci.rows[0]![hd.indexOf("timeCheckIn")]).toBe("12:24"); expect(ci.rows[0]![hd.indexOf("Date")]).toBe("18-11-2026");
    const reasons = h.sheets.rejected.rows.map((r) => r[h.sheets.rejected.headersRow.indexOf("Rejection Reason")]); expect(reasons).toEqual(["Already Registered", "Terminated", "Not Found", "No Check-In"]);
    // and the deleted operation is NOT resurrected, but its id can never be reused
    expect(await h.app.book.findOperation("op-deleted-0006")).toBeNull();
    const t = a.token; expect((await h.call("GET", "/api/admin/operations", undefined, t, { query: { limit: "50" } })).body).toMatchObject({ total: 5 });
    expect((await h.call("POST", "/api/scans", { operationId: "op-deleted-0006", idNumber: h.nids[1], direction: "IN" }, t)).status).toBe(410);
    // migrated history renders in the dashboard for that day
    expect((await h.call("GET", "/api/dashboard/summary", undefined, t, { query: { date: "2026-11-18" } })).body).toMatchObject({ checkIns: 1, rejected: { notApproved: 2, notFound: 1, alreadyRegistered: 1 } });
    // new user ids continue after the migrated ones
    const created = await h.call("POST", "/api/admin/users", { username: "Gate_9", password: "a-long-password" }, t); expect((created.body as any).user.id).toBe(3);

    // re-running changes nothing
    const again = await migrateLegacy(legacy, { sys: h.sys, auth: h.auth, book: h.app.book }, { authEmailDomain: h.app.cfg.authEmailDomain });
    expect(again.users.migrated).toEqual([]); expect(again.users.skipped).toEqual(["Abdullah", "Gate_1"]); expect(again.operations.appended).toBe(0); expect(again.audit.imported).toBe(0);
    expect(h.sheets.checkIn.rows).toHaveLength(1); expect(h.sheets.rejected.rows).toHaveLength(4);
  });
  it("--dry-run writes nothing; --include-deleted brings deleted operations back; invalid hashes are reported not imported", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-")), file = path.join(dir, "app.db");
    await legacyDb(file, "not-a-bcrypt-hash", bcrypt.hashSync("OldGatePassword!", 10));
    const h = await makeHarness(); const legacy = await openLegacy(file);
    const dry = await migrateLegacy(legacy, { sys: h.sys, auth: h.auth, book: h.app.book }, { authEmailDomain: "attendance.local", dryRun: true });
    expect(dry.dryRun).toBe(true); expect(dry.users.invalidHash).toEqual(["Abdullah"]); expect(h.sheets.checkIn.rows.length + h.sheets.rejected.rows.length).toBe(0); expect(await h.sys.listProfiles()).toEqual([]);
    const full = await migrateLegacy(legacy, { sys: h.sys, auth: h.auth, book: h.app.book }, { authEmailDomain: "attendance.local", includeDeleted: true });
    expect(full.operations).toMatchObject({ appended: 6, tombstoned: 0 }); expect(h.sheets.checkIn.rows).toHaveLength(2);
  });
  it("imports the workers list from the old Workers.xlsx", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-")), file = path.join(dir, "app.db"), xl = path.join(dir, "Workers.xlsx");
    await legacyDb(file, bcrypt.hashSync("a-password-1", 4), bcrypt.hashSync("b-password-2", 4));
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet("Sheet1"); ws.addRow(["National ID Number ", "ID Card", "Name", "jobTitle", "nameCompany", "Status", "reason of Terminated"]);
    for (const r of syntheticWorkers(5)) ws.addRow(r); await wb.xlsx.writeFile(xl);
    const h = await makeHarness({}, 0); expect(h.sheets.workers.rows).toHaveLength(0);
    const rep = await migrateLegacy(await openLegacy(file), { sys: h.sys, auth: h.auth, book: h.app.book }, { authEmailDomain: "attendance.local", workersXlsx: xl });
    expect(rep.workers).toEqual({ replaced: 5 }); expect(h.sheets.workers.rows).toHaveLength(5); expect(h.sheets.workers.rows[0]).toContain("Worker 0");
  });
});
