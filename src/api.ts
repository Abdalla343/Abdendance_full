const KEY = "att.token", RKEY = "att.refresh";
export const getToken = () => localStorage.getItem(KEY);
export const setToken = (t: string) => localStorage.setItem(KEY, t);
export const clearToken = () => { localStorage.removeItem(KEY); localStorage.removeItem(RKEY); };
export const getRefreshToken = () => localStorage.getItem(RKEY);
export const setRefreshToken = (t: string) => localStorage.setItem(RKEY, t);

// Same-origin by default: the Vercel serverless functions live under /api. VITE_API_URL is only for pointing a dev build elsewhere.
const API_URL = import.meta.env.VITE_API_URL || "";

export class ApiError extends Error {
  constructor(public status: number, public body: any, message?: string) { super(message ?? body?.error ?? `HTTP ${status}`); }
}
let onUnauthorized: () => void = () => {};
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

/** Access tokens are short-lived; the refresh token (kept server-side revocable) silently renews them. One refresh at a time. */
let refreshing: Promise<boolean> | null = null;
function refreshSession(): Promise<boolean> {
  const rt = getRefreshToken();
  if (!rt) return Promise.resolve(false);
  refreshing ??= (async () => {
    try {
      const res = await fetch(`${API_URL}/api/auth/refresh`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: rt }) });
      if (!res.ok) return false;
      const b = await res.json();
      setToken(b.token); if (b.refreshToken) setRefreshToken(b.refreshToken);
      return true;
    } catch { return false; }
    finally { refreshing = null; }
  })();
  return refreshing;
}

async function send(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = getToken();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (typeof init.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  try { return await fetch(`${API_URL}${path}`, { ...init, headers }); }
  catch { throw new ApiError(0, null, "network"); }
}
/** fetch + one transparent token refresh on 401. */
async function authed(path: string, init: RequestInit): Promise<{ res: Response; hadToken: boolean }> {
  const used = getToken(), hadToken = Boolean(used);
  let res = await send(path, init);
  if (res.status === 401 && hadToken && !path.startsWith("/api/auth/")) {
    // Another request may already have renewed the token while this one was in flight: then just retry with it.
    if (getToken() !== used || (await refreshSession())) res = await send(path, init);
  }
  return { res, hadToken };
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { res, hadToken } = await authed(path, init);
  const body = await res.json().catch(() => null);
  if (res.status === 401 && hadToken && !path.startsWith("/api/auth/login")) onUnauthorized();
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}
export const post = <T>(path: string, data?: unknown) => api<T>(path, { method: "POST", body: data === undefined ? undefined : JSON.stringify(data) });

/** Authenticated file download (a plain link cannot send the Authorization header). */
export async function download(path: string, filename: string) {
  const { res } = await authed(path, {});
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => null));
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}

/** Ends the server-side session (best effort; the local token is cleared by the caller regardless). */
export async function serverLogout() {
  if (!getToken()) return;
  try { await fetch(`${API_URL}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${getToken()}` } }); } catch { /* offline: the session simply expires */ }
}
