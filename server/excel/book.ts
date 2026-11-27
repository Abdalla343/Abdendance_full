import { cellText } from "../workers/parse.js";
import { parseWorkerGrid, workerHeaderMap, WORKER_CANONICAL, type Field, type ParseResult, type Worker } from "../workers/parse.js";
import { ExcelError, type SheetGateway } from "./gateway.js";
import { canonicalHeaders, ExcelSchemaError, FIELDS, resolveColumns, type AttKind, type ColumnMap, type FieldKey, type SheetKind } from "./schema.js";

/** One attendance record as stored in checkIn / checkOut / rejected. */
export interface AttRow {
  kind: AttKind; index: number;
  date: string; nationalId: string; workerId: string; name: string; jobTitle: string; company: string; status: string; time: string;
  operationId: string; timestampIso: string; scannedBy: string; scannedUsername: string; operationType: string; rejectionReason: string;
  scanMethod: string; warning: string; gate: string; details: string;
}
export type AttInput = Partial<Omit<AttRow, "kind" | "index">> & { operationId: string };

export const dayOf = (dateKey: string) => `${dateKey.slice(6, 10)}-${dateKey.slice(3, 5)}-${dateKey.slice(0, 2)}`;
const KINDS: AttKind[] = ["checkIn", "checkOut", "rejected"];
const pad = (n: number) => String(n).padStart(2, "0");
const fromSerial = (n: number) => new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86_400_000));
/** Excel may turn "18-11-2026" / "12:24" / ISO strings into date serials; read them back in the app's own formats. */
function normDate(v: unknown): string {
  const n = typeof v === "number" ? v : /^\d{5}(\.\d+)?$/.test(String(v ?? "").trim()) ? Number(v) : NaN;
  if (Number.isFinite(n) && n > 20_000 && n < 80_000) { const d = fromSerial(n); return `${pad(d.getUTCDate())}-${pad(d.getUTCMonth() + 1)}-${d.getUTCFullYear()}`; }
  return cellText(v);
}
function normTime(v: unknown): string {
  const n = typeof v === "number" ? v : /^0\.\d+$/.test(String(v ?? "").trim()) ? Number(v) : NaN;
  if (Number.isFinite(n) && n >= 0 && n < 1) { const m = Math.round(n * 1440); return `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`; }
  return cellText(v);
}
function normStamp(v: unknown): string {
  const n = typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 20_000 ? fromSerial(n).toISOString() : cellText(v);
}
const blank = (r: unknown[]) => r.every((v) => v === "" || v === null || v === undefined);

interface Cached<T> { at: number; value?: T; pending?: Promise<T> }

/** Typed access to the four Excel tables, with header mapping, short-lived read caches and tail scans. */
export class ExcelBook {
  private maps = new Map<AttKind, Cached<ColumnMap>>();
  private reads = new Map<AttKind, Cached<AttRow[]>>();
  private workersCache: Cached<{ headers: string[]; rows: unknown[][] }> | null = null;
  constructor(private g: Record<SheetKind, SheetGateway>, private o: { tableCacheMs: number; schemaCacheMs?: number; workersCacheMs: number }) {}

  invalidate(kind?: AttKind | "workers") {
    if (!kind || kind === "workers") this.workersCache = null;
    for (const k of kind && kind !== "workers" ? [kind] : KINDS) { this.reads.delete(k); }
  }

  // -------------------------------------------------------------- schema
  /** `fresh` re-reads the header row: used before every write so a column inserted/moved in Excel can never cause a misaligned row. */
  async columns(kind: AttKind, strict = true, fresh = false): Promise<ColumnMap> {
    const c = this.maps.get(kind), ttl = this.o.schemaCacheMs ?? 5_000;
    let map: ColumnMap;
    if (!fresh && c?.value && Date.now() - c.at < ttl) map = c.value;
    else { map = resolveColumns(kind, await this.g[kind].headers()); this.maps.set(kind, { at: Date.now(), value: map }); }
    if (strict && map.missingRequired.length)
      throw new ExcelSchemaError(`${this.g[kind].label}: required column(s) missing: ${map.missingRequired.map((k) => FIELDS[kind].find((f) => f.key === k)!.header).join(", ")}. An ADMIN must run the Excel init (POST /api/admin/excel/init).`, map.missingRequired);
    return map;
  }

  private toRow(kind: AttKind, map: ColumnMap, raw: unknown[], index: number): AttRow | null {
    if (blank(raw)) return null;
    const v = (k: FieldKey) => (map.index[k] === undefined ? "" : cellText(raw[map.index[k]!]));
    const at = (k: FieldKey) => (map.index[k] === undefined ? "" : raw[map.index[k]!]);
    return { kind, index, date: normDate(at("date")), nationalId: v("nationalId"), workerId: v("workerId"), name: v("name"), jobTitle: v("jobTitle"), company: v("company"), status: v("status"), time: normTime(at("time")),
      operationId: v("operationId"), timestampIso: normStamp(at("timestampIso")), scannedBy: v("scannedBy"), scannedUsername: v("scannedUsername"), operationType: v("operationType"),
      rejectionReason: v("rejectionReason"), scanMethod: v("scanMethod"), warning: v("warning"), gate: v("gate"), details: v("details") };
  }
  private values(kind: AttKind, map: ColumnMap, rec: AttInput): unknown[] {
    const out: unknown[] = Array.from({ length: map.width }, () => "");
    for (const def of FIELDS[kind]) { const i = map.index[def.key]; if (i !== undefined) out[i] = (rec as any)[def.key] ?? ""; }
    return out;
  }

  // -------------------------------------------------------------- reads
  private async load(kind: AttKind): Promise<AttRow[]> {
    const map = await this.columns(kind), n = await this.g[kind].rowCount();
    const raw = await this.g[kind].readRows(0, n), rows: AttRow[] = [];
    raw.forEach((r, i) => { const row = this.toRow(kind, map, r, i); if (row) rows.push(row); });
    return rows;
  }
  /** All rows of one table in sheet order. Cached for `tableCacheMs`; concurrent callers share one load. */
  async readAll(kind: AttKind): Promise<AttRow[]> {
    const c = this.reads.get(kind);
    if (c?.value && Date.now() - c.at < this.o.tableCacheMs) return c.value;
    if (c?.pending) return c.pending;
    const entry: Cached<AttRow[]> = { at: Date.now(), pending: undefined };
    entry.pending = this.load(kind).then((v) => { entry.value = v; entry.at = Date.now(); entry.pending = undefined; return v; }, (e) => { this.reads.delete(kind); throw e; });
    this.reads.set(kind, entry);
    return entry.pending;
  }
  async readAllFresh(kind: AttKind): Promise<AttRow[]> { this.reads.delete(kind); return this.readAll(kind); }

  /** Walks the table from the newest row backwards (growing chunks); `visit` returns true to stop. Never cached: used for decisions. */
  async visitBackward(kind: AttKind, visit: (r: AttRow) => boolean): Promise<void> {
    const map = await this.columns(kind); let end = await this.g[kind].rowCount(), size = 100;
    while (end > 0) {
      const start = Math.max(0, end - size), raw = await this.g[kind].readRows(start, end - start);
      for (let i = raw.length - 1; i >= 0; i--) { const row = this.toRow(kind, map, raw[i]!, start + i); if (row && visit(row)) return; }
      end = start; size = Math.min(size * 4, 2000);
    }
  }
  /** Newest `limit` rows of a table, newest first. */
  async tail(kind: AttKind, limit: number): Promise<AttRow[]> {
    const out: AttRow[] = []; await this.visitBackward(kind, (r) => { out.push(r); return out.length >= limit; }); return out;
  }
  async totalRows(kind: AttKind): Promise<number> { return this.g[kind].rowCount(); }
  async latestFor(kind: AttKind, nationalId: string): Promise<AttRow | null> {
    let hit: AttRow | null = null; await this.visitBackward(kind, (r) => (r.nationalId === nationalId ? ((hit = r), true) : false)); return hit;
  }
  async findOperation(operationId: string): Promise<AttRow | null> {
    for (const kind of KINDS) { let hit: AttRow | null = null; await this.visitBackward(kind, (r) => (r.operationId === operationId ? ((hit = r), true) : false)); if (hit) return hit; }
    return null;
  }

  // -------------------------------------------------------------- writes
  async append(kind: AttKind, rec: AttInput): Promise<void> {
    const map = await this.columns(kind, true, true);
    await this.g[kind].appendRows([this.values(kind, map, rec)]);
    this.reads.delete(kind);
  }
  /** Removes rows by Operation ID (or everything). Returns how many rows were removed per table. */
  async removeOperations(ids: string[] | "all"): Promise<Record<AttKind, number>> {
    const res: Record<AttKind, number> = { checkIn: 0, checkOut: 0, rejected: 0 };
    for (const kind of KINDS) {
      if (ids === "all") { res[kind] = await this.g[kind].rowCount(); if (res[kind]) await this.g[kind].clearRows(); }
      else {
        const set = new Set(ids), map = await this.columns(kind), n = await this.g[kind].rowCount(), raw = await this.g[kind].readRows(0, n), idx: number[] = [];
        raw.forEach((r, i) => { const row = this.toRow(kind, map, r, i); if (row && set.has(row.operationId)) idx.push(i); });
        if (idx.length) await this.g[kind].deleteRows(idx);
        res[kind] = idx.length;
      }
      this.reads.delete(kind);
    }
    return res;
  }

  // -------------------------------------------------------------- workers
  async workersGrid(): Promise<{ headers: string[]; rows: unknown[][] }> {
    const c = this.workersCache;
    if (c?.value && Date.now() - c.at < this.o.workersCacheMs) return c.value;
    if (c?.pending) return c.pending;
    const entry: Cached<{ headers: string[]; rows: unknown[][] }> = { at: Date.now() };
    entry.pending = (async () => { const headers = await this.g.workers.headers(); const n = await this.g.workers.rowCount(); return { headers, rows: await this.g.workers.readRows(0, n) }; })()
      .then((v) => { entry.value = v; entry.at = Date.now(); entry.pending = undefined; return v; }, (e) => { this.workersCache = null; throw e; });
    this.workersCache = entry;
    return entry.pending;
  }
  async loadWorkers(): Promise<ParseResult> {
    const { headers, rows } = await this.workersGrid();
    return parseWorkerGrid([headers, ...rows], "workers");
  }
  /** Replaces the workers table. Rolls the previous content back if the new write cannot be verified. */
  async replaceWorkers(workers: Worker[]): Promise<void> {
    const gw = this.g.workers, headers = await gw.headers(), map = workerHeaderMap(headers);
    for (const f of ["nationalId", "name", "company", "status"] as Field[]) if (map[f] === undefined) throw new ExcelSchemaError(`workers table has no "${WORKER_CANONICAL[f]}" column`, [f]);
    const build = (w: Worker) => {
      const row: unknown[] = Array.from({ length: headers.length }, () => "");
      const put = (f: Field, v: string) => { if (map[f] !== undefined) row[map[f]!] = v; };
      put("nationalId", w.nationalId); put("workerId", w.workerId); put("name", w.name); put("jobTitle", w.jobTitle); put("company", w.company);
      put("status", w.status === "VALID" ? "Valid" : "Terminated"); put("reason", w.terminationReason);
      return row;
    };
    const old = await gw.readRows(0, await gw.rowCount());
    try {
      await gw.clearRows();
      await gw.appendRows(workers.map(build));
      if ((await gw.rowCount()) !== workers.length) throw new ExcelError("Verification failed: workers row count mismatch", 0, "VERIFY");
    } catch (e) {
      try { await gw.clearRows(); await gw.appendRows(old); } catch { /* surfaced below */ }
      this.workersCache = null;
      throw new ExcelError(`Workers update failed and the previous list was restored: ${(e as Error).message}`, (e as ExcelError).status ?? 0, (e as ExcelError).code ?? "", (e as ExcelError).transient ?? false);
    }
    this.workersCache = null;
  }

  // -------------------------------------------------------------- admin: init + status
  async init(): Promise<Record<string, unknown>> {
    const report: Record<string, unknown> = {};
    const wk = await this.g.workers.ensureReady(Object.values(WORKER_CANONICAL));
    await this.g.workers.setTextFormat(["National ID Number", "ID Card"]);
    report.workers = { tableCreated: wk.created };
    for (const kind of KINDS) {
      const created = (await this.g[kind].ensureReady(canonicalHeaders(kind))).created;
      let map = resolveColumns(kind, await this.g[kind].headers());
      const add = FIELDS[kind].filter((d) => map.index[d.key] === undefined).map((d) => d.header);
      if (add.length) await this.g[kind].addColumns(add);
      this.maps.delete(kind);
      map = await this.columns(kind, true, true);
      await this.g[kind].setTextFormat(FIELDS[kind].filter((d) => d.text).map((d) => d.header));
      report[kind] = { tableCreated: created, columnsAdded: add, headers: map.headers };
    }
    this.invalidate();
    return report;
  }
  async status(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const safe = async (name: string, fn: () => Promise<unknown>) => { try { out[name] = await fn(); } catch (e: any) { out[name] = { ok: false, error: String(e?.message ?? e) }; } };
    await safe("workers", async () => { const headers = await this.g.workers.headers(); const m = workerHeaderMap(headers); return { ok: true, headers, rows: await this.g.workers.rowCount(), missing: (["nationalId", "name", "company", "status"] as Field[]).filter((f) => m[f] === undefined) }; });
    for (const kind of KINDS) await safe(kind, async () => {
      const m = await this.columns(kind, false, true);
      return { ok: m.missingRequired.length === 0, headers: m.headers, rows: await this.g[kind].rowCount(), missingRequired: m.missingRequired, missingOptional: m.missing.filter((k) => !m.missingRequired.includes(k)) };
    });
    return out;
  }
}
