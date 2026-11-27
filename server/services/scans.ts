import crypto from "node:crypto";
import type { AttInput, AttRow, ExcelBook } from "../excel/book.js";
import { dayOf } from "../excel/book.js";
import { ExcelError } from "../excel/gateway.js";
import { ExcelSchemaError, type AttKind } from "../excel/schema.js";
import type { Config } from "../env.js";
import { isFormat14, normalizeCode, normalizeNid } from "../nationalId.js";
import type { LedgerRow, SystemStore } from "../systemStore.js";
import { localParts } from "../time.js";
import type { Worker } from "../workers/parse.js";
import type { WorkerStore } from "../workers/store.js";
import { methodLabel, packWarning, REJECTION_LABEL, scanViewFromRow, type Outcome, type ScanMethod } from "./views.js";

export interface Actor { id: number; username: string; displayName: string; role: "ADMIN" | "USER" }
export interface ScanInput { operationId: string; idNumber: string; direction: "IN" | "OUT"; gateId?: string; scanMethod?: ScanMethod; idType?: "auto" | "employee" }
export const fingerprintOf = (sys: SystemStore, direction: string, key: string, idType: string) => sys.hmac("fp", direction, key, idType);
export interface Reply { status: number; body: any }

export interface Payload {
  idNumber: string; key: string; idType: "auto" | "employee"; scanMethod: ScanMethod; gate: string;
  user: { id: number; username: string; displayName: string }; tsIso: string; date: string; time: string;
}
export interface Decision { outcome: Outcome; warning: string | null; previous: string | null; reason: "NO_CHECK_IN" | "TERMINATED" | "NOT_FOUND" | "ALREADY" | null }
export const scanKey = (raw: string, idType: "auto" | "employee") => { const nid = normalizeNid(raw); return idType !== "employee" && isFormat14(nid) ? nid : normalizeCode(raw); };
export type WorkerLike = Pick<Worker, "nationalId" | "workerId" | "name" | "jobTitle" | "company" | "terminationReason">;

/** The Excel row for a finished scan. Shared by live scans and the legacy migration so both produce identical rows. */
export function buildRecord(operationId: string, p: Pick<Payload, "idNumber" | "idType" | "scanMethod" | "gate" | "user" | "tsIso" | "date" | "time">, worker: WorkerLike | undefined, direction: "IN" | "OUT", d: Decision): { kind: AttKind; row: AttInput } {
  const common = {
    date: p.date, time: p.time, operationId, timestampIso: p.tsIso, scannedBy: p.user.displayName || p.user.username, scannedUsername: p.user.username,
    operationType: direction === "IN" ? "Check-In" : "Check-Out", scanMethod: methodLabel(p.scanMethod), gate: p.gate,
  };
  if (d.outcome === "APPROVED" && worker)
    return { kind: direction === "IN" ? "checkIn" : "checkOut", row: { ...common, nationalId: worker.nationalId, workerId: worker.workerId, name: worker.name, jobTitle: worker.jobTitle, company: worker.company, status: "Valid", rejectionReason: "", warning: packWarning(d.warning, d.previous) } };
  const label = d.reason === "NO_CHECK_IN" ? REJECTION_LABEL.NO_CHECK_IN : d.reason === "TERMINATED" ? REJECTION_LABEL.TERMINATED : d.reason === "ALREADY" ? REJECTION_LABEL.ALREADY : REJECTION_LABEL.NOT_FOUND;
  const details = d.reason === "NO_CHECK_IN" ? "No completed active check-in" : d.reason === "TERMINATED" ? worker?.terminationReason ?? "" : d.reason === "ALREADY" ? d.previous ?? "" : "";
  return { kind: "rejected", row: {
    ...common, workerId: worker?.workerId || p.idNumber, nationalId: worker?.nationalId ?? (p.idType !== "employee" && isFormat14(normalizeNid(p.idNumber)) ? normalizeNid(p.idNumber) : ""),
    name: worker?.name ?? "", jobTitle: worker?.jobTitle ?? "", company: worker?.company ?? "", rejectionReason: label, details,
  } };
}

type Step = "done" | "busy" | "retry" | "failed"; // busy = another request holds the worker lock; retry = backing off after a transient Excel/auth error

export class ScanService {
  private views = new Map<string, any>(); // small per-instance cache of just-finished views (avoids re-reading Excel for the reply)
  constructor(private d: { sys: SystemStore; book: ExcelBook; workers: WorkerStore; cfg: Config; clock?: () => Date; sleep?: (ms: number) => Promise<void> }) {}

  private now = () => (this.d.clock ?? (() => new Date()))();
  private sleep = (ms: number) => (this.d.sleep ?? ((m: number) => new Promise<void>((r) => setTimeout(r, m))))(ms);

  private keyOf = scanKey;
  private fingerprint(direction: string, key: string, idType: string) { return fingerprintOf(this.d.sys, direction, key, idType); }

  // ------------------------------------------------------------------ public API
  async submit(actor: Actor, input: ScanInput): Promise<Reply> {
    try { await this.d.workers.ensure(); }
    catch { return { status: 503, body: { error: "Worker database is not loaded. Ask an ADMIN to check the workers sheet." } }; }

    const idType = input.idType ?? "auto", key = this.keyOf(input.idNumber, idType);
    if (!key) return { status: 400, body: { error: "Invalid ID" } };
    const fp = this.fingerprint(input.direction, key, idType);

    let prior = await this.d.sys.ledger(input.operationId);
    if (!prior) {
      const t = this.now(), parts = localParts(t, this.d.cfg.timezone);
      const payload: Payload = {
        idNumber: input.idNumber, key, idType, scanMethod: input.scanMethod ?? "UNKNOWN", gate: input.gateId ?? actor.username,
        user: { id: actor.id, username: actor.username, displayName: actor.displayName }, tsIso: t.toISOString(), date: parts.date, time: parts.time,
      };
      await this.d.sys.claimOperation({ operationId: input.operationId, userId: actor.id, direction: input.direction, fingerprint: fp, payload });
      prior = await this.d.sys.ledger(input.operationId); // either ours or a concurrent identical request's
    }
    if (!prior) return { status: 500, body: { error: "Could not register operation" } };
    if (prior.state === "DELETED") return { status: 410, body: { error: "This operation was deleted" } };
    if (prior.userId !== actor.id && actor.role !== "ADMIN") return { status: 403, body: { error: "Forbidden" } };
    if (prior.direction !== input.direction || prior.fingerprint !== fp) return { status: 409, body: { error: "operationId was already used for a different scan" } };

    if (prior.state === "FAILED") await this.d.sys.requeue([prior.operationId]); // the client resent the same id: try again
    return this.drive(input.operationId, this.d.cfg.scanWaitMs, actor);
  }

  /** GET /api/scans/:id — also advances processing, so a client poll can finish an operation a dead function left behind. */
  async get(actor: Actor, operationId: string): Promise<Reply> {
    const l = await this.d.sys.ledger(operationId);
    if (!l || l.state === "DELETED") return { status: 404, body: { error: "Unknown operation" } };
    if (l.userId !== actor.id && actor.role !== "ADMIN") return { status: 403, body: { error: "Forbidden" } };
    if (l.state === "PENDING") return this.drive(operationId, 2_000, actor);
    return this.reply(l, actor);
  }

  /** Cron / admin: complete operations that were left PENDING (crash, timeout, Excel outage). */
  async recover(limit = 25): Promise<{ examined: number; completed: number; stillPending: number }> {
    const stale = await this.d.sys.staleIncomplete(this.d.cfg.recoveryStaleMs, limit);
    let completed = 0;
    for (const l of stale) { if ((await this.step(l.operationId)) === "done") completed++; }
    return { examined: stale.length, completed, stillPending: stale.length - completed };
  }

  async retryFailed(ids?: string[]): Promise<{ requeued: number; completed: number }> {
    const failed = ids ?? (await this.d.sys.ledgerByState("FAILED", 200)).map((l) => l.operationId);
    const requeued = await this.d.sys.requeue(failed.length ? failed : undefined);
    let completed = 0;
    for (const id of failed) { if ((await this.step(id)) === "done") completed++; }
    return { requeued, completed };
  }

  // ------------------------------------------------------------------ processing
  private async drive(operationId: string, budgetMs: number, actor: Actor): Promise<Reply> {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      const r = await this.step(operationId);
      if (r !== "busy" || Date.now() >= deadline) break;
      await this.sleep(150);
    }
    const l = await this.d.sys.ledger(operationId);
    return l ? this.reply(l, actor) : { status: 404, body: { error: "Unknown operation" } };
  }

  /** One processing attempt under the per-worker lock. Never throws. */
  private async step(operationId: string): Promise<Step> {
    const { sys, book, workers, cfg } = this.d;
    let l = await sys.ledger(operationId);
    if (!l || l.state === "DELETED" || l.state === "COMMITTED") return "done";
    const p = l.payload as Payload | null;
    if (l.lastError && Date.now() - Date.parse(l.updatedAt) < Math.min(cfg.retryBackoffMs * 2 ** l.attempts, 15_000)) return "retry"; // back off after a transient failure
    if (!p) { await sys.fail(operationId, "Operation has no payload", true); return "failed"; }

    const owner = crypto.randomUUID();
    let lockKey = "";
    try {
      await workers.ensure();
      const worker = workers.lookup(p.idNumber, p.idType);
      lockKey = sys.hmac("lock", worker ? worker.nationalId : p.key); // same worker => same lock, whether scanned by NID or ID card
      if (!(await sys.acquireLock(lockKey, owner, cfg.lockTtlMs))) return "busy";
    } catch (e) { return this.failure(operationId, l, e); }

    try {
      l = await sys.ledger(operationId);
      if (!l || l.state === "DELETED" || l.state === "COMMITTED") return "done";

      // Crash recovery: a previous attempt may have reached Excel before dying. Check Excel before ever appending again.
      if (l.writeStarted) {
        const found = await book.findOperation(operationId);
        if (found) { this.remember(scanViewFromRow(found)); await sys.commit(operationId, scanViewFromRow(found).outcome); return "done"; }
      }

      const worker = workers.lookup(p.idNumber, p.idType);
      const d = await this.decide(p, worker, l.direction);
      const { kind, row } = this.record(operationId, p, worker, l.direction, d);

      await sys.markWriteStarted(operationId);
      await book.append(kind, row);
      await sys.commit(operationId, d.outcome);
      this.remember(this.viewOf(operationId, p, worker, l.direction, d));
      return "done";
    } catch (e) {
      return this.failure(operationId, l, e);
    } finally {
      if (lockKey) await sys.releaseLock(lockKey, owner).catch(() => {});
    }
  }

  private async failure(operationId: string, l: LedgerRow | null, e: unknown): Promise<Step> {
    const msg = String((e as Error)?.message ?? e);
    const permanent = e instanceof ExcelSchemaError || (e instanceof ExcelError && !e.transient) || (l?.attempts ?? 0) + 1 >= this.d.cfg.maxAttempts;
    await this.d.sys.fail(operationId, msg, permanent);
    console.error("scan step failed", operationId, msg);
    return permanent ? "failed" : "retry";
  }

  // ------------------------------------------------------------------ decision
  private async decide(p: Payload, worker: Worker | undefined, direction: "IN" | "OUT"): Promise<Decision> {
    if (!worker) return { outcome: "NOT_FOUND", warning: null, previous: null, reason: "NOT_FOUND" };
    if (worker.status === "TERMINATED") return { outcome: "NOT_APPROVED", warning: null, previous: null, reason: "TERMINATED" };

    const [lastIn, lastOut] = await Promise.all([this.d.book.latestFor("checkIn", worker.nationalId), this.d.book.latestFor("checkOut", worker.nationalId)]);
    const latest: AttRow | null = lastIn && lastOut ? (lastIn.timestampIso >= lastOut.timestampIso ? lastIn : lastOut) : lastIn ?? lastOut;
    if (direction === "OUT" && latest?.kind !== "checkIn") return { outcome: "NOT_APPROVED", warning: null, previous: "NO_CHECK_IN", reason: "NO_CHECK_IN" };

    const mode = await this.d.sys.getSetting("duplicateMode", "block");
    const wantKind: AttKind = direction === "IN" ? "checkIn" : "checkOut";
    if (latest && latest.date === p.date && latest.kind === wantKind && mode !== "allow") {
      const previous = `${direction} ${latest.time}`;
      return mode === "warn"
        ? { outcome: "APPROVED", warning: "ALREADY_REGISTERED", previous, reason: null }
        : { outcome: "ALREADY_REGISTERED", warning: null, previous, reason: "ALREADY" };
    }
    return { outcome: "APPROVED", warning: null, previous: null, reason: null };
  }

  private record(operationId: string, p: Payload, worker: Worker | undefined, direction: "IN" | "OUT", d: Decision) {
    return buildRecord(operationId, p, worker, direction, d);
  }

  // ------------------------------------------------------------------ replies
  private remember(v: any) { this.views.set(v.operationId, v); if (this.views.size > 500) this.views.delete(this.views.keys().next().value!); }

  private viewOf(operationId: string, p: Payload, worker: Worker | undefined, direction: "IN" | "OUT", d: Decision) {
    return {
      operationId, state: "COMPLETED" as const, outcome: d.outcome, warning: d.warning ?? undefined, scanMethod: p.scanMethod,
      rejectionReason: d.reason === "NO_CHECK_IN" ? ("NO_CHECK_IN" as const) : undefined, scannedBy: p.user.displayName || p.user.username, scannedUsername: p.user.username,
      previous: d.previous ?? undefined, direction, date: p.date, time: p.time,
      worker: worker ? { nationalId: worker.nationalId, workerId: worker.workerId, name: worker.name, jobTitle: worker.jobTitle, company: worker.company, status: worker.status, terminationReason: worker.terminationReason || undefined } : undefined,
    };
  }

  private async reply(l: LedgerRow, actor: Actor): Promise<Reply> {
    if (l.state === "COMMITTED") {
      const cached = this.views.get(l.operationId);
      if (cached) return { status: 200, body: cached };
      const row = await this.d.book.findOperation(l.operationId);
      if (!row) { await this.d.sys.markDeleted([l.operationId]); return { status: 410, body: { error: "This operation was deleted" } }; }
      return { status: 200, body: scanViewFromRow(row) };
    }
    // PENDING / FAILED: not in Excel yet. Show what we know (the worker) without claiming a result.
    const p = l.payload as Payload | null, worker = p ? this.d.workers.lookup(p.idNumber, p.idType) : undefined;
    const view = {
      operationId: l.operationId, state: l.state === "FAILED" ? "FAILED" : "PENDING", direction: l.direction, date: p?.date ?? "", time: p?.time ?? "",
      scanMethod: p?.scanMethod, outcome: !worker ? "NOT_FOUND" : worker.status === "TERMINATED" ? "NOT_APPROVED" : "APPROVED",
      worker: worker ? { nationalId: worker.nationalId, workerId: worker.workerId, name: worker.name, jobTitle: worker.jobTitle, company: worker.company, status: worker.status, terminationReason: worker.terminationReason || undefined } : undefined,
    };
    void actor;
    return l.state === "FAILED"
      ? { status: 500, body: { ...view, error: "Saving failed. Retry required (resend the same operationId)." } }
      : { status: 202, body: view };
  }
}

export { dayOf };
