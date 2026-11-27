import { ExcelError, type SheetGateway } from "../server/excel/gateway.js";

/** In-memory stand-in for one Excel table, used ONLY by tests. Behaves like the Graph gateway (append-only adds, index deletes). */
export class MemorySheet implements SheetGateway {
  headersRow: string[]; rows: unknown[][] = []; hasTable = true; appended = 0; reads = 0;
  failNextAppend: Error | null = null; failAll: Error | null = null;
  afterAppend: (() => void | Promise<void>) | null = null; latencyMs = 0;
  constructor(public label: string, headers: string[] = []) { this.headersRow = headers; }
  private async gate() { if (this.failAll) throw this.failAll; if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs)); }
  async ensureReady(seed: string[]) { await this.gate(); if (this.hasTable && this.headersRow.length) return { created: false }; this.headersRow = [...seed]; this.hasTable = true; return { created: true }; }
  async headers() { await this.gate(); return [...this.headersRow]; }
  async rowCount() { await this.gate(); return this.rows.length; }
  async readRows(start: number, count: number) { await this.gate(); this.reads++; return this.rows.slice(start, start + count).map((r) => [...r]); }
  async appendRows(rows: unknown[][]) {
    await this.gate();
    if (this.failNextAppend) { const e = this.failNextAppend; this.failNextAppend = null; throw e; }
    for (const r of rows) { this.rows.push([...r, ...Array(Math.max(0, this.headersRow.length - r.length)).fill("")]); this.appended++; }
    if (this.afterAppend) { const f = this.afterAppend; this.afterAppend = null; await f(); }
  }
  async deleteRows(idx: number[]) { await this.gate(); for (const i of [...new Set(idx)].sort((a, b) => b - a)) this.rows.splice(i, 1); }
  async clearRows() { await this.gate(); this.rows = []; }
  async addColumns(names: string[]) { await this.gate(); for (const n of names) { this.headersRow.push(n); this.rows.forEach((r) => r.push("")); } }
  async setTextFormat() { await this.gate(); }
  async describe() { return { label: this.label, rows: this.rows.length }; }
}
export const transient = () => new ExcelError("Graph 503 serviceNotAvailable", 503, "serviceNotAvailable", true);
