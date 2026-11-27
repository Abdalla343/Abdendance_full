import type { VercelRequest, VercelResponse } from "@vercel/node";
import { productionApp } from "../server/app.js";
import { handle, type Req } from "../server/router.js";

/** Single catch-all Vercel Serverless Function: every /api/* request is routed by server/router.ts. */
async function rawBody(req: VercelRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store");
  let app;
  try { app = productionApp(); }
  catch (e) {
    console.error("configuration error", e);
    return res.status(500).json({ error: `Server is not configured: ${String((e as Error).message).slice(0, 200)}` });
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : String(v);

  let body: unknown = req.body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (body === undefined || body === null || body === "") { const b = await rawBody(req); body = b.length ? (headers["content-type"]?.includes("json") ? safeJson(b) : b) : undefined; }
    else if (typeof body === "string") body = headers["content-type"]?.includes("json") ? safeJson(Buffer.from(body)) : Buffer.from(body, "latin1");
  }

  const r: Req = {
    method: req.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body,
    ip: (headers["x-forwarded-for"] ?? headers["x-real-ip"] ?? "unknown").split(",")[0]!.trim(),
  };
  const out = await handle(app, r);
  for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
  res.status(out.status);
  if (Buffer.isBuffer(out.body)) return res.send(out.body);
  return res.json(out.body);
}
const safeJson = (b: Buffer) => { try { return JSON.parse(b.toString("utf8")); } catch { return undefined; } };
