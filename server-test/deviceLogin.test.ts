// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deviceLogin } from "../server/excel/deviceLogin.js";

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
describe("device login", () => {
  it("prints the instructions, waits through pending/slow_down, returns the refresh token", async () => {
    const replies = [json({ error: "authorization_pending" }), json({ error: "slow_down" }), json({ refresh_token: "RT-123", access_token: "x" })]; const printed: string[] = []; const waits: number[] = [];
    const f = (async (url: string) => (String(url).endsWith("/devicecode") ? json({ device_code: "dc", user_code: "ABCD", verification_uri: "https://microsoft.com/devicelogin", interval: 1, expires_in: 900, message: "go sign in" }) : replies.shift()!)) as any;
    const rt = await deviceLogin({ tenant: "consumers", clientId: "cid", print: (m) => printed.push(m), fetchImpl: f, sleep: async (ms) => { waits.push(ms); } });
    expect(rt).toBe("RT-123"); expect(printed).toEqual(["go sign in"]); expect(waits).toEqual([1000, 1000, 6000]);
  });
  it("fails clearly when the user declines or the app is misconfigured", async () => {
    const f1 = (async (url: string) => (String(url).endsWith("/devicecode") ? json({ device_code: "dc", interval: 1, expires_in: 900 }) : json({ error: "authorization_declined", error_description: "declined" }))) as any;
    await expect(deviceLogin({ tenant: "t", clientId: "c", print: () => {}, fetchImpl: f1, sleep: async () => {} })).rejects.toThrow(/declined/);
    const f2 = (async () => json({ error: "invalid_client", error_description: "AADSTS70002: public client flows disabled" })) as any;
    await expect(deviceLogin({ tenant: "t", clientId: "c", print: () => {}, fetchImpl: f2 })).rejects.toThrow(/AADSTS70002/);
  });
});
