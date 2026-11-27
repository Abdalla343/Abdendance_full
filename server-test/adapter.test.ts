// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import { makeHarness, type Harness } from "./app.js";

let h: Harness, server: http.Server, base = "", broken = false;
vi.mock("../server/app.js", async (orig) => ({ ...(await orig<any>()), productionApp: () => { if (broken) throw new Error("Missing environment variable SUPABASE_URL"); return (globalThis as any).__app; } }));

/** Minimal imitation of Vercel's Node helpers (req.body parsed for JSON only, res.status/json/send). */
beforeAll(async () => {
  h = await makeHarness(); (globalThis as any).__app = h.app;
  await h.addUser("Abdullah", "admin-password-1", "ADMIN", 1);
  const { default: handler } = await import("../api/[...path].js");
  server = http.createServer(async (req, res) => {
    const r: any = req, s: any = res;
    if ((req.headers["content-type"] ?? "").includes("json")) { const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer); const t = Buffer.concat(chunks).toString(); r.body = t ? JSON.parse(t) : undefined; }
    s.status = (c: number) => { res.statusCode = c; return s; };
    s.json = (b: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(b)); return s; };
    s.send = (b: Buffer) => { res.end(b); return s; };
    await handler(r, s);
  }).listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
const j = (p: string, init: RequestInit = {}) => fetch(base + p, init);

describe("Vercel function adapter over real HTTP", () => {
  let token = "";
  it("login (JSON body), me (Authorization header), no-store caching", async () => {
    const r = await j("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "Abdullah", password: "admin-password-1" }) });
    expect(r.status).toBe(200); expect(r.headers.get("cache-control")).toBe("no-store"); token = ((await r.json()) as any).token;
    const me = await j("/api/auth/me", { headers: { Authorization: `Bearer ${token}` } }); expect(await me.json()).toMatchObject({ user: { username: "Abdullah" } });
  });
  it("query strings reach the router", async () => {
    const r = await j(`/api/workers/lookup?id=${h.nids[0]}`, { headers: { Authorization: `Bearer ${token}` } }); expect(await r.json()).toMatchObject({ found: true });
  });
  it("raw .xlsx upload (non-JSON body) is received intact", async () => {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("S"); ws.addRow(["National ID Number", "ID Card", "Name", "jobTitle", "nameCompany", "Status"]); ws.addRow(["29801010100011", "Q-1", "Up Loaded", "x", "Co", "Valid"]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await j("/api/admin/workers/upload", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, body: buf });
    expect(r.status).toBe(200); expect(((await r.json()) as any).meta.total).toBe(1);
  });
  it("binary downloads keep their bytes and headers", async () => {
    await h.call("POST", "/api/scans", { operationId: "adapter-op-0001", idNumber: "29801010100011", direction: "IN" }, token);
    const r = await j("/api/attendance/file?date=25-11-2026&dir=IN", { headers: { Authorization: `Bearer ${token}` } });
    expect(r.status).toBe(200); expect(r.headers.get("content-disposition")).toContain("25-11-2026CheckIn.xlsx");
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as any); expect(wb.worksheets[0]!.rowCount).toBe(2);
  });
  it("unknown API paths are JSON 404s; a misconfigured deployment explains itself without leaking secrets", async () => {
    expect((await j("/api/nothing")).status).toBe(404);
    broken = true; const r = await j("/api/health"); broken = false;
    expect(r.status).toBe(500); expect(((await r.json()) as any).error).toContain("SUPABASE_URL");
  });
});
