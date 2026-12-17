# Shaloot Noodle Activation & Sales App (PostgreSQL)

React + Express app. All data is stored in **PostgreSQL**: the browser sends
queries to the Express server (`/api/db/query`), which runs them on PostgreSQL
(`server/postgresDb.ts`).

## Run locally

**Prerequisites:** Node.js 20+ and PostgreSQL 13+.

1. Install dependencies:
   ```
   npm install --legacy-peer-deps
   ```
2. Create the database and tables (UTF8, so Myanmar text is stored correctly):
   ```
   createdb -U postgres -E UTF8 pls
   psql -U postgres -d pls -f postgres/01_create_database.sql
   ```
3. Copy `.env.example` to `.env` and set the connection
   (`DATABASE_URL`, or `PGHOST` / `PGPORT` / `PGDATABASE` / `PGUSER` / `PGPASSWORD`).
   Keep `DATA_BACKEND=postgres` and `VITE_DATA_BACKEND=postgres`.
   Set `UAM_ISSUER` and `UAM_CLIENT_ID` (see "Sign-in" below).
4. Run the app:
   ```
   npm run dev
   ```
   The console should show `[postgres] connected: ...`. Open http://localhost:3000

## Sign-in (Access Portal / UAM)

People sign in through the company Access Portal (UAM); the app has no passwords of its own.
Who may use the app, and with which role, is managed in the Access Portal
(roles `admin`, `nsm`, `brand_manager`, `manager`, `supervisor`, `seller`; someone with
several gets the highest).

- Every `/api` call needs the UAM access token (`server/uamAuth.ts` checks signature, issuer,
  audience, expiry). No role in this app: 403.
- At the first sign-in the server links the person to their profile in `app_users`
  (an unlinked one named after their UAM username or Employee No.), or creates one. Name and role then follow UAM on every
  sign-in. Routes, region and the supervisor/manager chain are still set on the Users tab.
- Only admins can change profiles. Passwords and the UAM link are never sent to the browser.
- Offline, a seller who signed in on the device before can keep filling in forms; records are
  sent after they sign in again online.

Tests: `npm test`.

## Database scripts (`postgres/`)

| File | What it does |
|---|---|
| `01_create_database.sql` | Tables, indexes, seed users/SKUs/stores, SKU-detail trigger, `v_itemized_sku_export` view |
| `02_import_csv.ts` | Loads Supabase CSV exports (`<table>_rows.csv`) - `npx tsx postgres/02_import_csv.ts ./doc` (empties the tables first) |
| `03_repair_missing_activations.sql` | Restores visits that exist only in `user_locations` backups |
| `04_check_latest_saves.sql` | Checks the latest saved visit and overall data health |
| `05_duplicate_invoices_review.sql` | Read-only list of duplicate invoice numbers |
| `06_uam_signin.sql` | Sign-in through UAM: adds `uam_sub`, removes the stored passwords (run once on existing databases) |
| `api_smoke_test.ts` | End-to-end API test against a running app - `npx tsx postgres/api_smoke_test.ts` |
