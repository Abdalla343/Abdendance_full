/** npm run ms:login — prints a refresh token for MS_AUTH_MODE=refresh_token (personal OneDrive). Needs MS_CLIENT_ID (and optionally MS_TENANT_ID, default "consumers"). */
import { deviceLogin } from "../server/excel/deviceLogin.js";

const clientId = process.env.MS_CLIENT_ID; if (!clientId) { console.error("Set MS_CLIENT_ID first."); process.exit(2); }
const token = await deviceLogin({ tenant: process.env.MS_TENANT_ID || "consumers", clientId, print: (m) => console.log(m) });
console.log("\nSet this in Vercel as MS_REFRESH_TOKEN (keep it secret):\n" + token);
process.exit(0);
