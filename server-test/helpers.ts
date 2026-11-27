import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import type { Db, Queryable } from "../server/db.js";
import type { AuthProvider, AuthTokens } from "../server/authProvider.js";

/** Real Postgres engine (WASM) running the real migration, with a stub of Supabase's auth.users table. */
export async function testDb(): Promise<Db> {
  const pg = new PGlite();
  await pg.exec(`create schema if not exists auth; create table auth.users (id uuid primary key default gen_random_uuid(), email text unique);`);
  const dir = path.resolve(import.meta.dirname, "../supabase/migrations");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) await pg.exec(fs.readFileSync(path.join(dir, f), "utf8"));
  const wrap = (q: { query: (t: string, p?: any[]) => Promise<{ rows: any[] }> }): Queryable => ({ query: async (t, p = []) => (await q.query(t, p as any[])).rows as any[] });
  return { ...wrap(pg as any), tx: (fn) => pg.transaction((t) => fn(wrap(t as any))) } as Db;
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (sub: string, sid: string) => `${b64({ alg: "none" })}.${b64({ sub, session_id: sid, iat: Math.floor(Date.now() / 1000) })}.sig`;

/** Stand-in for Supabase Auth (GoTrue). Uses bcryptjs so real `$2b$12$` hashes from the legacy database are verified for real. */
export class FakeAuth implements AuthProvider {
  users = new Map<string, { id: string; hash: string }>();   // by email
  sessions = new Map<string, { authId: string; refresh: string }>(); // by session id
  down = false;
  onCreate: ((id: string, email: string) => Promise<void>) | null = null; onDelete: ((id: string) => Promise<void>) | null = null;
  private rounds: number;
  constructor(rounds = 4) { this.rounds = rounds; }
  private check() { if (this.down) throw new Error("auth provider unreachable"); }
  async createUser(email: string, password: string) {
    this.check();
    if (this.users.has(email)) throw new Error("User already registered");
    const id = crypto.randomUUID(); this.users.set(email, { id, hash: bcrypt.hashSync(password, this.rounds) }); await this.onCreate?.(id, email); return id;
  }
  async createUserWithHash(email: string, hash: string) {
    this.check();
    if (this.users.has(email)) throw new Error("User already registered");
    const id = crypto.randomUUID(); this.users.set(email, { id, hash }); await this.onCreate?.(id, email); return id;
  }
  private issue(authId: string): AuthTokens {
    const sessionId = crypto.randomUUID(), refresh = crypto.randomUUID();
    this.sessions.set(sessionId, { authId, refresh });
    return { accessToken: jwt(authId, sessionId), refreshToken: refresh, authId, sessionId };
  }
  async signIn(email: string, password: string) {
    this.check();
    const u = this.users.get(email);
    return u && bcrypt.compareSync(password, u.hash) ? this.issue(u.id) : null;
  }
  async refresh(refreshToken: string) {
    this.check();
    for (const [sid, s] of this.sessions) if (s.refresh === refreshToken) {
      const next = crypto.randomUUID(); s.refresh = next;
      return { accessToken: jwt(s.authId, sid), refreshToken: next, authId: s.authId, sessionId: sid };
    }
    return null;
  }
  async getUser(accessToken: string) {
    this.check();
    const c = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString() || "{}");
    const s = this.sessions.get(c.session_id);
    return s ? { authId: s.authId, sessionId: c.session_id as string } : null;
  }
  async setPassword(authId: string, password: string) {
    for (const u of this.users.values()) if (u.id === authId) { u.hash = bcrypt.hashSync(password, this.rounds); return; }
    throw new Error("not found");
  }
  async deleteUser(authId: string) { await this.onDelete?.(authId); for (const [e, u] of this.users) if (u.id === authId) this.users.delete(e); for (const [s, v] of this.sessions) if (v.authId === authId) this.sessions.delete(s); }
  async signOut(accessToken: string) { const c = JSON.parse(Buffer.from(accessToken.split(".")[1] ?? "", "base64url").toString() || "{}"); this.sessions.delete(c.session_id); }
}
