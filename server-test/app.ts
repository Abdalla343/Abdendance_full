import { buildApp, type App } from "../server/app.js";
import { loadConfig, type Config } from "../server/env.js";
import { handle, type Res } from "../server/router.js";
import { canonicalHeaders } from "../server/excel/schema.js";
import { WORKER_CANONICAL } from "../server/workers/parse.js";
import { SystemStore } from "../server/systemStore.js";
import { FakeAuth, testDb } from "./helpers.js";
import { MemorySheet } from "./memorySheet.js";
import type { Db } from "../server/db.js";
import crypto from "node:crypto";

/** Synthetic workers (no real personal data). */
export function syntheticWorkers(n = 12) {
  const out: string[][] = [];
  for (let i = 0; i < n; i++) {
    const nid = `29${String(901010 + i).padStart(6, "0")}0${String(1000 + i).slice(-1)}${String(10000 + i)}`.slice(0, 14).padEnd(14, "0");
    out.push([nid, i % 3 === 0 ? "" : `C-${100 + i}`, `Worker ${i}`, i % 2 ? "Welder" : "Fitter", i % 2 ? "ZTPC" : "ACME", i === 5 ? "Terminated" : "Valid", i === 5 ? "Contract ended" : ""]);
  }
  return out;
}

export interface Harness {
  app: App; db: Db; sys: SystemStore; auth: FakeAuth;
  sheets: { workers: MemorySheet; checkIn: MemorySheet; checkOut: MemorySheet; rejected: MemorySheet };
  clock: { now: Date };
  addUser(username: string, password: string, role?: "ADMIN" | "USER", id?: number): Promise<number>;
  call(method: string, path: string, body?: unknown, token?: string, extra?: { query?: Record<string, string>; ip?: string }): Promise<Res>;
  login(username: string, password: string): Promise<{ token: string; refreshToken: string; user: any }>;
  nids: string[];
}

export async function makeHarness(cfg: Partial<Config> = {}, workerCount = 12): Promise<Harness> {
  const db = await testDb(), sys = new SystemStore(db, "test-lock-secret"), auth = new FakeAuth();
  const sheets = {
    workers: new MemorySheet("workers", Object.values(WORKER_CANONICAL)), checkIn: new MemorySheet("checkIn", canonicalHeaders("checkIn")),
    checkOut: new MemorySheet("checkOut", canonicalHeaders("checkOut")), rejected: new MemorySheet("rejected", canonicalHeaders("rejected")),
  };
  auth.onCreate = async (id, email) => { await db.query(`insert into auth.users (id,email) values ($1,$2)`, [id, email]); };
  auth.onDelete = async (id) => { await db.query(`delete from auth.users where id=$1`, [id]); };
  const rows = syntheticWorkers(workerCount); sheets.workers.rows = rows.map((r) => [...r]);
  const clock = { now: new Date("2026-11-25T08:30:00.000Z") }; // 10:30 in Cairo (UTC+2)
  const app = buildApp({
    cfg: loadConfig({}, { lockSecret: "test-lock-secret", retryBackoffMs: 0, tableCacheMs: 0, workersCacheMs: 0, scanWaitMs: 1500, recoveryStaleMs: 0, ...cfg }),
    sys, auth, gateways: sheets, clock: () => new Date(clock.now), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  });
  const h: Harness = {
    app, db, sys, auth, sheets, clock, nids: rows.map((r) => r[0]!),
    async addUser(username, password, role = "USER", id) {
      const authId = await auth.createUser(`${username.toLowerCase()}@${app.cfg.authEmailDomain}`, password);
      const p = await sys.createProfile({ authId, username, displayName: username, role, id });
      if (id !== undefined) await sys.syncProfileSequence();
      return p.id;
    },
    call: (method, path, body, token, extra) => handle(app, { method, path, query: extra?.query ?? {}, headers: token ? { authorization: `Bearer ${token}` } : {}, body, ip: extra?.ip ?? "1.2.3.4" }),
    async login(username, password) { const r = await h.call("POST", "/api/auth/login", { username, password }); if (r.status !== 200) throw new Error(`login ${r.status} ${JSON.stringify(r.body)}`); return r.body as any; },
  };
  return h;
}
export const opId = () => crypto.randomUUID();
