/**
 * One-time import of the old Enzonic SQLite database into Supabase + Excel Online.
 *   npm run migrate:legacy -- --db ./Backend/data/app.db [--workers ./Backend/data/workers/Workers.xlsx] [--dry-run] [--include-deleted]
 * Needs the same environment variables as the deployment (see .env.example). Safe to re-run. Never modifies the legacy files.
 */
import { productionApp } from "../server/app.js";
import { migrateLegacy, openLegacy } from "../server/migrate.js";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = (n: string) => process.argv.includes(`--${n}`);
const dbPath = arg("db"); if (!dbPath) { console.error("usage: --db <path to app.db> [--workers <Workers.xlsx>] [--dry-run] [--include-deleted]"); process.exit(2); }

const app = productionApp();
const report = await migrateLegacy(await openLegacy(dbPath), { sys: app.sys, auth: app.auth, book: app.book },
  { dryRun: flag("dry-run"), includeDeleted: flag("include-deleted"), workersXlsx: arg("workers"), authEmailDomain: app.cfg.authEmailDomain, timezone: app.cfg.timezone });
console.log(JSON.stringify(report, null, 2));
process.exit(0);
