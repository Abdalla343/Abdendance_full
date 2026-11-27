# Gate attendance system

React + Vite frontend and Vercel Serverless backend. Supabase holds accounts/roles/sessions/settings/audit/operation ids/locks; four Excel Online workbooks (`workers`, `checkIn`, `checkOut`, `rejected`) hold all operational data, accessed through Microsoft Graph. There is no other server.

| Path | What |
|---|---|
| `src/` | The existing UI (unchanged apart from silent token refresh in `src/api.ts` and logout in `src/auth.tsx`) |
| `api/[...path].ts` | The single Vercel function: every `/api/*` request |
| `server/` | Router, auth, scan engine, reports, Excel/Graph layer, Supabase store |
| `supabase/migrations/` | SQL schema |
| `scripts/` | `db:migrate`, `excel:init`, `migrate:legacy`, `ms:login` |
| `server-test/`, `test/` | 159 tests (`npm test`) |

Commands: `npm run dev` (UI; use `vercel dev` to run the API locally), `npm test`, `npm run typecheck`, `npm run build`.
Deployment: see **DEPLOY.md**. Variables: see **.env.example**.
