import fs from "node:fs";
import type { AuthProvider } from "./authProvider.js";
import type { ExcelBook } from "./excel/book.js";
import { parseWorkersBuffer } from "./workers/parse.js";
import { buildRecord, fingerprintOf, scanKey, type Decision } from "./services/scans.js";
import type { SystemStore } from "./systemStore.js";

/** Minimal read-only view of the legacy SQLite file (node:sqlite, Node >= 22.5). */
export interface LegacyDb { all(sql: string): any[] }
export async function openLegacy(path: string): Promise<LegacyDb> {
  const { DatabaseSync } = await import("node:sqlite" as string);
  const db = new DatabaseSync(path, { readOnly: true });
  return { all: (sql: string) => db.prepare(sql).all() };
}

export interface MigrateOptions { includeDeleted?: boolean; dryRun?: boolean; workersXlsx?: string; authEmailDomain: string; timezone?: string }
export interface MigrateReport {
  users: { migrated: string[]; skipped: string[]; invalidHash: string[] };
  audit: { imported: number }; settings: string[];
  operations: { appended: number; alreadyPresent: number; tombstoned: number; skippedDeleted: number; perSheet: Record<string, number> };
  workers: { replaced: number } | null; dryRun: boolean;
}
const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/** Idempotent: safe to run again after a partial failure. Never deletes anything from the legacy database. */
export async function migrateLegacy(legacy: LegacyDb, d: { sys: SystemStore; auth: AuthProvider; book: ExcelBook }, o: MigrateOptions): Promise<MigrateReport> {
  const rep: MigrateReport = { users: { migrated: [], skipped: [], invalidHash: [] }, audit: { imported: 0 }, settings: [], operations: { appended: 0, alreadyPresent: 0, tombstoned: 0, skippedDeleted: 0, perSheet: { checkIn: 0, checkOut: 0, rejected: 0 } }, workers: null, dryRun: !!o.dryRun };

  // ---- users: bcrypt hashes are imported as-is, so nobody has to change their password; legacy integer ids are kept.
  for (const u of legacy.all("SELECT * FROM users ORDER BY id")) {
    if (await d.sys.profileByUsername(u.username)) { rep.users.skipped.push(u.username); continue; }
    if (!BCRYPT.test(String(u.password_hash))) { rep.users.invalidHash.push(u.username); continue; }
    if (!o.dryRun) {
      const authId = await d.auth.createUserWithHash(`${String(u.username).toLowerCase()}@${o.authEmailDomain}`, u.password_hash);
      try {
        await d.sys.createProfile({ id: u.id, authId, username: u.username, displayName: u.display_name ?? "", role: u.role, active: !!u.active });
      } catch (e) { await d.auth.deleteUser(authId).catch(() => {}); throw e; }
    }
    rep.users.migrated.push(u.username);
  }
  if (!o.dryRun) await d.sys.syncProfileSequence();

  // ---- settings (only the ones that still exist in the new system)
  for (const s of legacy.all("SELECT key, value FROM settings WHERE key='duplicateMode'")) { if (!o.dryRun) await d.sys.setSetting(s.key, s.value); rep.settings.push(s.key); }

  // ---- audit history (only on first run: skipped when any audit rows from the legacy period exist)
  const legacyAudit = legacy.all("SELECT ts, user_id, action, detail FROM audit_log ORDER BY id");
  const marker = await d.sys.kvGet("legacy_audit_imported");
  if (!marker) {
    if (!o.dryRun) { for (const a of legacyAudit) await d.sys.importAudit({ ts: a.ts, userId: a.user_id, action: a.action, detail: a.detail }); await d.sys.kvSet("legacy_audit_imported", String(legacyAudit.length)); }
    rep.audit.imported = legacyAudit.length;
  }

  // ---- operations, oldest first so the Excel sheets stay chronological
  const tz = o.timezone ?? "Africa/Cairo"; void tz;
  for (const r of legacy.all("SELECT * FROM operations ORDER BY id")) {
    const key = scanKey(String(r.id_input ?? ""), (r.id_type === "employee" ? "employee" : "auto"));
    const fp = fingerprintOf(d.sys, r.direction, key, r.id_type === "employee" ? "employee" : "auto");
    const deleted = r.deleted_at != null;
    if (deleted && !o.includeDeleted) {
      // Admin-deleted operations are not brought back into Excel; their ids are kept as tombstones so they can never be replayed.
      if (!o.dryRun) await d.sys.importLedger({ operationId: r.operation_id, userId: r.user_id, direction: r.direction, fingerprint: fp, state: "DELETED", outcome: r.outcome, createdAt: r.created_at });
      rep.operations.tombstoned++; continue;
    }
    if (r.state !== "COMPLETED") { rep.operations.skippedDeleted++; continue; }
    if ((await d.sys.ledger(r.operation_id)) || (await d.book.findOperation(r.operation_id))) { rep.operations.alreadyPresent++; continue; }

    const reason: Decision["reason"] = r.outcome === "NOT_FOUND" ? "NOT_FOUND" : r.outcome === "ALREADY_REGISTERED" ? "ALREADY" : r.outcome === "NOT_APPROVED" ? (r.note === "NO_CHECK_IN" ? "NO_CHECK_IN" : "TERMINATED") : null;
    const decision: Decision = { outcome: r.outcome, warning: r.warning ?? null, previous: r.note && r.note !== "NO_CHECK_IN" ? r.note : r.note === "NO_CHECK_IN" ? "NO_CHECK_IN" : null, reason };
    const worker = r.name ? { nationalId: r.national_id ?? "", workerId: r.worker_id ?? "", name: r.name, jobTitle: r.job_title ?? "", company: r.company ?? "", terminationReason: r.termination_reason ?? "" } : undefined;
    const rec = buildRecord(r.operation_id, {
      idNumber: r.id_input ?? "", idType: r.id_type === "employee" ? "employee" : "auto", scanMethod: r.scan_method ?? "UNKNOWN", gate: r.gate_id ?? r.scanned_username ?? "",
      user: { id: r.user_id, username: r.scanned_username ?? "", displayName: r.scanned_by ?? "" }, tsIso: r.ts_iso, date: r.date_key, time: r.time_text,
    } as any, worker, r.direction, decision);
    if (!o.dryRun) {
      await d.book.append(rec.kind, rec.row);
      await d.sys.importLedger({ operationId: r.operation_id, userId: r.user_id, direction: r.direction, fingerprint: fp, state: "COMMITTED", outcome: r.outcome, createdAt: r.created_at });
    }
    rep.operations.appended++; rep.operations.perSheet[rec.kind] = (rep.operations.perSheet[rec.kind] ?? 0) + 1;
  }

  // ---- workers list (optional: the old Workers.xlsx)
  if (o.workersXlsx) {
    const parsed = await parseWorkersBuffer(fs.readFileSync(o.workersXlsx));
    if (parsed.errors.length) throw new Error(`Workers.xlsx is not valid: ${parsed.errors[0]!.message} (row ${parsed.errors[0]!.row})`);
    if (!o.dryRun) await d.book.replaceWorkers(parsed.workers);
    rep.workers = { replaced: parsed.workers.length };
  }
  return rep;
}
