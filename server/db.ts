import pg from "pg";

export interface Queryable { query<T = any>(text: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Queryable { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> }

// bigint -> number (ids and counters are small); timestamps stay Date objects.
pg.types.setTypeParser(20, (v) => Number(v));

let pool: pg.Pool | undefined;

/** Direct Postgres connection to Supabase (use the pooled connection string on Vercel). Cached across invocations. */
export function pgDb(connectionString: string = process.env.DATABASE_URL ?? ""): Db {
  if (!connectionString) throw new Error("Missing environment variable DATABASE_URL");
  pool ??= new pg.Pool({
    connectionString, max: 3, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 8_000,
    ssl: process.env.DATABASE_SSL === "off" ? false : { rejectUnauthorized: false },
  });
  const p = pool;
  return {
    async query<T = any>(text: string, params: unknown[] = []) { return (await p.query(text, params as any[])).rows as T[]; },
    async tx<T>(fn: (q: Queryable) => Promise<T>) {
      const c = await p.connect();
      try {
        await c.query("BEGIN");
        const out = await fn({ query: async (t, a = []) => (await c.query(t, a as any[])).rows });
        await c.query("COMMIT");
        return out;
      } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
      finally { c.release(); }
    },
  };
}
