/** In-process imitation of the Microsoft Graph workbook endpoints GraphSheet uses (tests only). */
export interface FakeBook { driveId: string; itemId: string; sheet: string; table: { id: string; name: string; header: string[]; rows: unknown[][]; placeholder: boolean } | null; cells: unknown[][] }
export class FakeGraph {
  books = new Map<string, FakeBook>(); log: string[] = []; throttle = 0; unauthorizedOnce = false; tokenCalls = 0; failWith: { status: number; code: string } | null = null;
  tokenAccepted = "tok-1";
  addBook(id: string, headers: string[] | null, rows: unknown[][] = [], sheet = "Sheet1") {
    this.books.set(id, { driveId: "drv", itemId: id, sheet, cells: [], table: headers ? { id: `{T-${id}}`, name: `tbl_${id}`, header: headers, rows, placeholder: rows.length === 0 } : null });
  }
  private col = (n: number) => { let s = ""; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
  private num = (s: string) => [...s].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  fetch = async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const u = String(url), method = (init.method ?? "GET").toUpperCase();
    const res = (status: number, body?: unknown, headers: Record<string, string> = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
    if (u.includes("login.microsoftonline.com")) { this.tokenCalls++; this.tokenAccepted = `tok-${this.tokenCalls}`; return res(200, { access_token: this.tokenAccepted, expires_in: 3600 }); }
    const auth = new Headers(init.headers).get("Authorization");
    this.log.push(`${method} ${u.replace("https://graph.microsoft.com/v1.0", "")}`);
    if (this.unauthorizedOnce) { this.unauthorizedOnce = false; return res(401, { error: { code: "InvalidAuthenticationToken", message: "expired" } }); }
    if (auth !== `Bearer ${this.tokenAccepted}`) return res(401, { error: { code: "InvalidAuthenticationToken", message: "bad token" } });
    if (this.throttle > 0) { this.throttle--; return res(429, { error: { code: "activityLimitReached", message: "slow down" } }, { "Retry-After": "0" }); }
    if (this.failWith) return res(this.failWith.status, { error: { code: this.failWith.code, message: "nope" } });
    const path = decodeURIComponent(u.replace("https://graph.microsoft.com/v1.0", "")), body = init.body ? JSON.parse(String(init.body)) : undefined;

    let m = /^\/shares\/u!([^/?]+)\/driveItem/.exec(path);
    if (m) { const link = Buffer.from(m[1]!, "base64url").toString(); const b = this.books.get(link.split("/").pop()!); return b ? res(200, { id: b.itemId, parentReference: { driveId: b.driveId } }) : res(404, { error: { code: "itemNotFound", message: "no" } }); }
    m = /^\/drives\/[^/]+\/items\/([^/]+)\/workbook(\/.*)?$/.exec(path); if (!m) return res(404, { error: { code: "notFound", message: path } });
    const b = this.books.get(m[1]!); if (!b) return res(404, { error: { code: "itemNotFound", message: "no item" } });
    const rest = m[2] ?? "";
    const t = b.table;
    if (rest.startsWith("/worksheets?")) return res(200, { value: [{ name: b.sheet }] });
    if (/^\/worksheets\/[^/]+\/tables\?/.test(rest)) return res(200, { value: t ? [{ id: t.id, name: t.name }] : [] });
    let mm = /^\/worksheets\/[^/]+\/usedRange/.exec(rest);
    if (mm) return res(200, b.cells.length ? { address: `${b.sheet}!A1:${this.col(b.cells[0]!.length)}${b.cells.length}`, values: b.cells } : { address: `${b.sheet}!A1`, values: [[""]] });
    mm = /^\/worksheets\/[^/]+\/range\(address='([A-Z]+)(\d+):([A-Z]+)(\d+)'\)(\?.*)?$/.exec(rest);
    if (mm) {
      const [c1, r1, c2, r2] = [this.num(mm[1]!), Number(mm[2]), this.num(mm[3]!), Number(mm[4])];
      if (method === "PATCH") { while (b.cells.length < r1) b.cells.push([]); b.cells[r1 - 1] = body.values[0]; return res(200, {}); }
      if (!t) return res(200, { values: [] });
      const all = [t.header, ...(t.placeholder ? [t.header.map(() => "")] : t.rows)], out: unknown[][] = [];
      for (let r = r1; r <= r2; r++) out.push(r <= all.length ? all[r - 1]!.slice(c1 - 1, c2) : Array(c2 - c1 + 1).fill(""));
      return res(200, { values: out });
    }
    if (rest === "/worksheets/" + encodeURIComponent(b.sheet) + "/tables/add" || /\/tables\/add$/.test(rest)) {
      const header = b.cells[0] as string[]; b.table = { id: `{T-${b.itemId}}`, name: "Table1", header, rows: b.cells.slice(1), placeholder: b.cells.length === 1 }; return res(200, { id: b.table.id, name: "Table1" });
    }
    if (/^\/tables\/[^/]+$/.test(rest) && method === "PATCH") { if (t) t.name = body.name; return res(200, {}); }
    if (!t) return res(404, { error: { code: "itemNotFound", message: "table" } });
    if (rest.includes("/headerRowRange")) return res(200, { values: [t.header] });
    if (/\/range\?/.test(rest) && method === "GET") return res(200, { address: `${b.sheet}!A1:${this.col(t.header.length)}${1 + Math.max(1, t.rows.length)}` });
    if (rest.endsWith("/dataBodyRange?$select=rowCount")) return res(200, { rowCount: t.placeholder ? 1 : t.rows.length });
    if (rest.endsWith("/dataBodyRange/delete") && method === "POST") { t.rows = []; t.placeholder = true; return res(204); }
    if (rest.endsWith("/rows/add") && method === "POST") { if (t.placeholder) { t.placeholder = false; t.rows = []; } t.rows.push(...(body.values as unknown[][]).map((r) => [...r])); return res(201, {}); }
    mm = /\/rows\/itemAt\(index=(\d+)\)$/.exec(rest);
    if (mm) { const i = Number(mm[1]); if (method === "PATCH") { if (t.placeholder) { t.placeholder = false; t.rows = [body.values[0]]; } else t.rows[i] = body.values[0]; return res(200, {}); } if (method === "DELETE") { t.rows.splice(i, 1); if (!t.rows.length) t.placeholder = true; return res(204); } }
    if (rest.endsWith("/columns/add")) { t.header.push(body.name); t.rows.forEach((r) => r.push("")); return res(201, {}); }
    if (/\/columns\/[^/]+\/dataBodyRange$/.test(rest)) return res(200, {});
    return res(404, { error: { code: "notFound", message: rest } });
  };
}
