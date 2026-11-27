import ExcelJS from "exceljs";
import type { AttRow, ExcelBook } from "../excel/book.js";
import { dayOf } from "../excel/book.js";
import { isFormat14, normalizeCode, normalizeNid } from "../nationalId.js";
import type { Config } from "../env.js";
import type { SystemStore } from "../systemStore.js";
import { localParts } from "../time.js";
import type { WorkerStore } from "../workers/store.js";
import { methodFromLabel, opView, outcomeOf } from "./views.js";

const SHEET_COLS = ["Date", "National ID Number", "ID Card", "Name", "jobTitle", "nameCompany", "Status"];
const ts = (r: AttRow) => r.timestampIso;
const byTsAsc = (a: AttRow, b: AttRow) => (ts(a) < ts(b) ? -1 : ts(a) > ts(b) ? 1 : a.index - b.index);

/** Workers currently inside: the earliest IN after the worker's latest OUT. Repeated allowed INs keep the original entry time. */
export function presence(ins: AttRow[], outs: AttRow[]): AttRow[] {
  const lastOut = new Map<string, string>();
  for (const o of outs) { const cur = lastOut.get(o.nationalId); if (!cur || ts(o) > cur) lastOut.set(o.nationalId, ts(o)); }
  const first = new Map<string, AttRow>();
  for (const i of [...ins].sort(byTsAsc)) {
    const lo = lastOut.get(i.nationalId);
    if (lo !== undefined && ts(i) <= lo) continue;
    if (!first.has(i.nationalId)) first.set(i.nationalId, i);
  }
  return [...first.values()].sort(byTsAsc);
}

export class Reports {
  private fileBytes = new Map<string, number>();
  constructor(private d: { sys: SystemStore; book: ExcelBook; workers: WorkerStore; cfg: Config; clock?: () => Date }) {}
  private now = () => (this.d.clock ?? (() => new Date()))();
  today(): string { return dayOf(localParts(this.now(), this.d.cfg.timezone).date); }

  private async load() {
    const [ins, outs, rej] = await Promise.all([this.d.book.readAll("checkIn"), this.d.book.readAll("checkOut"), this.d.book.readAll("rejected")]);
    return { ins, outs, rej };
  }

  // ------------------------------------------------------------------ dashboard
  async summary(day: string) {
    const { ins, outs, rej } = await this.load();
    const inDay = ins.filter((r) => dayOf(r.date) === day), outDay = outs.filter((r) => dayOf(r.date) === day), rejDay = rej.filter((r) => dayOf(r.date) === day);
    const isToday = day === this.today();

    // who is inside: now (today) or at the end of that day (past days)
    let inside: AttRow[];
    if (isToday) inside = presence(ins, outs);
    else {
      const last = new Map<string, AttRow>();
      for (const r of [...inDay, ...outDay].sort(byTsAsc)) last.set(r.nationalId, r);
      inside = [...last.values()].filter((r) => r.kind === "checkIn");
    }
    const comp = new Map<string, { company: string; checkIns: number; checkOuts: number; onSite: number }>();
    const c = (name: string) => { let x = comp.get(name); if (!x) comp.set(name, (x = { company: name, checkIns: 0, checkOuts: 0, onSite: 0 })); return x; };
    inDay.forEach((r) => c(r.company).checkIns++); outDay.forEach((r) => c(r.company).checkOuts++); inside.forEach((r) => c(r.company).onSite++);

    const hours = new Map<string, { hour: string; checkIns: number; checkOuts: number }>();
    const h = (t: string) => { const k = t.slice(0, 2); let x = hours.get(k); if (!x) hours.set(k, (x = { hour: k, checkIns: 0, checkOuts: 0 })); return x; };
    inDay.forEach((r) => h(r.time).checkIns++); outDay.forEach((r) => h(r.time).checkOuts++);

    const counts = await this.d.sys.ledgerCounts();
    const recent = [...inDay, ...outDay, ...rejDay].sort((a, b) => (ts(a) < ts(b) ? 1 : ts(a) > ts(b) ? -1 : b.index - a.index)).slice(0, 50).map(opView);
    const rejCount = (o: string) => rejDay.filter((r) => outcomeOf(r) === o).length;

    return {
      day, workers: this.d.workers.meta, workersByCompany: this.d.workers.companySummary(),
      checkIns: inDay.length, checkOuts: outDay.length, onSite: inside.length,
      rejected: { notApproved: rejCount("NOT_APPROVED"), notFound: rejCount("NOT_FOUND"), alreadyRegistered: rejCount("ALREADY_REGISTERED") },
      queue: { pending: counts.pending, failed: counts.failed },
      byCompany: [...comp.values()].sort((a, b) => a.company.localeCompare(b.company)),
      hourly: [...hours.values()].sort((a, b) => a.hour.localeCompare(b.hour)),
      files: { checkIn: await this.fileInfo(day, "IN", inDay), checkOut: await this.fileInfo(day, "OUT", outDay) },
      recent,
    };
  }

  private async fileInfo(day: string, dir: "IN" | "OUT", rows: AttRow[]) {
    if (!rows.length) return { exists: false };
    const modified = rows.reduce((m, r) => (ts(r) > m ? ts(r) : m), "");
    const key = `${day}|${dir}|${rows.length}|${modified}`;
    let bytes = this.fileBytes.get(key);
    if (bytes === undefined) { bytes = (await this.buildDaily(rows, dir)).length; this.fileBytes.set(key, bytes); if (this.fileBytes.size > 200) this.fileBytes.delete(this.fileBytes.keys().next().value!); }
    return { exists: true, bytes, modified };
  }

  // ------------------------------------------------------------------ on-site
  async onsite(search: string, offset: number, limit: number) {
    const { ins, outs } = await this.load(), now = this.now();
    const all = presence(ins, outs), term = search.trim().slice(0, 100).toLowerCase();
    const match = (r: AttRow) => !term || r.name.toLowerCase().includes(term) || r.workerId.toLowerCase().includes(term) || r.nationalId.includes(term) || r.company.toLowerCase().includes(term);
    const filtered = all.filter(match);
    return {
      total: all.length, filtered: filtered.length, offset, limit, serverNow: now.toISOString(),
      employees: filtered.slice(offset, offset + limit).map((r) => ({
        nationalId: r.nationalId, employeeId: r.workerId || r.nationalId, name: r.name, company: r.company,
        checkInAt: r.timestampIso, checkInTime: r.time, checkInDate: r.date,
        secondsInside: Math.max(0, Math.floor((now.getTime() - Date.parse(r.timestampIso)) / 1000)), scannedBy: r.scannedBy, scannedUsername: r.scannedUsername,
      })),
    };
  }

  // ------------------------------------------------------------------ history
  async search(raw: string) {
    const nid = normalizeNid(raw), key = isFormat14(nid) ? nid : normalizeCode(raw);
    if (!key) return null;
    const w = this.d.workers.lookup(raw), target = w?.nationalId ?? key;
    const { ins, outs, rej } = await this.load();
    const hit = (r: AttRow) => r.nationalId === target || normalizeCode(r.workerId) === key || normalizeCode(r.workerId) === normalizeCode(w?.workerId ?? "\0");
    return [...ins, ...outs, ...rej].filter(hit).sort((a, b) => (ts(a) < ts(b) ? 1 : ts(a) > ts(b) ? -1 : b.index - a.index)).slice(0, 200).map(opView);
  }

  async operations(offset: number, limit: number) {
    const want = offset + limit, b = this.d.book;
    const [a1, a2, a3, t1, t2, t3] = await Promise.all([b.tail("checkIn", want), b.tail("checkOut", want), b.tail("rejected", want), b.totalRows("checkIn"), b.totalRows("checkOut"), b.totalRows("rejected")]);
    const merged = [...a1, ...a2, ...a3].sort((x, y) => (ts(x) < ts(y) ? 1 : ts(x) > ts(y) ? -1 : y.index - x.index));
    return { operations: merged.slice(offset, offset + limit).map(opView), total: t1 + t2 + t3 };
  }

  async days(): Promise<string[]> {
    const { ins, outs } = await this.load();
    return [...new Set([...ins, ...outs].map((r) => r.date).filter(Boolean))].sort((a, b) => dayOf(b).localeCompare(dayOf(a)));
  }

  // ------------------------------------------------------------------ files
  private async workbook(sheets: { name: string; headers: string[]; rows: unknown[][] }[]): Promise<Buffer> {
    const wb = new ExcelJS.Workbook();
    for (const s of sheets) {
      const ws = wb.addWorksheet(s.name); ws.addRow(s.headers).font = { bold: true }; ws.views = [{ state: "frozen", ySplit: 1 }];
      for (const r of s.rows) ws.addRow(r).eachCell((cell) => { cell.numFmt = "@"; });
      ws.columns.forEach((col) => { col.width = 22; });
    }
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
  private approvedSheet(name: string, rows: AttRow[], dir: "IN" | "OUT") {
    return { name, headers: [...SHEET_COLS, dir === "IN" ? "timeCheckIn" : "timeCheckOut", "Operation ID", "Timestamp (ISO)", "Scanned By", "Scanned By Username", "Operation Type", "Rejection Reason", "Operation Scan"],
      rows: rows.map((r) => [r.date, r.nationalId, r.workerId, r.name, r.jobTitle, r.company, "Valid", r.time, r.operationId, r.timestampIso, r.scannedBy, r.scannedUsername, dir === "IN" ? "Check-In" : "Check-Out", "", r.scanMethod || "Unknown"]) };
  }
  private rejectedSheet(rows: AttRow[]) {
    return { name: "Rejected", headers: ["Employee ID", "National ID Number", "Name", "Date", "Time", "Operation Type", "Rejection Reason", "Operation ID", "Timestamp (ISO)", "Company", "Details", "Scanned By", "Scanned By Username", "Operation Scan"],
      rows: rows.map((r) => [r.workerId, r.nationalId, r.name, r.date, r.time, r.operationType, r.rejectionReason, r.operationId, r.timestampIso, r.company, r.details, r.scannedBy, r.scannedUsername, r.scanMethod || "Unknown"]) };
  }
  private buildDaily(rows: AttRow[], dir: "IN" | "OUT") { return this.workbook([this.approvedSheet(dir === "IN" ? "CheckIn" : "CheckOut", rows, dir)]); }

  /** `DD-MM-YYYYCheckIn.xlsx` equivalent for one day, or null when nothing was recorded. */
  async dailyFile(dateKey: string, dir: "IN" | "OUT"): Promise<Buffer | null> {
    const rows = (await this.d.book.readAllFresh(dir === "IN" ? "checkIn" : "checkOut")).filter((r) => r.date === dateKey);
    return rows.length ? this.buildDaily(rows, dir) : null;
  }
  async rejectedFile(): Promise<Buffer | null> {
    const rows = await this.d.book.readAllFresh("rejected");
    return rows.length ? this.workbook([this.rejectedSheet(rows)]) : null;
  }
  async exportRange(from: string, to: string): Promise<Buffer> {
    const { ins, outs, rej } = await this.load(), within = (r: AttRow) => { const d = dayOf(r.date); return d >= from && d <= to; };
    return this.workbook([this.approvedSheet("CheckIn", ins.filter(within), "IN"), this.approvedSheet("CheckOut", outs.filter(within), "OUT"), this.rejectedSheet(rej.filter(within))]);
  }
}

export { methodFromLabel };
