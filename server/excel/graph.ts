import type { SheetGateway } from "./gateway.js";
import { ExcelError } from "./gateway.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
type Fetch = typeof fetch;

export interface TokenProvider { getToken(force?: boolean): Promise<string> }

/** App-only (work/school Microsoft 365, SharePoint). Needs an Entra app registration with admin consent. */
export class ClientCredentialsToken implements TokenProvider {
  private tok = ""; private exp = 0;
  constructor(private tenant: string, private clientId: string, private secret: string, private f: Fetch = fetch) {}
  async getToken(force = false) {
    if (!force && this.tok && Date.now() < this.exp - 60_000) return this.tok;
    const res = await this.f(`https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.clientId, client_secret: this.secret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new ExcelError(`Microsoft sign-in failed: ${j.error_description ?? j.error ?? res.status}`.slice(0, 300), res.status, "AUTH", res.status >= 500);
    this.tok = j.access_token; this.exp = Date.now() + Number(j.expires_in ?? 3600) * 1000;
    return this.tok;
  }
}

/** Delegated (personal OneDrive). The rotating refresh token is persisted through `store`. */
export class RefreshTokenToken implements TokenProvider {
  private tok = ""; private exp = 0;
  constructor(private tenant: string, private clientId: string, private secret: string, private store: { get(): Promise<string | null>; set(v: string): Promise<void> }, private seed: string, private f: Fetch = fetch) {}
  async getToken(force = false) {
    if (!force && this.tok && Date.now() < this.exp - 60_000) return this.tok;
    const refresh = (await this.store.get()) || this.seed;
    if (!refresh) throw new ExcelError("No Microsoft refresh token configured (MS_REFRESH_TOKEN)", 0, "AUTH");
    const body: Record<string, string> = { client_id: this.clientId, grant_type: "refresh_token", refresh_token: refresh, scope: "Files.ReadWrite offline_access" };
    if (this.secret) body.client_secret = this.secret;
    const res = await this.f(`https://login.microsoftonline.com/${encodeURIComponent(this.tenant || "common")}/oauth2/v2.0/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new ExcelError(`Microsoft sign-in failed: ${j.error_description ?? j.error ?? res.status}`.slice(0, 300), res.status, "AUTH", res.status >= 500);
    if (j.refresh_token && j.refresh_token !== refresh) await this.store.set(j.refresh_token);
    this.tok = j.access_token; this.exp = Date.now() + Number(j.expires_in ?? 3600) * 1000;
    return this.tok;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GraphClient {
  constructor(private tokens: TokenProvider, private f: Fetch = fetch, private o: { retries?: number; baseDelayMs?: number; maxDelayMs?: number } = {}) {}

  /** JSON request with throttling-aware retries (429/503/504, locked files) and one token refresh on 401. */
  async request<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const retries = this.o.retries ?? 5, base = this.o.baseDelayMs ?? 400, max = this.o.maxDelayMs ?? 8000;
    let refreshed = false, force = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        const token = await this.tokens.getToken(force); force = false;
        res = await this.f(path.startsWith("http") ? path : `${GRAPH}${path}`, {
          method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e: any) {
        if (attempt < retries) { await sleep(Math.min(base * 2 ** attempt, max)); continue; }
        throw new ExcelError(`Network error talking to Microsoft Graph: ${e?.message ?? e}`, 0, "NETWORK", true);
      }
      if (res.ok) return (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as T;
      const j: any = await res.json().catch(() => ({}));
      const code = String(j?.error?.code ?? ""), msg = String(j?.error?.message ?? res.statusText);
      if (res.status === 401 && !refreshed) { refreshed = true; force = true; continue; }
      const transient = [429, 502, 503, 504].includes(res.status) || res.status === 423 || /locked|resourceLocked|activityLimitReached|serviceNotAvailable/i.test(code);
      if (transient && attempt < retries) {
        const ra = Number(res.headers.get("Retry-After"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, max) : Math.min(base * 2 ** attempt, max));
        continue;
      }
      throw new ExcelError(`Graph ${method} ${path.replace(GRAPH, "").slice(0, 120)} failed: ${res.status} ${code} ${msg}`.slice(0, 400), res.status, code, transient);
    }
  }
}

export interface GraphSheetConfig {
  label: string;
  shareUrl?: string; driveId?: string; itemId?: string;
  worksheet?: string; table?: string; defaultTable: string;
}

const colNum = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const colName = (n: number) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const blankRow = (r: unknown[] | undefined) => !r || r.every((v) => v === "" || v === null || v === undefined);
const CHUNK = 2000, WRITE_CHUNK = 500;

/** One Excel table addressed through Microsoft Graph (/drives/{id}/items/{id}/workbook/...). */
export class GraphSheet implements SheetGateway {
  readonly label: string;
  private base: string | null = null;      // /drives/x/items/y/workbook
  private ws: string | null = null;
  private tbl: string | null = null;
  private origin: { at: number; firstRow: number; firstCol: number; width: number } | null = null;

  constructor(private g: GraphClient, private c: GraphSheetConfig) { this.label = c.label; }

  private async workbook(): Promise<string> {
    if (this.base) return this.base;
    let { driveId, itemId } = this.c;
    if (!driveId || !itemId) {
      if (!this.c.shareUrl) throw new ExcelError(`${this.label}: set EXCEL_*_URL or EXCEL_*_DRIVE_ID + EXCEL_*_ITEM_ID`, 0, "CONFIG");
      const id = "u!" + Buffer.from(this.c.shareUrl).toString("base64url");
      const item = await this.g.request<any>("GET", `/shares/${id}/driveItem?$select=id,parentReference`);
      driveId = item?.parentReference?.driveId; itemId = item?.id;
      if (!driveId || !itemId) throw new ExcelError(`${this.label}: could not resolve the workbook from its link`, 0, "CONFIG");
    }
    return (this.base = `/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/workbook`);
  }
  private async worksheet(): Promise<string> {
    if (this.ws) return this.ws;
    if (this.c.worksheet) return (this.ws = this.c.worksheet);
    const r = await this.g.request<any>("GET", `${await this.workbook()}/worksheets?$select=name`);
    const name = r?.value?.[0]?.name;
    if (!name) throw new ExcelError(`${this.label}: workbook has no worksheet`, 0, "CONFIG");
    return (this.ws = name);
  }
  private wsPath = async () => `${await this.workbook()}/worksheets/${encodeURIComponent(await this.worksheet())}`;

  private async table(): Promise<string> {
    if (this.tbl) return this.tbl;
    if (this.c.table) return (this.tbl = `${await this.workbook()}/tables/${encodeURIComponent(this.c.table)}`);
    const r = await this.g.request<any>("GET", `${await this.wsPath()}/tables?$select=id,name`);
    const t = r?.value?.[0];
    if (!t) throw new ExcelError(`${this.label}: the worksheet has no Excel table yet. Run the Excel init (npm run excel:init or POST /api/admin/excel/init).`, 0, "NO_TABLE");
    return (this.tbl = `${await this.workbook()}/tables/${encodeURIComponent(t.id)}`);
  }

  async ensureReady(seedHeaders: string[]): Promise<{ created: boolean }> {
    if (this.c.table) { await this.table(); return { created: false }; }
    const r = await this.g.request<any>("GET", `${await this.wsPath()}/tables?$select=id,name`);
    if (r?.value?.length) { this.tbl = null; await this.table(); return { created: false }; }
    const used = await this.g.request<any>("GET", `${await this.wsPath()}/usedRange(valuesOnly=true)?$select=address,values`);
    const empty = !used?.values || (used.values.length === 1 && blankRow(used.values[0]));
    let address: string;
    if (empty) {
      const end = colName(seedHeaders.length);
      await this.g.request("PATCH", `${await this.wsPath()}/range(address='A1:${end}1')`, { values: [seedHeaders] });
      address = `A1:${end}1`;
    } else address = String(used.address).split("!").pop()!;
    const t = await this.g.request<any>("POST", `${await this.wsPath()}/tables/add`, { address, hasHeaders: true });
    if (t?.id) await this.g.request("PATCH", `${await this.workbook()}/tables/${encodeURIComponent(t.id)}`, { name: this.c.defaultTable }).catch(() => {});
    this.tbl = null; this.origin = null; await this.table();
    return { created: true };
  }

  async headers(): Promise<string[]> {
    const r = await this.g.request<any>("GET", `${await this.table()}/headerRowRange?$select=values`);
    return (r?.values?.[0] ?? []).map((v: unknown) => String(v ?? ""));
  }

  private async getOrigin() {
    if (this.origin && Date.now() - this.origin.at < 60_000) return this.origin;
    const r = await this.g.request<any>("GET", `${await this.table()}/range?$select=address`);
    const m = /!?\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/.exec(String(r?.address ?? ""));
    if (!m) throw new ExcelError(`${this.label}: cannot read table address "${r?.address}"`, 0, "ADDRESS");
    return (this.origin = { at: Date.now(), firstCol: colNum(m[1]!), firstRow: Number(m[2]), width: colNum(m[3]!) - colNum(m[1]!) + 1 });
  }
  private async rawCount(): Promise<number> {
    const r = await this.g.request<any>("GET", `${await this.table()}/dataBodyRange?$select=rowCount`).catch((e: ExcelError) => { if (e.status === 404) return { rowCount: 0 }; throw e; });
    return Number(r?.rowCount ?? 0);
  }
  async rowCount(): Promise<number> {
    const n = await this.rawCount();
    if (n === 1 && blankRow((await this.readRaw(0, 1))[0])) return 0; // Excel keeps one blank placeholder row in an empty table
    return n;
  }
  private async readRaw(start: number, count: number): Promise<unknown[][]> {
    if (count <= 0) return [];
    const o = await this.getOrigin(), out: unknown[][] = [];
    for (let s = start; s < start + count; s += CHUNK) {
      const n = Math.min(CHUNK, start + count - s), r1 = o.firstRow + 1 + s, r2 = r1 + n - 1;
      const addr = `${colName(o.firstCol)}${r1}:${colName(o.firstCol + o.width - 1)}${r2}`;
      const r = await this.g.request<any>("GET", `${await this.wsPath()}/range(address='${addr}')?$select=values`);
      out.push(...((r?.values ?? []) as unknown[][]));
    }
    return out;
  }
  /** Callers pass a range they got from rowCount(); anything beyond the table end comes back blank and is trimmed (saves a round trip per read). */
  async readRows(start: number, count: number): Promise<unknown[][]> {
    const out = await this.readRaw(start, Math.max(0, count));
    while (out.length && blankRow(out[out.length - 1])) out.pop();
    return out;
  }

  async appendRows(rows: unknown[][]): Promise<void> {
    if (!rows.length) return;
    let pending = rows;
    if ((await this.rawCount()) === 1 && blankRow((await this.readRaw(0, 1))[0])) {
      // fill the placeholder row instead of leaving a permanent blank line at the top
      await this.g.request("PATCH", `${await this.table()}/rows/itemAt(index=0)`, { values: [rows[0]] });
      pending = rows.slice(1);
    }
    for (let i = 0; i < pending.length; i += WRITE_CHUNK)
      await this.g.request("POST", `${await this.table()}/rows/add`, { index: null, values: pending.slice(i, i + WRITE_CHUNK) });
  }

  async deleteRows(indexes: number[]): Promise<void> {
    for (const i of [...new Set(indexes)].sort((a, b) => b - a)) await this.g.request("DELETE", `${await this.table()}/rows/itemAt(index=${i})`);
  }

  async clearRows(): Promise<void> {
    const n = await this.rawCount();
    if (!n) return;
    try { await this.g.request("POST", `${await this.table()}/dataBodyRange/delete`, { shift: "Up" }); }
    catch { for (let i = n - 1; i >= 0; i--) await this.g.request("DELETE", `${await this.table()}/rows/itemAt(index=${i})`); }
    this.origin = null;
  }

  async addColumns(names: string[]): Promise<void> {
    for (const name of names) {
      const n = await this.rawCount();
      await this.g.request("POST", `${await this.table()}/columns/add`, { index: null, name, values: [[name], ...Array.from({ length: n }, () => [""])] });
    }
    this.origin = null;
  }

  async setTextFormat(headerNames: string[]): Promise<void> {
    for (const h of headerNames)
      await this.g.request("PATCH", `${await this.table()}/columns/${encodeURIComponent(h)}/dataBodyRange`, { numberFormat: "@" }).catch(() => {}); // cosmetic; reads handle numbers too
  }

  async describe() {
    return { label: this.label, worksheet: await this.worksheet(), table: this.c.table ?? this.tbl?.split("/tables/")[1] ?? null, rows: await this.rowCount().catch(() => null) };
  }
}
