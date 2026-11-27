import crypto from "node:crypto";
import type { Db, Queryable } from "./db.js";

export type Role = "ADMIN" | "USER";
export interface Profile { id: number; authId: string; username: string; displayName: string; role: Role; active: boolean; createdAt: string; lastLoginAt: string | null }
export type LedgerState = "PENDING" | "COMMITTED" | "FAILED" | "DELETED";
export interface LedgerRow {
  operationId: string; userId: number | null; direction: "IN" | "OUT"; fingerprint: string; state: LedgerState; outcome: string | null;
  writeStarted: boolean; attempts: number; lastError: string | null; payload: any | null; createdAt: string; updatedAt: string;
}
/** Thrown for expected business-rule failures so routes can map them to HTTP statuses. */
export class StoreError extends Error { constructor(public status: number, message: string) { super(message); } }

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const PROFILE = `id::int AS id, auth_id::text AS "authId", username, display_name AS "displayName", role, active, created_at AS "createdAt", last_login_at AS "lastLoginAt"`;
const toProfile = (r: any): Profile => ({ ...r, createdAt: iso(r.createdAt)!, lastLoginAt: iso(r.lastLoginAt) });
const LEDGER = `operation_id AS "operationId", user_id::int AS "userId", direction, fingerprint, state, outcome, write_started AS "writeStarted", attempts::int AS attempts,
  last_error AS "lastError", payload, created_at AS "createdAt", updated_at AS "updatedAt"`;
const toLedger = (r: any): LedgerRow => ({ ...r, createdAt: iso(r.createdAt)!, updatedAt: iso(r.updatedAt)! });

export class SystemStore {
  constructor(private db: Db, private lockSecret: string) {}

  /** HMAC so that Supabase never holds raw worker identifiers (lock keys, fingerprints). */
  hmac(...parts: string[]): string {
    if (!this.lockSecret) throw new Error("Missing environment variable LOCK_SECRET");
    return crypto.createHmac("sha256", this.lockSecret).update(parts.join("|")).digest("hex");
  }

  // ---------------------------------------------------------------- profiles
  async profileByUsername(username: string): Promise<Profile | null> {
    const r = await this.db.query(`SELECT ${PROFILE} FROM profiles WHERE lower(username)=lower($1)`, [username]);
    return r[0] ? toProfile(r[0]) : null;
  }
  async profileById(id: number): Promise<Profile | null> {
    const r = await this.db.query(`SELECT ${PROFILE} FROM profiles WHERE id=$1`, [id]);
    return r[0] ? toProfile(r[0]) : null;
  }
  async listProfiles(): Promise<Profile[]> { return (await this.db.query(`SELECT ${PROFILE} FROM profiles ORDER BY id`)).map(toProfile); }

  async createProfile(p: { authId: string; username: string; displayName: string; role: Role; id?: number; active?: boolean }): Promise<Profile> {
    try {
      const r = p.id !== undefined
        ? await this.db.query(`INSERT INTO profiles (id, auth_id, username, display_name, role, active) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${PROFILE}`, [p.id, p.authId, p.username, p.displayName, p.role, p.active ?? true])
        : await this.db.query(`INSERT INTO profiles (auth_id, username, display_name, role, active) VALUES ($1,$2,$3,$4,$5) RETURNING ${PROFILE}`, [p.authId, p.username, p.displayName, p.role, p.active ?? true]);
      return toProfile(r[0]);
    } catch (e: any) {
      if (e?.code === "23505" && /profiles_username_ci/.test(String(e.constraint ?? e.message))) throw new StoreError(409, "Username already exists");
      throw e;
    }
  }
  /** After importing explicit ids, move the identity sequence past them. */
  async syncProfileSequence() {
    await this.db.query(`SELECT setval(pg_get_serial_sequence('profiles','id'), GREATEST((SELECT COALESCE(MAX(id),0) FROM profiles),1))`);
  }

  /** Atomic update with the "last active ADMIN" rule. Revokes the user's sessions when anything security-relevant changes. */
  async updateProfile(actorId: number, id: number, patch: { role?: Role; active?: boolean; displayName?: string; securityChange?: boolean }): Promise<Profile> {
    return this.db.tx(async (q) => {
      const actor = (await q.query(`SELECT role, active FROM profiles WHERE id=$1 FOR UPDATE`, [actorId]))[0];
      if (!actor?.active || actor.role !== "ADMIN") throw new StoreError(403, "Forbidden");
      await q.query(`SELECT id FROM profiles WHERE role='ADMIN' AND active FOR UPDATE`);
      const target = (await q.query(`SELECT role, active FROM profiles WHERE id=$1 FOR UPDATE`, [id]))[0];
      if (!target) throw new StoreError(404, "User not found");
      const losesAdmin = target.role === "ADMIN" && target.active && ((patch.role && patch.role !== "ADMIN") || patch.active === false);
      if (losesAdmin && (await this.activeAdmins(q)) <= 1) throw new StoreError(409, "Cannot remove the last active ADMIN");
      const r = await q.query(`UPDATE profiles SET role=COALESCE($2,role), active=COALESCE($3,active), display_name=COALESCE($4,display_name) WHERE id=$1 RETURNING ${PROFILE}`,
        [id, patch.role ?? null, patch.active ?? null, patch.displayName ?? null]);
      if (patch.securityChange !== false) await q.query(`DELETE FROM app_sessions WHERE profile_id=$1`, [id]);
      return toProfile(r[0]);
    });
  }
  /** Deletes the profile (and its sessions). Returns the auth id so the caller can delete the Supabase Auth account. */
  async deleteProfile(actorId: number, id: number): Promise<string> {
    return this.db.tx(async (q) => {
      const actor = (await q.query(`SELECT role, active FROM profiles WHERE id=$1 FOR UPDATE`, [actorId]))[0];
      if (!actor?.active || actor.role !== "ADMIN") throw new StoreError(403, "Forbidden");
      await q.query(`SELECT id FROM profiles WHERE role='ADMIN' AND active FOR UPDATE`);
      const target = (await q.query(`SELECT auth_id::text AS "authId", role, active FROM profiles WHERE id=$1 FOR UPDATE`, [id]))[0];
      if (!target) throw new StoreError(404, "User not found");
      if (id === actorId) throw new StoreError(409, "You cannot delete your own account");
      if (target.role === "ADMIN" && target.active && (await this.activeAdmins(q)) <= 1) throw new StoreError(409, "Cannot remove the last active ADMIN");
      await q.query(`DELETE FROM profiles WHERE id=$1`, [id]);
      return target.authId as string;
    });
  }
  private async activeAdmins(q: Queryable) { return Number((await q.query(`SELECT COUNT(*)::int AS n FROM profiles WHERE role='ADMIN' AND active`))[0].n); }
  async touchLogin(id: number) { await this.db.query(`UPDATE profiles SET last_login_at=now() WHERE id=$1`, [id]); }

  // ---------------------------------------------------------------- sessions
  async createSession(sessionId: string, profileId: number, ttlHours: number) {
    await this.db.query(`INSERT INTO app_sessions (session_id, profile_id, expires_at) VALUES ($1,$2, now() + ($3::float8 * interval '1 hour'))
      ON CONFLICT (session_id) DO UPDATE SET profile_id=excluded.profile_id, expires_at=excluded.expires_at`, [sessionId, profileId, ttlHours]);
  }
  /** Profile for a live session: session exists, not expired, account active. This is what makes revocation immediate. */
  async profileForSession(sessionId: string): Promise<Profile | null> {
    const r = await this.db.query(`SELECT ${PROFILE} FROM profiles p
      WHERE p.active AND EXISTS (SELECT 1 FROM app_sessions s WHERE s.profile_id=p.id AND s.session_id=$1 AND s.expires_at>now())`, [sessionId]);
    return r[0] ? toProfile(r[0]) : null;
  }
  async revokeSession(sessionId: string) { await this.db.query(`DELETE FROM app_sessions WHERE session_id=$1`, [sessionId]); }
  async revokeAllSessions(profileId: number) { await this.db.query(`DELETE FROM app_sessions WHERE profile_id=$1`, [profileId]); }
  async purgeExpiredSessions() { return (await this.db.query(`DELETE FROM app_sessions WHERE expires_at<=now() RETURNING 1`)).length; }

  // ---------------------------------------------------------------- settings / audit
  async getSetting(key: string, def: string): Promise<string> {
    return (await this.db.query(`SELECT value FROM settings WHERE key=$1`, [key]))[0]?.value ?? def;
  }
  async setSetting(key: string, value: string) {
    await this.db.query(`INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, value]);
  }
  async audit(userId: number | null, action: string, detail?: string) {
    try { await this.db.query(`INSERT INTO audit_log (user_id, action, detail) VALUES ($1,$2,$3)`, [userId, action, detail ?? null]); }
    catch (e) { console.error("audit failed", action, String(e)); } // auditing must never break the request
  }
  async recentAudit(limit = 200) {
    return (await this.db.query(`SELECT id::int AS id, ts, user_id::int AS "userId", action, detail FROM audit_log ORDER BY id DESC LIMIT $1`, [limit])).map((r) => ({ ...r, ts: iso(r.ts) }));
  }

  // ---------------------------------------------------------------- rate limit
  async hit(key: string, windowMs: number, max: number): Promise<{ allowed: boolean; retryAfterSec: number }> {
    const r = (await this.db.query(`INSERT INTO rate_limits (key, window_start, hits) VALUES ($1, now(), 1)
      ON CONFLICT (key) DO UPDATE SET
        hits = CASE WHEN rate_limits.window_start < now() - ($2::int * interval '1 millisecond') THEN 1 ELSE rate_limits.hits + 1 END,
        window_start = CASE WHEN rate_limits.window_start < now() - ($2::int * interval '1 millisecond') THEN now() ELSE rate_limits.window_start END
      RETURNING hits::int AS hits, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (window_start + ($2::int * interval '1 millisecond') - now()))))::int AS retry`, [key, windowMs]))[0];
    return { allowed: r.hits <= max, retryAfterSec: r.retry };
  }
  async clearRateLimit(key: string) { await this.db.query(`DELETE FROM rate_limits WHERE key=$1`, [key]); }

  // ---------------------------------------------------------------- locks
  async acquireLock(key: string, owner: string, ttlMs: number): Promise<boolean> {
    const r = await this.db.query(`INSERT INTO locks (lock_key, owner, expires_at) VALUES ($1,$2, now() + ($3::int * interval '1 millisecond'))
      ON CONFLICT (lock_key) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at WHERE locks.expires_at < now() OR locks.owner = excluded.owner
      RETURNING owner`, [key, owner, ttlMs]);
    return r[0]?.owner === owner;
  }
  async releaseLock(key: string, owner: string) { await this.db.query(`DELETE FROM locks WHERE lock_key=$1 AND owner=$2`, [key, owner]); }
  async purgeExpiredLocks() { return (await this.db.query(`DELETE FROM locks WHERE expires_at<now() RETURNING 1`)).length; }

  // ---------------------------------------------------------------- operation ledger
  /** Returns true if this call created the row, false if the operation id already existed. */
  async claimOperation(o: { operationId: string; userId: number; direction: "IN" | "OUT"; fingerprint: string; payload: unknown }): Promise<boolean> {
    const r = await this.db.query(`INSERT INTO operation_ledger (operation_id, user_id, direction, fingerprint, state, payload) VALUES ($1,$2,$3,$4,'PENDING',$5::jsonb)
      ON CONFLICT (operation_id) DO NOTHING RETURNING operation_id`, [o.operationId, o.userId, o.direction, o.fingerprint, JSON.stringify(o.payload)]);
    return r.length === 1;
  }
  async ledger(operationId: string): Promise<LedgerRow | null> {
    const r = await this.db.query(`SELECT ${LEDGER} FROM operation_ledger WHERE operation_id=$1`, [operationId]);
    return r[0] ? toLedger(r[0]) : null;
  }
  async markWriteStarted(operationId: string) {
    await this.db.query(`UPDATE operation_ledger SET write_started=true, updated_at=now() WHERE operation_id=$1 AND state<>'DELETED'`, [operationId]);
  }
  async commit(operationId: string, outcome: string) {
    await this.db.query(`UPDATE operation_ledger SET state='COMMITTED', outcome=$2, payload=NULL, last_error=NULL, committed_at=now(), updated_at=now() WHERE operation_id=$1 AND state<>'DELETED'`, [operationId, outcome]);
  }
  async fail(operationId: string, error: string, permanent: boolean) {
    await this.db.query(`UPDATE operation_ledger SET state=CASE WHEN $3 THEN 'FAILED' ELSE 'PENDING' END, attempts=attempts+1, last_error=$2, updated_at=now() WHERE operation_id=$1 AND state NOT IN ('DELETED','COMMITTED')`, [operationId, error.slice(0, 500), permanent]);
  }
  /** FAILED -> PENDING (admin retry or client resubmission). write_started is kept: Excel is re-checked before any new append. */
  async requeue(operationIds?: string[]): Promise<number> {
    const r = operationIds
      ? await this.db.query(`UPDATE operation_ledger SET state='PENDING', attempts=0, last_error=NULL, updated_at=now() WHERE state='FAILED' AND operation_id = ANY($1::text[]) RETURNING 1`, [operationIds])
      : await this.db.query(`UPDATE operation_ledger SET state='PENDING', attempts=0, last_error=NULL, updated_at=now() WHERE state='FAILED' RETURNING 1`);
    return r.length;
  }
  async ledgerCounts(): Promise<{ pending: number; failed: number; oldestPendingSeconds: number }> {
    const r = (await this.db.query(`SELECT COUNT(*) FILTER (WHERE state='PENDING')::int AS pending, COUNT(*) FILTER (WHERE state='FAILED')::int AS failed,
      COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE state IN ('PENDING')))),0)::int AS oldest FROM operation_ledger`))[0];
    return { pending: r.pending, failed: r.failed, oldestPendingSeconds: r.oldest };
  }
  async ledgerByState(state: LedgerState, limit = 50): Promise<LedgerRow[]> {
    return (await this.db.query(`SELECT ${LEDGER} FROM operation_ledger WHERE state=$1 ORDER BY created_at LIMIT $2`, [state, limit])).map(toLedger);
  }
  async staleIncomplete(olderThanMs: number, limit = 50): Promise<LedgerRow[]> {
    return (await this.db.query(`SELECT ${LEDGER} FROM operation_ledger WHERE state='PENDING' AND updated_at < now() - ($1::int * interval '1 millisecond') ORDER BY created_at LIMIT $2`, [olderThanMs, limit])).map(toLedger);
  }
  /** Tombstones: a deleted operation id can never be re-used or replayed. */
  async markDeleted(ids: string[] | "all") {
    if (ids === "all") return (await this.db.query(`UPDATE operation_ledger SET state='DELETED', payload=NULL, updated_at=now() WHERE state<>'DELETED' RETURNING 1`)).length;
    return (await this.db.query(`UPDATE operation_ledger SET state='DELETED', payload=NULL, updated_at=now() WHERE state<>'DELETED' AND operation_id = ANY($1::text[]) RETURNING 1`, [ids])).length;
  }
  /** Used by the legacy migration: registers an already-final operation id. */
  async importLedger(o: { operationId: string; userId: number | null; direction: "IN" | "OUT"; fingerprint: string; state: "COMMITTED" | "DELETED"; outcome: string | null; createdAt: string }) {
    await this.db.query(`INSERT INTO operation_ledger (operation_id,user_id,direction,fingerprint,state,outcome,created_at,updated_at,committed_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$7)
      ON CONFLICT (operation_id) DO NOTHING`, [o.operationId, o.userId, o.direction, o.fingerprint, o.state, o.outcome, o.createdAt]);
  }
  async importAudit(r: { ts: string; userId: number | null; action: string; detail: string | null }) {
    await this.db.query(`INSERT INTO audit_log (ts,user_id,action,detail) VALUES ($1,$2,$3,$4)`, [r.ts, r.userId, r.action, r.detail]);
  }

  // ---------------------------------------------------------------- kv / backups
  async kvGet(key: string): Promise<string | null> { return (await this.db.query(`SELECT value FROM system_kv WHERE key=$1`, [key]))[0]?.value ?? null; }
  async kvSet(key: string, value: string) {
    await this.db.query(`INSERT INTO system_kv (key,value,updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=excluded.value, updated_at=now()`, [key, value]);
  }
  async createBackup(kind: "manual" | "daily"): Promise<{ name: string }> {
    const name = `${kind}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
    const data = {
      profiles: await this.listProfiles(),
      settings: await this.db.query(`SELECT key, value FROM settings`),
      audit: await this.recentAudit(5000),
      note: "Password hashes live in Supabase Auth and are intentionally not part of this snapshot.",
    };
    await this.db.query(`INSERT INTO system_backups (name, kind, data) VALUES ($1,$2,$3::jsonb) ON CONFLICT (name) DO UPDATE SET data=excluded.data`, [name, kind, JSON.stringify(data)]);
    await this.db.query(`DELETE FROM system_backups WHERE kind=$1 AND name NOT IN (SELECT name FROM system_backups WHERE kind=$1 ORDER BY name DESC LIMIT 20)`, [kind]);
    return { name };
  }
  async listBackups() {
    return (await this.db.query(`SELECT name, created_at FROM system_backups ORDER BY name DESC LIMIT 100`)).map((r) => ({ name: r.name as string, createdAt: iso(r.created_at)! }));
  }
}
