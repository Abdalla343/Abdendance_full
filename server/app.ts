import type { AuthProvider } from "./authProvider.js";
import { SupabaseAuthProvider } from "./authProvider.js";
import { loadConfig, requireEnv, type Config } from "./env.js";
import { pgDb } from "./db.js";
import { ExcelBook } from "./excel/book.js";
import type { SheetGateway } from "./excel/gateway.js";
import { ClientCredentialsToken, GraphClient, GraphSheet, RefreshTokenToken, type TokenProvider } from "./excel/graph.js";
import type { SheetKind } from "./excel/schema.js";
import { Reports } from "./services/reports.js";
import { ScanService } from "./services/scans.js";
import { SystemStore } from "./systemStore.js";
import { WorkerStore } from "./workers/store.js";

export interface App { cfg: Config; sys: SystemStore; auth: AuthProvider; book: ExcelBook; workers: WorkerStore; scans: ScanService; reports: Reports; clock: () => Date }

export function buildApp(p: { cfg: Config; sys: SystemStore; auth: AuthProvider; gateways: Record<SheetKind, SheetGateway>; clock?: () => Date; sleep?: (ms: number) => Promise<void> }): App {
  const clock = p.clock ?? (() => new Date());
  const book = new ExcelBook(p.gateways, { tableCacheMs: p.cfg.tableCacheMs, workersCacheMs: p.cfg.workersCacheMs });
  const workers = new WorkerStore(book);
  const deps = { sys: p.sys, book, workers, cfg: p.cfg, clock };
  return { cfg: p.cfg, sys: p.sys, auth: p.auth, book, workers, scans: new ScanService({ ...deps, sleep: p.sleep }), reports: new Reports(deps), clock };
}

const SHEETS: [SheetKind, string, string][] = [["workers", "WORKERS", "workersTbl"], ["checkIn", "CHECKIN", "checkInTbl"], ["checkOut", "CHECKOUT", "checkOutTbl"], ["rejected", "REJECTED", "rejectedTbl"]];

export function graphGateways(env: Record<string, string | undefined>, sys: SystemStore, f: typeof fetch = fetch): Record<SheetKind, SheetGateway> {
  const tenant = env.MS_TENANT_ID ?? "", clientId = requireEnv("MS_CLIENT_ID", env), secret = env.MS_CLIENT_SECRET ?? "";
  const mode = env.MS_AUTH_MODE === "refresh_token" ? "refresh_token" : "client_credentials";
  const tokens: TokenProvider = mode === "refresh_token"
    ? new RefreshTokenToken(tenant, clientId, secret, { get: () => sys.kvGet("ms_refresh_token"), set: (v) => sys.kvSet("ms_refresh_token", v) }, env.MS_REFRESH_TOKEN ?? "", f)
    : new ClientCredentialsToken(requireEnv("MS_TENANT_ID", env), clientId, requireEnv("MS_CLIENT_SECRET", env), f);
  const client = new GraphClient(tokens, f, { retries: 3, baseDelayMs: 400, maxDelayMs: 4000 });
  const out = {} as Record<SheetKind, SheetGateway>;
  for (const [kind, name, defaultTable] of SHEETS) {
    out[kind] = new GraphSheet(client, {
      label: kind, defaultTable, shareUrl: env[`EXCEL_${name}_URL`], driveId: env[`EXCEL_${name}_DRIVE_ID`], itemId: env[`EXCEL_${name}_ITEM_ID`],
      worksheet: env[`EXCEL_${name}_WORKSHEET`] || undefined, table: env[`EXCEL_${name}_TABLE`] || undefined,
    });
  }
  return out;
}

let cached: App | null = null;
/** Test/dev hook: serve a pre-built App (e.g. in-memory fakes) from the real Vercel handler. Never called in production. */
export function useApp(app: App | null) { cached = app; }
/** Production wiring from Vercel environment variables. Cached across warm invocations. */
export function productionApp(env: Record<string, string | undefined> = process.env): App {
  if (cached) return cached;
  const cfg = loadConfig(env), sys = new SystemStore(pgDb(env.DATABASE_URL), cfg.lockSecret);
  const auth = new SupabaseAuthProvider(requireEnv("SUPABASE_URL", env), requireEnv("SUPABASE_SERVICE_ROLE_KEY", env), env.SUPABASE_ANON_KEY || undefined);
  if (!cfg.lockSecret) throw new Error("Missing environment variable LOCK_SECRET");
  return (cached = buildApp({ cfg, sys, auth, gateways: graphGateways(env, sys) }));
}
