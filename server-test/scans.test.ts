// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { makeHarness, opId, type Harness } from "./app.js";
import { transient } from "./memorySheet.js";

let h: Harness, tok: string;
const scan = (id: string, direction: "IN" | "OUT" = "IN", operationId = opId()) => h.call("POST", "/api/scans", { operationId, idNumber: id, direction }, tok);
beforeEach(async () => { h = await makeHarness(); await h.addUser("gate", "correct-horse-1", "USER"); tok = (await h.login("gate", "correct-horse-1")).token; });

describe("scan decisions", () => {
  it("approves a valid check-in and writes exactly one row to checkIn", async () => {
    const r = await scan(h.nids[0]!);
    expect(r.status).toBe(200); expect(r.body).toMatchObject({ state: "COMPLETED", outcome: "APPROVED", direction: "IN", worker: { name: "Worker 0", status: "VALID" } });
    expect(h.sheets.checkIn.rows).toHaveLength(1); expect(h.sheets.rejected.rows).toHaveLength(0);
    const row = h.sheets.checkIn.rows[0]!; expect(row[h.sheets.checkIn.headersRow.indexOf("Date")]).toBe("25-11-2026");
    expect(row[h.sheets.checkIn.headersRow.indexOf("timeCheckIn")]).toBe("10:30");
  });
  it("finds a worker by ID Card code too, and both routes share one identity", async () => {
    const r = await scan("c-101", "IN"); // worker 1, code C-101, lower-case
    expect(r.body).toMatchObject({ outcome: "APPROVED", worker: { nationalId: h.nids[1] } });
    const again = await scan(h.nids[1]!, "IN"); // same worker by National ID, same day -> duplicate
    expect(again.body).toMatchObject({ outcome: "ALREADY_REGISTERED", previous: "IN 10:30" });
  });
  it("rejects unknown ids (NOT_FOUND) and terminated workers (NOT_APPROVED) into the rejected sheet", async () => {
    expect((await scan("29999999999999")).body).toMatchObject({ outcome: "NOT_FOUND" });
    const t = await scan(h.nids[5]!); expect(t.body).toMatchObject({ outcome: "NOT_APPROVED", worker: { status: "TERMINATED", terminationReason: "Contract ended" } });
    expect(h.sheets.rejected.rows).toHaveLength(2); expect(h.sheets.checkIn.rows).toHaveLength(0);
  });
  it("check-out requires a prior check-in; then works; then a second check-out is a duplicate", async () => {
    const no = await scan(h.nids[2]!, "OUT"); expect(no.body).toMatchObject({ outcome: "NOT_APPROVED", rejectionReason: "NO_CHECK_IN" });
    await scan(h.nids[2]!, "IN"); h.clock.now = new Date("2026-11-25T10:00:00Z");
    expect((await scan(h.nids[2]!, "OUT")).body).toMatchObject({ outcome: "APPROVED", direction: "OUT" });
    expect((await scan(h.nids[2]!, "OUT")).body).toMatchObject({ outcome: "NOT_APPROVED", rejectionReason: "NO_CHECK_IN" }); // already out: needs a new check-in
    expect(h.sheets.checkOut.rows).toHaveLength(1);
  });
  it("duplicateMode warn approves with a warning; allow approves silently", async () => {
    await scan(h.nids[3]!);
    await h.sys.setSetting("duplicateMode", "warn");
    const w = await scan(h.nids[3]!); expect(w.body).toMatchObject({ outcome: "APPROVED", warning: "ALREADY_REGISTERED", previous: "IN 10:30" });
    await h.sys.setSetting("duplicateMode", "allow");
    expect((await scan(h.nids[3]!)).body).toMatchObject({ outcome: "APPROVED", warning: undefined });
    expect(h.sheets.checkIn.rows).toHaveLength(3);
  });
  it("a new day allows a new check-in (duplicate rule is per day)", async () => {
    await scan(h.nids[4]!); h.clock.now = new Date("2026-11-26T08:30:00Z");
    expect((await scan(h.nids[4]!)).body).toMatchObject({ outcome: "APPROVED" });
  });
});

describe("idempotency and validation", () => {
  it("re-sending the same operationId never writes twice and returns the same result", async () => {
    const id = opId(); const a = await scan(h.nids[0]!, "IN", id), b = await scan(h.nids[0]!, "IN", id);
    expect(b.status).toBe(200); expect(b.body).toEqual(a.body); expect(h.sheets.checkIn.rows).toHaveLength(1);
  });
  it("replay from a cold instance (no in-memory cache) is reconstructed from the Excel row", async () => {
    const id = opId(); const a = await scan(h.nids[0]!, "IN", id);
    (h.app.scans as any).views.clear();
    const b = await h.call("GET", `/api/scans/${id}`, undefined, tok);
    expect(b.status).toBe(200); expect(b.body).toMatchObject({ outcome: "APPROVED", direction: "IN", worker: { name: "Worker 0" }, operationId: id });
    void a;
  });
  it("re-using an operationId for a different worker or direction is a 409; other users cannot read it", async () => {
    const id = opId(); await scan(h.nids[0]!, "IN", id);
    expect((await scan(h.nids[1]!, "IN", id)).status).toBe(409); expect((await scan(h.nids[0]!, "OUT", id)).status).toBe(409);
    await h.addUser("gate2", "correct-horse-2"); const t2 = (await h.login("gate2", "correct-horse-2")).token;
    expect((await h.call("GET", `/api/scans/${id}`, undefined, t2)).status).toBe(403);
  });
  it("validates the body", async () => {
    expect((await h.call("POST", "/api/scans", { operationId: "x", idNumber: "1", direction: "IN" }, tok)).status).toBe(400);
    expect((await h.call("POST", "/api/scans", { operationId: opId(), idNumber: "1", direction: "SIDEWAYS" }, tok)).status).toBe(400);
    expect((await h.call("POST", "/api/scans", { operationId: opId(), idNumber: "1", direction: "IN" })).status).toBe(401);
  });
});

describe("concurrency", () => {
  it("10 simultaneous scans of the same worker (different operation ids) yield exactly one approval", async () => {
    h.sheets.checkIn.latencyMs = 15; h.sheets.checkOut.latencyMs = 15;
    const results = await Promise.all(Array.from({ length: 10 }, () => scan(h.nids[6]!)));
    const approved = results.filter((r) => (r.body as any).outcome === "APPROVED"), dup = results.filter((r) => (r.body as any).outcome === "ALREADY_REGISTERED");
    expect(approved).toHaveLength(1); expect(dup).toHaveLength(9);
    expect(h.sheets.checkIn.rows).toHaveLength(1); expect(h.sheets.rejected.rows).toHaveLength(9);
  });
  it("simultaneous retries of ONE operation id write one row", async () => {
    const id = opId(); h.sheets.checkIn.latencyMs = 10;
    const rs = await Promise.all(Array.from({ length: 8 }, () => scan(h.nids[7]!, "IN", id)));
    expect(rs.every((r) => r.status === 200 && (r.body as any).outcome === "APPROVED")).toBe(true);
    expect(h.sheets.checkIn.rows).toHaveLength(1);
  });
  it("scans of different workers proceed in parallel and all land", async () => {
    const rs = await Promise.all(h.nids.filter((_, i) => i !== 5).map((n) => scan(n)));
    expect(rs.every((r) => (r.body as any).outcome === "APPROVED")).toBe(true); expect(h.sheets.checkIn.rows).toHaveLength(11);
  });
});

describe("crash recovery and outages", () => {
  it("function dies after the Excel append but before the ledger commit: recovery commits, never appends twice", async () => {
    const id = opId();
    h.sheets.checkIn.afterAppend = () => { throw new Error("process killed"); }; // row IS in Excel, ledger commit is skipped
    const first = await scan(h.nids[8]!, "IN", id);
    expect([200, 202]).toContain(first.status);
    expect(h.sheets.checkIn.rows).toHaveLength(1);
    expect((await h.sys.ledger(id))!.state).not.toBe("COMMITTED");
    const rec = await h.app.scans.recover(); expect(rec.examined).toBeGreaterThanOrEqual(0);
    const again = await scan(h.nids[8]!, "IN", id);
    expect(again.status).toBe(200); expect(again.body).toMatchObject({ outcome: "APPROVED" });
    expect(h.sheets.checkIn.rows).toHaveLength(1); expect((await h.sys.ledger(id))!.state).toBe("COMMITTED");
  });
  it("transient Excel failure keeps the scan PENDING and the next attempt completes it", async () => {
    const id = opId(); h.sheets.checkIn.failNextAppend = transient();
    const first = await scan(h.nids[9]!, "IN", id); expect(first.status).toBe(202); expect(first.body).toMatchObject({ state: "PENDING" });
    const poll = await h.call("GET", `/api/scans/${id}`, undefined, tok);
    expect(poll.status).toBe(200); expect(poll.body).toMatchObject({ state: "COMPLETED", outcome: "APPROVED" });
    expect(h.sheets.checkIn.rows).toHaveLength(1);
  });
  it("permanent failure => FAILED (HTTP 500 with state), admin retry-failed completes it", async () => {
    const { ExcelError } = await import("../server/excel/gateway.js");
    await h.addUser("boss", "boss-password-1", "ADMIN"); const at = (await h.login("boss", "boss-password-1")).token;
    const id = opId(); h.sheets.checkIn.failNextAppend = new ExcelError("403 accessDenied", 403, "accessDenied", false);
    const r = await scan(h.nids[10]!, "IN", id); expect(r.status).toBe(500); expect(r.body).toMatchObject({ state: "FAILED" });
    expect((await h.call("GET", "/api/dashboard/summary", undefined, at)).body).toMatchObject({ queue: { pending: 0, failed: 1 } });
    const retry = await h.call("POST", "/api/queue/retry-failed", undefined, at); expect(retry.body).toMatchObject({ requeued: 1, completed: 1 });
    expect(h.sheets.checkIn.rows).toHaveLength(1);
    expect((await h.call("GET", "/api/dashboard/summary", undefined, at)).body).toMatchObject({ queue: { pending: 0, failed: 0 } });
  });
  it("client resending a FAILED operation id retries it", async () => {
    const { ExcelError } = await import("../server/excel/gateway.js");
    const id = opId(); h.sheets.checkIn.failNextAppend = new ExcelError("403", 403, "accessDenied", false);
    expect((await scan(h.nids[11]!, "IN", id)).status).toBe(500);
    const r = await scan(h.nids[11]!, "IN", id); expect(r.status).toBe(200); expect(h.sheets.checkIn.rows).toHaveLength(1);
  });
  it("a missing required column is reported clearly, never silently written wrong", async () => {
    h.sheets.checkIn.headersRow = h.sheets.checkIn.headersRow.filter((x) => x !== "Operation ID");
    const r = await scan(h.nids[0]!); expect(r.status).toBe(500);
    expect((await h.sys.ledger((r.body as any).operationId))!.lastError).toMatch(/Operation ID/);
    expect(h.sheets.checkIn.rows).toHaveLength(0);
  });
  it("worker list unavailable and never loaded => 503, not a wrong answer", async () => {
    const h2 = await makeHarness(); h2.sheets.workers.failAll = transient(); await h2.addUser("g", "correct-horse-1"); 
    h2.sheets.workers.failAll = null; const t = (await h2.login("g", "correct-horse-1")).token; h2.sheets.workers.failAll = transient();
    expect((await h2.call("POST", "/api/scans", { operationId: opId(), idNumber: h2.nids[0], direction: "IN" }, t)).status).toBe(503);
  });
});
