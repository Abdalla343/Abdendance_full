# Migration report: Enzonic backend → Vercel Serverless + Supabase + Excel Online

**Deployment status: NOT deployed.** I have no access to your Vercel, Supabase or Microsoft accounts, so the project is code-complete and tested locally but has not been run against any live service. Everything below says exactly what was and was not verified.

## 1. What was implemented

| Area | Result |
|---|---|
| Backend | Express + SQLite + queue processor replaced by one Vercel function (`api/[...path].ts`) routing 50 endpoints, same URLs and JSON shapes as before |
| Accounts / passwords | Supabase Auth (bcrypt). Users log in with a plain username (synthetic e-mail `username@AUTH_EMAIL_DOMAIN` is internal) |
| Sessions / JWT | Supabase JWT + a revocable `app_sessions` row per login, 12 h absolute lifetime (as before). Disable, delete, password change/reset and logout revoke instantly. Silent refresh added to `src/api.ts` |
| Roles | ADMIN / USER, enforced on every endpoint; "last active ADMIN" and "cannot delete yourself" rules enforced atomically in SQL |
| Login protection | Rate limit 20 / 15 min per IP and per username (stored in Supabase) |
| Operational data | `workers`, `checkIn`, `checkOut`, `rejected` via Microsoft Graph (Excel tables). Column mapping is by real header name at runtime (aliases, any order, extra columns allowed) |
| Scans | Idempotent operation ids, per-worker lock, duplicate modes block/warn/allow, check-out requires check-in, Cairo time, terminated / not-found handling, crash recovery, retries with back-off |
| Dashboard, on-site, search, history, exports, daily files, rejected file, delete selected/all, workers upload/reload/summary, settings, queue retry, backups, audit | All ported and reading/writing Excel |
| Ops screens | Queue/retry works on the Supabase ledger; "rebuild" endpoints are kept and now reconcile (Excel is the source of truth, nothing to rebuild); backups snapshot users/settings/audit (never password hashes) |
| Admin tooling | `excel:init` (prepare workbooks), `excel/status` (shows real headers), `db:migrate`, `migrate:legacy`, `ms:login` |
| Security | No secret in the frontend bundle (verified by scanning `dist/`); RLS on, no public policies; service key and Microsoft credentials only in Vercel env vars; security headers + CSP in `vercel.json` |
| Frontend | UI untouched. Only `src/api.ts` (refresh/logout) and `src/auth.tsx` (store refresh token, server logout) changed. OCR assets and scanner files byte-identical to your upload |
| Enzonic | Only reference left is a comment in the migration script. `vercel.json` no longer proxies to it |

## 2. What was migrated (from your real `app.db` and `Workers.xlsx`, dry-run and full run in a test stack)

| Data | Result |
|---|---|
| Users | 2 (Abdullah ADMIN id 1, Gate_1 USER id 2). bcrypt hashes (`$2b$12$`) imported **byte-identical**; same passwords keep working; legacy ids kept; new ids continue from 3 |
| Workers | 187 parsed with 0 errors (186 valid, 1 terminated, 3 companies) |
| Audit log | 20 entries |
| Operations | 21 in the old database: **4 active** → Excel (1 `checkIn`, 3 `rejected`). **17 had been deleted by an admin** on 18 Nov (and had already been removed from the old Excel files): kept as tombstones so their ids can never be replayed. Run with `--include-deleted` if you want them restored into Excel |
| Settings | `duplicateMode` was never changed (default `block`) |
| Left untouched | `app.db`, `Workers.xlsx` and the old daily files are only read |

## 3. What was tested (159 tests, all passing; typecheck clean; production build OK)

- **Postgres schema + store (10)** on a real Postgres engine (PGlite) running the actual migration: unique usernames, id sequence, last-admin rule, session revoke/expiry, lock exclusivity/expiry, operation-id claim race (10 parallel claims → 1 winner), ledger state machine, rate limit, backups without hashes.
- **Scan engine (19)**: every outcome, ID-card vs National-ID identity, duplicate modes, new-day rule, idempotent replay, cold-instance replay, 409/403/410 cases, **10 simultaneous scans of one worker → exactly 1 approval**, crash after Excel write but before commit → recovered with no duplicate row, transient and permanent Excel failures, retry, missing-column protection, worker list unavailable.
- **API (30)**: login/logout/refresh/expiry/rate limit/change password, auth-outage returns 503 not 401, every admin endpoint refused for USER, user CRUD with all invariants, workers lookup/similar/upload (validation, rollback)/reload, dashboard numbers, past-day on-site, on-site paging/search, search, operations paging, real `.xlsx` downloads and range export, delete selected/all and replay blocking, settings, backups, reconcile, Excel init/status, cron secret.
- **Microsoft Graph layer (17)** against an in-process model of the Graph workbook endpoints: share-link resolution, paging, empty-table placeholder row, append/delete/clear, table + column creation, 429 back-off, 401 token refresh, network errors, rotating refresh token, secrets never in errors, Excel date/time serials converted to text on read, and a human inserting a column mid-sheet never misaligns a write.
- **Migration (3)** + a run on your real data (section 2). **Device login (2). Vercel handler over real HTTP (5)**: JSON, raw `.xlsx` upload, binary download, misconfiguration message.
- **Frontend (68 original + 5 new)**, including silent-refresh behaviour.
- **Real browser end-to-end (25 checks, Chromium)** on the production build through the real Vercel handler: login failure/success, manual-entry scans (entry, repeat, terminated, unknown, exit without entry, exit), dashboard tallies, recent list, rejected download, on-site page, creating a user in the UI, sign-out, a USER blocked from admin pages.

## 4. NOT verified against live services (be aware)

1. **Supabase Auth (GoTrue)** was replaced by a bcrypt-based stand-in in tests. Confirmed: the SDK in use (2.119) exposes `password_hash` on user creation, and your hashes are valid bcrypt. Not confirmed: that GoTrue accepts these exact hashes and returns a `session_id` claim (the code falls back to `sub` if absent). **First action after deploy: log in as Abdullah and Gate_1 with their old passwords.** If one is refused, reset that password from the Users screen.
2. **Supabase Postgres / pooler**: SQL is verified on PGlite, not on Supabase's pooler.
3. **Microsoft Graph**: verified against my own model of the endpoints, not Microsoft's servers. Points that can only be proven live: app-only access through sharing links, `dataBodyRange/delete`, `columns/add`, text number format on columns, throttling limits and real latency. `npm run excel:init` then `GET /api/admin/excel/status` is the live check.
4. **Vercel build/runtime**: the function bundles with esbuild and the app builds, but I could not run Vercel's own builder. Function limits (30 s, 1 GB set in `vercel.json`) and the daily cron depend on your plan.
5. **Personal OneDrive device login** (`ms:login`) is unit-tested with a fake server only.
6. **Scale/latency**: a scan is ~7 Graph calls (≈1–2 s expected). Dashboards read entire sheets (cached 8 s); fine for tens of thousands of rows per sheet, slower beyond. Sheets must stay in time order.
7. **Camera scanning/OCR** was not exercised (no camera in the test browser); those files are unchanged.

## 5. What I still need from you

1. A Supabase project (URL, service key, pooled connection string) → section 1 of DEPLOY.md.
2. Microsoft app registration + admin consent (or the personal-OneDrive sign-in) → section 2.
3. The four Excel Online links (and whether they are four files or tabs; either works, one table per sheet).
4. Decision on the 17 admin-deleted operations (kept deleted by default).
5. A Vercel project connected to the repository, with the variables from `.env.example`.

Then: `npm run db:migrate` → `npm run excel:init` → `npm run migrate:legacy -- --dry-run` → real run → deploy → verify.
