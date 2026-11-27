// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { ExcelBook } from "../server/excel/book.js";
import { ExcelError } from "../server/excel/gateway.js";
import { ClientCredentialsToken, GraphClient, GraphSheet, RefreshTokenToken } from "../server/excel/graph.js";
import { canonicalHeaders, FIELDS } from "../server/excel/schema.js";
import { WORKER_CANONICAL } from "../server/workers/parse.js";
import { FakeGraph } from "./fakeGraph.js";

let g: FakeGraph, client: GraphClient;
const sheet = (id: string, extra: Partial<ConstructorParameters<typeof GraphSheet>[1]> = {}) =>
  new GraphSheet(client, { label: id, defaultTable: `${id}Tbl`, shareUrl: `https://contoso.sharepoint.com/x/${id}`, ...extra });
beforeEach(() => {
  g = new FakeGraph(); g.tokenAccepted = "tok-1";
  client = new GraphClient(new ClientCredentialsToken("tenant", "cid", "secret", g.fetch as any), g.fetch as any, { baseDelayMs: 1, maxDelayMs: 5 });
});

describe("GraphSheet", () => {
  it("resolves the workbook from a share link and reads headers, count and rows", async () => {
    g.addBook("a", ["X", "Y"], [["1", "2"], ["3", "4"], ["5", "6"]]); const s = sheet("a");
    expect(await s.headers()).toEqual(["X", "Y"]); expect(await s.rowCount()).toBe(3); expect(await s.readRows(1, 5)).toEqual([["3", "4"], ["5", "6"]]);
    expect(g.log[0]).toMatch(/^GET \/shares\/u!/);
  });
  it("explicit drive/item ids work without a share link", async () => {
    g.addBook("b", ["X"], [["1"]]); const s = new GraphSheet(client, { label: "b", defaultTable: "t", driveId: "drv", itemId: "b" });
    expect(await s.rowCount()).toBe(1);
  });
  it("pages large reads in chunks", async () => {
    g.addBook("c", ["N"], Array.from({ length: 4500 }, (_, i) => [String(i)])); const s = sheet("c");
    const rows = await s.readRows(0, 4500); expect(rows).toHaveLength(4500); expect(rows[4499]).toEqual(["4499"]);
    expect(g.log.filter((l) => l.includes("/range(address=")).length).toBe(3);
  });
  it("treats Excel's blank placeholder row as an empty table and fills it on first append (no blank line left behind)", async () => {
    g.addBook("d", ["A", "B"], []); const s = sheet("d");
    expect(await s.rowCount()).toBe(0); await s.appendRows([["x", "y"], ["z", "w"]]);
    expect(g.books.get("d")!.table!.rows).toEqual([["x", "y"], ["z", "w"]]); expect(await s.rowCount()).toBe(2);
  });
  it("append, delete (bottom-up) and clear", async () => {
    g.addBook("e", ["A"], [["0"], ["1"], ["2"], ["3"]]); const s = sheet("e");
    await s.appendRows([["4"]]); await s.deleteRows([0, 2]); expect(g.books.get("e")!.table!.rows).toEqual([["1"], ["3"], ["4"]]);
    await s.clearRows(); expect(await s.rowCount()).toBe(0);
  });
  it("creates the table (and seeds headers) on an empty worksheet; adds missing columns", async () => {
    g.addBook("f", null); const s = sheet("f"); const r = await s.ensureReady(["A", "B", "C"]);
    expect(r.created).toBe(true); expect(await s.headers()).toEqual(["A", "B", "C"]); expect(g.books.get("f")!.table!.name).toBe("fTbl");
    await s.addColumns(["D"]); expect(await s.headers()).toEqual(["A", "B", "C", "D"]);
    expect((await s.ensureReady(["A"])).created).toBe(false);
  });
  it("reports a clear error when the worksheet has no table yet", async () => {
    g.addBook("g", null); await expect(sheet("g").headers()).rejects.toMatchObject({ code: "NO_TABLE" });
  });
});

describe("GraphClient resilience", () => {
  it("retries 429 throttling with backoff and succeeds", async () => {
    g.addBook("h", ["A"], [["1"]]); const s = sheet("h"); await s.rowCount(); g.throttle = 3;
    expect(await s.rowCount()).toBe(1); expect(g.log.filter((l) => l.includes("dataBodyRange")).length).toBeGreaterThanOrEqual(4);
  });
  it("gives up after the retry budget with a transient error", async () => {
    g.addBook("i", ["A"], [["1"]]); const s = sheet("i"); await s.rowCount(); g.throttle = 99;
    await expect(s.rowCount()).rejects.toMatchObject({ transient: true, status: 429 });
  });
  it("refreshes an expired token once on 401", async () => {
    g.addBook("j", ["A"], [["1"]]); const s = sheet("j"); await s.rowCount(); const before = g.tokenCalls; g.unauthorizedOnce = true;
    expect(await s.rowCount()).toBe(1); expect(g.tokenCalls).toBe(before + 1);
  });
  it("non-transient errors are not retried and are marked permanent", async () => {
    g.addBook("k", ["A"], [["1"]]); const s = sheet("k"); await s.rowCount(); g.failWith = { status: 403, code: "accessDenied" }; const n = g.log.length;
    await expect(s.rowCount()).rejects.toMatchObject({ transient: false, status: 403, code: "accessDenied" }); expect(g.log.length).toBe(n + 1);
  });
  it("a network failure is a transient error", async () => {
    const bad = new GraphClient({ getToken: async () => "t" }, (async () => { throw new Error("ECONNRESET"); }) as any, { retries: 1, baseDelayMs: 1 });
    await expect(bad.request("GET", "/x")).rejects.toMatchObject({ transient: true, code: "NETWORK" });
  });
  it("delegated mode persists the rotated refresh token", async () => {
    let stored: string | null = null; let seen = "";
    const f = (async (_u: any, init: any) => { seen = String(init.body); return new Response(JSON.stringify({ access_token: "a", refresh_token: "NEW", expires_in: 3600 }), { status: 200 }); }) as any;
    const t = new RefreshTokenToken("consumers", "cid", "", { get: async () => stored, set: async (v) => { stored = v; } }, "SEED", f);
    expect(await t.getToken()).toBe("a"); expect(seen).toContain("refresh_token=SEED"); expect(stored).toBe("NEW");
    await t.getToken(true); expect(seen).toContain("refresh_token=NEW");
  });
  it("sign-in failure surfaces the Microsoft reason, never the secret", async () => {
    const f = (async () => new Response(JSON.stringify({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret" }), { status: 401 })) as any;
    const err = await new ClientCredentialsToken("t", "c", "SUPERSECRET", f).getToken().catch((e) => e);
    expect(err).toBeInstanceOf(ExcelError); expect(err.message).toContain("AADSTS7000215"); expect(err.message).not.toContain("SUPERSECRET");
  });
});

describe("ExcelBook over Graph", () => {
  it("init prepares empty workbooks, adds missing columns to a partially prepared one, and reads/writes attendance rows", async () => {
    g.addBook("w", Object.values(WORKER_CANONICAL), [["29801010100011", "", "Ann", "Fitter", "ACME", "Valid", ""]]);
    g.addBook("in", null); g.addBook("out", ["National ID Number", "Name", "Operation ID"], []); g.addBook("rej", null);
    const book = new ExcelBook({ workers: sheet("w"), checkIn: sheet("in"), checkOut: sheet("out"), rejected: sheet("rej") }, { tableCacheMs: 0, workersCacheMs: 0 });
    const report: any = await book.init();
    expect(report.checkIn.tableCreated).toBe(true); expect(report.checkOut.columnsAdded.length).toBe(FIELDS.checkOut.length - 3);
    expect(g.books.get("in")!.table!.header).toEqual(canonicalHeaders("checkIn"));
    expect((await book.status() as any).checkOut.ok).toBe(true);
    await book.append("checkIn", { operationId: "op-1", date: "25-11-2026", time: "10:30", nationalId: "29801010100011", name: "Ann", timestampIso: "2026-11-25T08:30:00.000Z", company: "ACME" });
    const rows = await book.readAll("checkIn"); expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ operationId: "op-1", date: "25-11-2026", time: "10:30", name: "Ann" });
    expect((await book.findOperation("op-1"))?.kind).toBe("checkIn"); expect(await book.findOperation("nope")).toBeNull();
    expect((await book.latestFor("checkIn", "29801010100011"))?.operationId).toBe("op-1");
    expect((await book.loadWorkers()).workers).toHaveLength(1);
  });
  it("reads dates/times/timestamps that Excel converted to serial numbers", async () => {
    g.addBook("in", canonicalHeaders("checkIn"), [[46351, "29801010100011", "", "Ann", "", "ACME", "Valid", 0.4375, "op-9", 46351.4375, "", "", "", "", "", "", ""]]);
    g.addBook("w", Object.values(WORKER_CANONICAL), []); g.addBook("out", canonicalHeaders("checkOut"), []); g.addBook("rej", canonicalHeaders("rejected"), []);
    const book = new ExcelBook({ workers: sheet("w"), checkIn: sheet("in"), checkOut: sheet("out"), rejected: sheet("rej") }, { tableCacheMs: 0, workersCacheMs: 0 });
    const [r] = await book.readAll("checkIn"); expect(r).toMatchObject({ date: "25-11-2026", time: "10:30", timestampIso: "2026-11-25T10:30:00.000Z" });
  });
  it("a column inserted by a human in the middle of the sheet never causes a misaligned write", async () => {
    g.addBook("in", canonicalHeaders("checkIn"), []);
    g.addBook("w", Object.values(WORKER_CANONICAL), []); g.addBook("out", canonicalHeaders("checkOut"), []); g.addBook("rej", canonicalHeaders("rejected"), []);
    const book = new ExcelBook({ workers: sheet("w"), checkIn: sheet("in"), checkOut: sheet("out"), rejected: sheet("rej") }, { tableCacheMs: 0, workersCacheMs: 0, schemaCacheMs: 60_000 });
    await book.append("checkIn", { operationId: "a", date: "25-11-2026", time: "10:00", timestampIso: "x", nationalId: "1" });
    const t = g.books.get("in")!.table!; t.header.splice(0, 0, "Notes"); t.rows.forEach((r) => r.splice(0, 0, "hi")); // someone inserts a column at A
    await book.append("checkIn", { operationId: "b", date: "25-11-2026", time: "10:01", timestampIso: "y", nationalId: "2" });
    const last = t.rows[1]!; expect(last[0]).toBe(""); expect(last[t.header.indexOf("Operation ID")]).toBe("b"); expect(last[t.header.indexOf("National ID Number")]).toBe("2");
  });
});
