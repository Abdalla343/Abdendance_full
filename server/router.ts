import crypto from "node:crypto";
import { z } from "zod";
import type { App } from "./app.js";
import { ExcelError } from "./excel/gateway.js";
import { ExcelSchemaError } from "./excel/schema.js";
import { dayOf } from "./excel/book.js";
import type { Actor } from "./services/scans.js";
import { StoreError, type Profile } from "./systemStore.js";

export interface Req { method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: unknown; ip: string }
export interface Res { status: number; headers?: Record<string, string>; body: unknown }
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const json = (status: number, body: unknown, headers?: Record<string, string>): Res => ({ status, body, headers });
const file = (buf: Buffer, name: string): Res => ({ status: 200, body: buf, headers: { "Content-Type": XLSX, "Content-Disposition": `attachment; filename="${name}"` } });

const DAY = /^\d{4}-\d{2}-\d{2}$/, DATE_KEY = /^\d{2}-\d{2}-\d{4}$/;
export function passwordProblem(pw: string): string | null {
  if (pw.length < 10) return "Password must be at least 10 characters";
  if (Buffer.byteLength(pw, "utf8") > 72) return "Password must be at most 72 UTF-8 bytes";
  return null;
}
const emailFor = (app: App, username: string) => `${username.toLowerCase()}@${app.cfg.authEmailDomain}`;
const publicUser = (p: Profile) => ({ id: p.id, username: p.username, displayName: p.displayName, role: p.role });
const managedUser = (p: Profile) => ({ ...publicUser(p), active: p.active ? 1 : 0, created_at: p.createdAt, last_login_at: p.lastLoginAt });
const actorOf = (p: Profile): Actor => ({ id: p.id, username: p.username, displayName: p.displayName, role: p.role });

interface Ctx { app: App; req: Req; params: Record<string, string>; user: Profile | null; token: string; sessionId: string }
type Handler = (c: Ctx) => Promise<Res>;
interface Route { method: string; re: RegExp; keys: string[]; access: "public" | "user" | "admin" | "cron"; run: Handler }
const routes: Route[] = [];
function route(method: string, pattern: string, access: Route["access"], run: Handler) {
  const keys: string[] = [];
  const re = new RegExp("^" + pattern.replace(/:([A-Za-z]+)/g, (_m, k) => { keys.push(k); return "([^/]+)"; }) + "/?$");
  routes.push({ method, re, keys, access, run });
}

// ====================================================================== auth
route("GET", "/api/health", "public", async ({ app }) => {
  await app.sys.getSetting("duplicateMode", "block"); // proves the database is reachable (also keeps a free Supabase project awake)
  return json(200, { ok: true });
});

route("POST", "/api/auth/login", "public", async ({ app, req }) => {
  const p = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) }).safeParse(req.body);
  if (!p.success) return json(400, { error: "username and password required" });
  const { username, password } = p.data, W = 15 * 60_000;
  const [a, b] = [await app.sys.hit(`login:ip:${req.ip}`, W, 20), await app.sys.hit(`login:user:${username.toLowerCase()}`, W, 20)];
  if (!a.allowed || !b.allowed) return json(429, { error: "Too many login attempts, try again later" }, { "Retry-After": String(Math.max(a.retryAfterSec, b.retryAfterSec, 1)) });

  const profile = await app.sys.profileByUsername(username);
  const tokens = await app.auth.signIn(emailFor(app, profile?.username ?? username), password);
  if (!tokens || !profile || !profile.active || tokens.authId !== profile.authId) {
    await app.sys.audit(profile?.id ?? null, "LOGIN_FAILED", username.slice(0, 64));
    return json(401, { error: "Invalid username or password" });
  }
  await app.sys.createSession(tokens.sessionId, profile.id, app.cfg.sessionTtlHours);
  await app.sys.touchLogin(profile.id); await app.sys.audit(profile.id, "LOGIN");
  return json(200, { token: tokens.accessToken, refreshToken: tokens.refreshToken, user: publicUser(profile) });
});

route("POST", "/api/auth/refresh", "public", async ({ app, req }) => {
  const p = z.object({ refreshToken: z.string().min(10).max(2000) }).safeParse(req.body);
  if (!p.success) return json(400, { error: "refreshToken required" });
  const t = await app.auth.refresh(p.data.refreshToken);
  const profile = t ? await app.sys.profileForSession(t.sessionId) : null; // revoked / expired sessions cannot be refreshed
  if (!t || !profile) { if (t) await app.auth.signOut(t.accessToken); return json(401, { error: "Session no longer valid" }); }
  return json(200, { token: t.accessToken, refreshToken: t.refreshToken, user: publicUser(profile) });
});

route("POST", "/api/auth/logout", "user", async ({ app, user, token, sessionId }) => {
  await app.sys.revokeSession(sessionId); await app.auth.signOut(token); await app.sys.audit(user!.id, "LOGOUT");
  return json(200, { ok: true });
});

route("GET", "/api/auth/me", "user", async ({ user }) => json(200, { user: publicUser(user!) }));

route("POST", "/api/auth/change-password", "user", async ({ app, req, user }) => {
  const p = z.object({ currentPassword: z.string().max(128), newPassword: z.string().max(128) }).safeParse(req.body);
  if (!p.success) return json(400, { error: "currentPassword and newPassword required" });
  const bad = passwordProblem(p.data.newPassword); if (bad) return json(400, { error: bad });
  const email = emailFor(app, user!.username);
  const check = await app.auth.signIn(email, p.data.currentPassword);
  if (!check) return json(400, { error: "Current password is incorrect" }); // 400, not 401: a 401 would sign the user out in the UI
  await app.auth.signOut(check.accessToken);
  await app.auth.setPassword(user!.authId, p.data.newPassword);
  await app.sys.revokeAllSessions(user!.id);
  const t = await app.auth.signIn(email, p.data.newPassword);
  if (!t) return json(502, { error: "Password changed, but signing in again failed. Please log in." });
  await app.sys.createSession(t.sessionId, user!.id, app.cfg.sessionTtlHours);
  await app.sys.audit(user!.id, "PASSWORD_CHANGED");
  return json(200, { token: t.accessToken, refreshToken: t.refreshToken });
});

// ====================================================================== users (ADMIN)
route("GET", "/api/admin/users", "admin", async ({ app }) => json(200, { users: (await app.sys.listProfiles()).map(managedUser) }));

route("POST", "/api/admin/users", "admin", async ({ app, req, user }) => {
  const p = z.object({
    username: z.string().regex(/^[A-Za-z0-9._-]{3,32}$/), displayName: z.string().trim().min(1).max(100).optional(),
    password: z.string().max(128), role: z.enum(["ADMIN", "USER"]).default("USER"),
  }).safeParse(req.body);
  if (!p.success) return json(400, { error: "Invalid username, display name or role" });
  const bad = passwordProblem(p.data.password); if (bad) return json(400, { error: bad });
  if (await app.sys.profileByUsername(p.data.username)) return json(409, { error: "Username already exists" });

  let authId: string;
  try { authId = await app.auth.createUser(emailFor(app, p.data.username), p.data.password); }
  catch (e) { return json(/already|registered|exists/i.test(String((e as Error).message)) ? 409 : 502, { error: /already|registered|exists/i.test(String((e as Error).message)) ? "Username already exists" : "Could not create the account" }); }
  try {
    const created = await app.sys.createProfile({ authId, username: p.data.username, displayName: p.data.displayName ?? p.data.username, role: p.data.role });
    await app.sys.audit(user!.id, "USER_CREATED", `${p.data.username}/${p.data.role}`);
    return json(201, { user: managedUser(created) });
  } catch (e) {
    await app.auth.deleteUser(authId).catch(() => {}); // never leave an orphan login behind
    throw e;
  }
});

route("PATCH", "/api/admin/users/:id", "admin", async ({ app, req, user, params }) => {
  const id = Number(params.id); if (!Number.isInteger(id)) return json(400, { error: "Invalid id" });
  const p = z.object({ role: z.enum(["ADMIN", "USER"]).optional(), active: z.boolean().optional(), displayName: z.string().trim().min(1).max(100).optional(), password: z.string().max(128).optional() }).safeParse(req.body);
  if (!p.success) return json(400, { error: "Invalid fields" });
  const target = await app.sys.profileById(id); if (!target) return json(404, { error: "User not found" });
  if (p.data.password !== undefined) { const bad = passwordProblem(p.data.password); if (bad) return json(400, { error: bad }); }
  const updated = await app.sys.updateProfile(user!.id, id, { role: p.data.role, active: p.data.active, displayName: p.data.displayName, securityChange: true });
  if (p.data.password !== undefined) await app.auth.setPassword(target.authId, p.data.password);
  await app.sys.audit(user!.id, "USER_UPDATED", `${target.username}: ${Object.keys(p.data).join(",")}`);
  return json(200, { user: managedUser(updated) });
});

route("DELETE", "/api/admin/users/:id", "admin", async ({ app, user, params }) => {
  const id = Number(params.id); if (!Number.isInteger(id)) return json(400, { error: "Invalid id" });
  const target = await app.sys.profileById(id); if (!target) return json(404, { error: "User not found" });
  const authId = await app.sys.deleteProfile(user!.id, id);
  await app.auth.deleteUser(authId).catch((e) => console.error("auth user delete failed", String(e)));
  await app.sys.audit(user!.id, "USER_DELETED", target.username);
  return json(200, { ok: true });
});

// ====================================================================== workers
const ready = async (app: App): Promise<Res | null> => { try { await app.workers.ensure(); return null; } catch { return json(503, { error: "Worker database is not loaded" }); } };

route("GET", "/api/workers/lookup", "user", async ({ app, req }) => {
  const id = (req.query.id ?? "").slice(0, 40); if (!id) return json(400, { error: "Query parameter 'id' is required" });
  const nr = await ready(app); if (nr) return nr;
  const w = app.workers.lookup(id, req.query.type === "employee" ? "employee" : "auto");
  if (!w) return json(200, { found: false });
  return json(200, { found: true, approved: w.status === "VALID", worker: { nationalId: w.nationalId, workerId: w.workerId, name: w.name, jobTitle: w.jobTitle, company: w.company, status: w.status, terminationReason: w.status === "TERMINATED" ? w.terminationReason : undefined } });
});

route("GET", "/api/workers/similar", "user", async ({ app, req }) => {
  const id = (req.query.id ?? "").slice(0, 40); if (!id) return json(400, { error: "Query parameter 'id' is required" });
  const nr = await ready(app); if (nr) return nr;
  return json(200, { matches: app.workers.similar(id).map((w) => ({ nationalId: w.nationalId, workerId: w.workerId, name: w.name, company: w.company, status: w.status })) });
});

route("GET", "/api/admin/workers/status", "admin", async ({ app }) => { await app.workers.ensure().catch(() => {}); return json(200, { ready: app.workers.ready, meta: app.workers.meta, lastError: app.workers.lastError }); });
route("GET", "/api/admin/workers/summary", "admin", async ({ app }) => { await app.workers.ensure().catch(() => {}); return json(200, { meta: app.workers.meta, byCompany: app.workers.companySummary() }); });

const workerReply = async (app: App, userId: number, action: string, r: Awaited<ReturnType<App["workers"]["reload"]>>): Promise<Res> => {
  if (r.ok) { await app.sys.audit(userId, action, `total=${r.meta.total} valid=${r.meta.valid} terminated=${r.meta.terminated}`); return json(200, r); }
  await app.sys.audit(userId, `${action}_REJECTED`, `${r.errorCount} error(s)`);
  return json(422, { ...r, message: "Validation failed. The previous worker data is still active." });
};
route("POST", "/api/admin/workers/upload", "admin", async ({ app, req, user }) => {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf.subarray(0, 2).toString("latin1") !== "PK") return json(400, { error: "Send the raw .xlsx file as the request body" });
  return workerReply(app, user!.id, "WORKERS_UPLOADED", await app.workers.replaceFromBuffer(buf));
});
route("POST", "/api/admin/workers/reload", "admin", async ({ app, user }) => workerReply(app, user!.id, "WORKERS_RELOADED", await app.workers.reload()));

// ====================================================================== scans
const scanBody = z.object({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), scanMethod: z.enum(["SCANNER", "MANUAL", "UNKNOWN"]).optional(), idType: z.enum(["auto", "employee"]).optional(),
  idNumber: z.string().trim().min(1).max(40), direction: z.enum(["IN", "OUT"]), gateId: z.string().trim().max(32).optional(),
});
route("POST", "/api/scans", "user", async ({ app, req, user }) => {
  const p = scanBody.safeParse(req.body); if (!p.success) return json(400, { error: "Invalid scan" });
  const r = await app.scans.submit(actorOf(user!), p.data);
  return json(r.status, r.body);
});
route("GET", "/api/scans/:id", "user", async ({ app, user, params }) => { const r = await app.scans.get(actorOf(user!), params.id!); return json(r.status, r.body); });

// ====================================================================== dashboard / history (ADMIN)
route("GET", "/api/dashboard/summary", "admin", async ({ app, req }) => {
  const day = req.query.date || app.reports.today();
  if (!DAY.test(day)) return json(400, { error: "date must be YYYY-MM-DD" });
  await app.workers.ensure().catch(() => {});
  return json(200, await app.reports.summary(day));
});
route("GET", "/api/admin/onsite", "admin", async ({ app, req }) => {
  const offset = Math.max(0, Number(req.query.offset) || 0), limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  return json(200, await app.reports.onsite(req.query.search ?? "", offset, limit));
});
route("GET", "/api/attendance/search", "admin", async ({ app, req }) => {
  await app.workers.ensure().catch(() => {});
  const r = await app.reports.search(req.query.id ?? ""); return r ? json(200, { results: r }) : json(400, { error: "id is required" });
});
route("GET", "/api/admin/operations", "admin", async ({ app, req }) => {
  const offset = Math.max(0, Number(req.query.offset) || 0), limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  return json(200, { ...(await app.reports.operations(offset, limit)), excelPending: { pending: 0, failed: 0 } });
});
route("GET", "/api/attendance/days", "admin", async ({ app }) => json(200, { days: await app.reports.days() }));

route("POST", "/api/admin/operations/delete", "admin", async ({ app, req, user }) => {
  const p = z.union([z.object({ all: z.literal(true) }).strict(), z.object({ operationIds: z.array(z.string().min(1).max(64)).min(1).max(500) }).strict()]).safeParse(req.body);
  if (!p.success) return json(400, { error: "Send { all: true } or { operationIds: [...] } (max 500)" });
  const owner = crypto.randomUUID(), key = app.sys.hmac("excel-delete");
  if (!(await app.sys.acquireLock(key, owner, 60_000))) return json(409, { error: "Another deletion is in progress, try again in a moment" });
  try {
    const ids = "all" in p.data ? "all" as const : p.data.operationIds;
    const removed = await app.book.removeOperations(ids);
    await app.sys.markDeleted(ids);
    const deleted = removed.checkIn + removed.checkOut + removed.rejected;
    await app.sys.audit(user!.id, "OPERATIONS_DELETED", ids === "all" ? `all (${deleted})` : String(deleted));
    return json(200, { deleted, excelPending: { pending: 0, failed: 0 } });
  } finally { await app.sys.releaseLock(key, owner).catch(() => {}); }
});

route("GET", "/api/attendance/file", "admin", async ({ app, req, user }) => {
  const date = req.query.date ?? "", dir = req.query.dir ?? "";
  if (!DATE_KEY.test(date) || (dir !== "IN" && dir !== "OUT")) return json(400, { error: "date=DD-MM-YYYY and dir=IN|OUT required" });
  const buf = await app.reports.dailyFile(date, dir); if (!buf) return json(404, { error: "No such file" });
  await app.sys.audit(user!.id, "FILE_DOWNLOAD", `${date} ${dir}`);
  return file(buf, `${date}${dir === "IN" ? "CheckIn" : "CheckOut"}.xlsx`);
});
route("GET", "/api/attendance/rejected", "admin", async ({ app, user }) => {
  const buf = await app.reports.rejectedFile(); if (!buf) return json(404, { error: "No rejected attempts have been saved" });
  await app.sys.audit(user!.id, "FILE_DOWNLOAD", "Rejected.xlsx"); return file(buf, "Rejected.xlsx");
});
route("GET", "/api/attendance/export", "admin", async ({ app, req, user }) => {
  const from = req.query.from ?? "", to = req.query.to ?? "";
  if (!DAY.test(from) || !DAY.test(to) || from > to) return json(400, { error: "from/to must be YYYY-MM-DD, from <= to" });
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > 31) return json(400, { error: "Range is limited to 32 days; export in several parts" });
  await app.sys.audit(user!.id, "EXPORT", `${from}..${to}`);
  return file(await app.reports.exportRange(from, to), `Attendance_${from}_to_${to}.xlsx`);
});

// ====================================================================== queue / recovery (ADMIN)
route("GET", "/api/queue/status", "admin", async ({ app }) => {
  const c = await app.sys.ledgerCounts();
  const failed = (await app.sys.ledgerByState("FAILED", 50)).map((l) => ({ operationId: l.operationId, direction: l.direction, attempts: l.attempts, lastError: l.lastError, since: l.updatedAt }));
  return json(200, { ...c, failedOperations: failed });
});
route("POST", "/api/queue/retry-failed", "admin", async ({ app, user }) => {
  const r = await app.scans.retryFailed(); await app.sys.audit(user!.id, "QUEUE_RETRY_ALL", String(r.requeued)); return json(200, { requeued: r.requeued, completed: r.completed });
});
route("POST", "/api/queue/:id/retry", "admin", async ({ app, user, params }) => {
  const r = await app.scans.retryFailed([params.id!]);
  if (!r.requeued) return json(404, { error: "No FAILED operation with that id" });
  await app.sys.audit(user!.id, "QUEUE_RETRY", params.id!); return json(200, { requeued: r.requeued, completed: r.completed });
});

/** Excel is the source of truth, so "rebuild" means: finish interrupted writes, drop caches and re-verify the sheets. */
const reconcile: Handler = async ({ app, user }) => {
  app.book.invalidate(); const rec = await app.scans.recover(100); const status = await app.book.status();
  await app.sys.audit(user!.id, "RECONCILED", `examined=${rec.examined} completed=${rec.completed}`);
  return json(200, { ...rec, sheets: status, note: "Excel Online is the source of truth; nothing needs rebuilding from a database." });
};
route("POST", "/api/admin/reconcile", "admin", reconcile);
route("POST", "/api/admin/attendance/rebuild", "admin", reconcile);
route("POST", "/api/admin/attendance/rebuild-rejected", "admin", reconcile);

// ====================================================================== settings / audit / backups / excel admin
route("GET", "/api/admin/settings", "admin", async ({ app }) => json(200, { duplicateMode: await app.sys.getSetting("duplicateMode", "block"), timezone: app.cfg.timezone }));
route("PUT", "/api/admin/settings", "admin", async ({ app, req, user }) => {
  const p = z.object({ duplicateMode: z.enum(["block", "warn", "allow"]) }).safeParse(req.body); if (!p.success) return json(400, { error: "duplicateMode must be block, warn or allow" });
  await app.sys.setSetting("duplicateMode", p.data.duplicateMode); await app.sys.audit(user!.id, "SETTINGS_CHANGED", `duplicateMode=${p.data.duplicateMode}`);
  return json(200, { duplicateMode: p.data.duplicateMode });
});
route("GET", "/api/admin/audit", "admin", async ({ app, req }) => json(200, { entries: await app.sys.recentAudit(Math.min(500, Math.max(1, Number(req.query.limit) || 100))) }));
route("GET", "/api/admin/backups", "admin", async ({ app }) => json(200, { backups: await app.sys.listBackups() }));
route("POST", "/api/admin/backup", "admin", async ({ app, user }) => { const b = await app.sys.createBackup("manual"); await app.sys.audit(user!.id, "BACKUP", b.name); return json(201, { name: b.name }); });
route("GET", "/api/admin/excel/status", "admin", async ({ app }) => json(200, await app.book.status()));
route("POST", "/api/admin/excel/init", "admin", async ({ app, user }) => { const r = await app.book.init(); await app.sys.audit(user!.id, "EXCEL_INIT"); return json(200, r); });

// ====================================================================== cron
route("GET", "/api/cron/maintenance", "cron", async ({ app }) => {
  const sessions = await app.sys.purgeExpiredSessions(), locks = await app.sys.purgeExpiredLocks();
  const recovered = await app.scans.recover(50);
  const has = (await app.sys.listBackups()).some((b) => b.name.startsWith(`daily-${app.clock().toISOString().slice(0, 10)}`));
  const backup = has ? null : (await app.sys.createBackup("daily")).name;
  return json(200, { ok: true, sessionsPurged: sessions, locksPurged: locks, recovered, backup });
});

// ====================================================================== dispatcher
async function authenticate(app: App, req: Req): Promise<{ user: Profile; token: string; sessionId: string } | Res> {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Bearer ")) return json(401, { error: "Authentication required" });
  const token = h.slice(7);
  let who: { authId: string; sessionId: string } | null;
  try { who = await app.auth.getUser(token); }
  catch { return json(503, { error: "Authentication service unavailable" }); } // never 401 on an outage: that would log everyone out
  if (!who) return json(401, { error: "Invalid or expired token" });
  const user = await app.sys.profileForSession(who.sessionId);
  if (!user || user.authId !== who.authId) return json(401, { error: "Session no longer valid" });
  return { user, token, sessionId: who.sessionId };
}

export async function handle(app: App, req: Req): Promise<Res> {
  try {
    const path = req.path.replace(/\/+$/, "") || "/";
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(path); if (!m) continue;
      const params: Record<string, string> = {}; r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1]!)));
      const ctx: Ctx = { app, req, params, user: null, token: "", sessionId: "" };
      if (r.access === "cron") {
        if (!app.cfg.cronSecret) return json(503, { error: "CRON_SECRET is not configured" });
        const given = Buffer.from(req.headers.authorization ?? ""), want = Buffer.from(`Bearer ${app.cfg.cronSecret}`);
        if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return json(401, { error: "Authentication required" });
      } else if (r.access !== "public") {
        const a = await authenticate(app, req); if ("status" in a) return a;
        if (r.access === "admin" && a.user.role !== "ADMIN") return json(403, { error: "Forbidden" });
        Object.assign(ctx, a);
      }
      return await r.run(ctx);
    }
    if (routes.some((r) => r.re.test(path))) return json(405, { error: "Method not allowed" });
    return json(404, { error: "Not found" });
  } catch (e) {
    if (e instanceof StoreError) return json(e.status, { error: e.message });
    if (e instanceof ExcelSchemaError) return json(503, { error: e.message, code: "EXCEL_SCHEMA" });
    if (e instanceof ExcelError) { console.error("excel error", e.message); return json(e.transient ? 503 : 502, { error: "Excel Online is not reachable right now. Nothing was lost; try again shortly.", code: "EXCEL" }); }
    console.error("unhandled", req.method, req.path, e);
    return json(500, { error: "Internal error" });
  }
}

export { dayOf };
