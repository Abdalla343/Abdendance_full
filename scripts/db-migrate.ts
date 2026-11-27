/** Applies supabase/migrations/*.sql to DATABASE_URL (idempotent, tracked in public.schema_migrations). */
import fs from "node:fs";
import path from "node:path";
import { pgDb } from "../server/db.js";

const db = pgDb();
await db.query("CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
const dir = path.resolve(import.meta.dirname, "../supabase/migrations");
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
  if ((await db.query("SELECT 1 FROM public.schema_migrations WHERE name=$1", [f])).length) { console.log(`skip   ${f}`); continue; }
  await db.tx(async (q) => { await q.query(fs.readFileSync(path.join(dir, f), "utf8")); await q.query("INSERT INTO public.schema_migrations (name) VALUES ($1)", [f]); });
  console.log(`applied ${f}`);
}
process.exit(0);
