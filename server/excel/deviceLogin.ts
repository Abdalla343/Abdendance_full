/** OAuth device-code flow: lets an admin sign in ONCE (in any browser) to obtain the refresh token used for personal OneDrive. */
export async function deviceLogin(o: { tenant: string; clientId: string; print: (msg: string) => void; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }): Promise<string> {
  const f = o.fetchImpl ?? fetch, sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = `https://login.microsoftonline.com/${encodeURIComponent(o.tenant)}/oauth2/v2.0`;
  const form = (b: Record<string, string>) => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b) });
  const dc: any = await (await f(`${base}/devicecode`, form({ client_id: o.clientId, scope: "Files.ReadWrite offline_access" }))).json();
  if (!dc.device_code) throw new Error(`Device login could not start: ${dc.error_description ?? dc.error ?? "unknown error"}`);
  o.print(dc.message ?? `Open ${dc.verification_uri} and enter the code ${dc.user_code}`);
  let interval = Number(dc.interval ?? 5) * 1000; const deadline = Date.now() + Number(dc.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const t: any = await (await f(`${base}/token`, form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: o.clientId, device_code: dc.device_code }))).json();
    if (t.refresh_token) return t.refresh_token;
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") { interval += 5000; continue; }
    throw new Error(`Sign-in failed: ${t.error_description ?? t.error}`);
  }
  throw new Error("Sign-in timed out; run the command again.");
}
