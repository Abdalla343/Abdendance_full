/** Runtime configuration. Every secret comes from Vercel Environment Variables; nothing is read by the browser bundle. */
export interface Config {
  timezone: string;
  sessionTtlHours: number;
  authEmailDomain: string;
  lockSecret: string;
  lockTtlMs: number;
  scanWaitMs: number;
  maxAttempts: number;
  retryBackoffMs: number;
  recoveryStaleMs: number;
  workersCacheMs: number;
  tableCacheMs: number;
  cronSecret: string;
}

const num = (v: string | undefined, d: number) => { const n = Number(v); return v !== undefined && v !== "" && Number.isFinite(n) ? n : d; };

export function loadConfig(env: Record<string, string | undefined> = process.env, o: Partial<Config> = {}): Config {
  return {
    timezone: env.TIMEZONE || "Africa/Cairo",
    sessionTtlHours: num(env.SESSION_TTL_HOURS, 12),
    authEmailDomain: (env.AUTH_EMAIL_DOMAIN || "attendance.local").toLowerCase(),
    lockSecret: env.LOCK_SECRET || "",
    lockTtlMs: num(env.LOCK_TTL_MS, 30_000),
    scanWaitMs: num(env.SCAN_WAIT_MS, 8_000),
    maxAttempts: num(env.MAX_ATTEMPTS, 8),
    retryBackoffMs: num(env.RETRY_BACKOFF_MS, 1000),
    recoveryStaleMs: num(env.RECOVERY_STALE_MS, 60_000),
    workersCacheMs: num(env.WORKERS_CACHE_SECONDS, 30) * 1000,
    tableCacheMs: num(env.TABLE_CACHE_SECONDS, 8) * 1000,
    cronSecret: env.CRON_SECRET || "",
    ...o,
  };
}

export function requireEnv(name: string, env: Record<string, string | undefined> = process.env): string {
  const v = env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}
