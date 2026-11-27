import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export interface AuthTokens { accessToken: string; refreshToken: string; authId: string; sessionId: string }

/** Credential store + token issuer. Production = Supabase Auth (bcrypt passwords, JWT sessions). */
export interface AuthProvider {
  createUser(email: string, password: string): Promise<string>;
  /** Imports an existing bcrypt hash so the user keeps their current password. */
  createUserWithHash(email: string, bcryptHash: string): Promise<string>;
  signIn(email: string, password: string): Promise<AuthTokens | null>;
  refresh(refreshToken: string): Promise<AuthTokens | null>;
  /** Validates an access token with the auth server. */
  getUser(accessToken: string): Promise<{ authId: string; sessionId: string } | null>;
  setPassword(authId: string, password: string): Promise<void>;
  deleteUser(authId: string): Promise<void>;
  signOut(accessToken: string): Promise<void>;
}

export function decodeJwt(token: string): Record<string, any> {
  try { return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")); } catch { return {}; }
}
const sessionOf = (jwt: string) => { const c = decodeJwt(jwt); return String(c.session_id ?? c.sub ?? ""); };

export class SupabaseAuthProvider implements AuthProvider {
  private admin: SupabaseClient;
  constructor(private url: string, serviceKey: string, private publicKey: string = serviceKey) {
    const opt = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
    this.admin = createClient(url, serviceKey, opt);
  }
  /** A fresh client per sign-in: signing in on a shared client would silently change the credentials of later admin calls. */
  private fresh() { return createClient(this.url, this.publicKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }); }

  async createUser(email: string, password: string) {
    const { data, error } = await this.admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) throw new Error(error?.message ?? "createUser failed");
    return data.user.id;
  }
  async createUserWithHash(email: string, bcryptHash: string) {
    const { data, error } = await this.admin.auth.admin.createUser({ email, password_hash: bcryptHash, email_confirm: true } as any);
    if (error || !data.user) throw new Error(error?.message ?? "createUser (hash import) failed");
    return data.user.id;
  }
  private tokens(s: { access_token: string; refresh_token: string; user: { id: string } } | null | undefined): AuthTokens | null {
    return s ? { accessToken: s.access_token, refreshToken: s.refresh_token, authId: s.user.id, sessionId: sessionOf(s.access_token) } : null;
  }
  async signIn(email: string, password: string) {
    const { data, error } = await this.fresh().auth.signInWithPassword({ email, password });
    return error ? null : this.tokens(data.session);
  }
  async refresh(refreshToken: string) {
    const { data, error } = await this.fresh().auth.refreshSession({ refresh_token: refreshToken });
    return error ? null : this.tokens(data.session);
  }
  async getUser(accessToken: string) {
    const { data, error } = await this.admin.auth.getUser(accessToken);
    return error || !data.user ? null : { authId: data.user.id, sessionId: sessionOf(accessToken) };
  }
  async setPassword(authId: string, password: string) {
    const { error } = await this.admin.auth.admin.updateUserById(authId, { password });
    if (error) throw new Error(error.message);
  }
  async deleteUser(authId: string) {
    const { error } = await this.admin.auth.admin.deleteUser(authId);
    if (error) throw new Error(error.message);
  }
  async signOut(accessToken: string) { await this.admin.auth.admin.signOut(accessToken, "local").catch(() => {}); }
}
