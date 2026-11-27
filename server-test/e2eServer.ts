/** Dev/E2E server: the production build + the REAL Vercel handler, backed by in-memory test doubles. Run with: npx tsx server-test/e2eServer.ts */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { useApp } from "../server/app.js";
import { makeHarness } from "./app.js";

const h = await makeHarness();
await h.addUser("Abdullah", "admin-password-1", "ADMIN", 1); await h.addUser("Gate_1", "gate-password-1", "USER", 2);
useApp(h.app);
const { default: handler } = await import("../api/[...path].js");
const dist = path.resolve(import.meta.dirname, "../dist");
const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".ico": "image/x-icon" };
const server = http.createServer(async (req, res) => {
  const r: any = req, s: any = res, url = new URL(req.url ?? "/", "http://x");
  if (url.pathname.startsWith("/api/")) {
    if ((req.headers["content-type"] ?? "").includes("json")) { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); const t = Buffer.concat(c).toString(); r.body = t ? JSON.parse(t) : undefined; }
    s.status = (c: number) => { res.statusCode = c; return s; };
    s.json = (b: unknown) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(b)); return s; };
    s.send = (b: Buffer) => { res.end(b); return s; };
    return void (await handler(r, s));
  }
  let f = path.join(dist, url.pathname); if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, "index.html");
  res.setHeader("Content-Type", types[path.extname(f)] ?? "application/octet-stream"); res.end(fs.readFileSync(f));
});
server.listen(Number(process.env.PORT ?? 4173), "127.0.0.1", () => console.log("READY", (server.address() as any).port));
