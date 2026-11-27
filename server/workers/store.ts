import crypto from "node:crypto";
import { isFormat14, normalizeCode, normalizeNid } from "../nationalId.js";
import type { ExcelBook } from "../excel/book.js";
import { parseWorkersBuffer, type Issue, type Worker } from "./parse.js";

export interface LoadMeta { loadedAt: string; source: string; sha256: string; total: number; valid: number; terminated: number; warningCount: number }
export type LoadResult =
  | { ok: true; meta: LoadMeta; warnings: Issue[] }
  | { ok: false; errors: Issue[]; errorCount: number };
const cap = (a: Issue[], n = 100) => a.slice(0, n);

/**
 * In-memory worker index built from the Excel Online `workers` table. The active index is only ever replaced by a
 * fully validated one; if Excel is unreachable the last good index keeps serving (up to the cache window).
 */
export class WorkerStore {
  private byNid = new Map<string, Worker>();
  private byWid = new Map<string, Worker>();
  private lastGrid: unknown = null;
  meta: LoadMeta | null = null;
  lastError: { at: string; errors: Issue[] } | null = null;

  constructor(private book: ExcelBook) {}
  get ready() { return this.meta !== null; }

  /** Refreshes from Excel when the cached grid is stale. Throws only if there is no usable index at all. */
  async ensure(): Promise<void> {
    try {
      const grid = await this.book.workersGrid();
      if (grid === this.lastGrid && this.ready) return;
      const res = await this.book.loadWorkers();
      if (res.errors.length) { this.fail(res.errors); if (!this.ready) throw new Error("Worker database is not loaded"); return; }
      this.install(res.workers, res.warnings, JSON.stringify([grid.headers, grid.rows]), "excel");
      this.lastGrid = grid;
    } catch (e) {
      if (!this.ready) throw e;
      this.lastError = { at: new Date().toISOString(), errors: [{ row: 0, field: "excel", message: String((e as Error).message).slice(0, 300) }] };
    }
  }

  /** Admin reload: bypasses the cache. */
  async reload(): Promise<LoadResult> {
    this.book.invalidate("workers"); this.lastGrid = null;
    try {
      const res = await this.book.loadWorkers();
      if (res.errors.length) return this.fail(res.errors);
      const grid = await this.book.workersGrid();
      this.lastGrid = grid;
      return this.install(res.workers, res.warnings, JSON.stringify([grid.headers, grid.rows]), "reload");
    } catch (e) { return this.fail([{ row: 0, field: "excel", message: String((e as Error).message).slice(0, 300) }]); }
  }

  /** Validates an uploaded .xlsx; only if valid is the Excel `workers` table replaced (with rollback on failure). */
  async replaceFromBuffer(buf: Buffer): Promise<LoadResult> {
    const parsed = await parseWorkersBuffer(buf);
    if (parsed.errors.length) return this.fail(parsed.errors);
    try { await this.book.replaceWorkers(parsed.workers); }
    catch (e) { return this.fail([{ row: 0, field: "file", message: String((e as Error).message).slice(0, 300) }]); }
    return this.install(parsed.workers, parsed.warnings, buf.toString("latin1"), "upload");
  }

  private install(workers: Worker[], warnings: Issue[], fingerprintSource: string, source: string): LoadResult {
    const byNid = new Map<string, Worker>(), byWid = new Map<string, Worker>();
    for (const w of workers) { byNid.set(w.nationalId, w); const k = normalizeCode(w.workerId); if (k) byWid.set(k, w); }
    this.byNid = byNid; this.byWid = byWid; // atomic swap of references
    this.lastError = null;
    this.meta = { loadedAt: new Date().toISOString(), source, sha256: crypto.createHash("sha256").update(fingerprintSource).digest("hex"),
      total: workers.length, valid: workers.filter((w) => w.status === "VALID").length,
      terminated: workers.filter((w) => w.status === "TERMINATED").length, warningCount: warnings.length };
    this.lastGrid = this.lastGrid ?? null;
    return { ok: true, meta: this.meta, warnings: cap(warnings) };
  }
  private fail(errors: Issue[]): LoadResult {
    this.lastError = { at: new Date().toISOString(), errors: cap(errors) };
    return { ok: false, errors: cap(errors), errorCount: errors.length };
  }

  /** Synchronous in-memory lookup by National ID (14 digits) or ID Card code (letters/digits, case-insensitive). */
  lookup(raw: string, idType: "auto" | "employee" = "auto"): Worker | undefined {
    if (idType === "employee") return this.byWid.get(normalizeCode(raw));
    const nid = normalizeNid(raw);
    if (isFormat14(nid)) return this.byNid.get(nid);
    const code = normalizeCode(raw);
    return code ? this.byWid.get(code) : undefined;
  }

  /** Workers whose ID is ONE character away from what was read (OCR misreads are usually one character off). */
  similar(raw: string, limit = 5): Worker[] {
    const nid = normalizeNid(raw), out: Worker[] = [];
    if (isFormat14(nid)) {
      for (const w of this.byNid.values()) { let d = 0; for (let i = 0; i < 14 && d < 2; i++) if (w.nationalId[i] !== nid[i]) d++; if (d === 1) out.push(w); if (out.length >= limit) break; }
      return out;
    }
    const code = normalizeCode(raw); if (code.length < 4) return out;
    for (const [k, w] of this.byWid) { if (k !== code && withinOneEdit(k, code)) out.push(w); if (out.length >= limit) break; }
    return out;
  }

  companySummary(): Record<string, { valid: number; terminated: number }> {
    const out: Record<string, { valid: number; terminated: number }> = {};
    for (const w of this.byNid.values()) { const c = (out[w.company] ??= { valid: 0, terminated: 0 }); w.status === "VALID" ? c.valid++ : c.terminated++; }
    return out;
  }
}

/** True when a and b differ by exactly one substitution, insertion or deletion. */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}
