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
4. Run the app:
   ```
   npm run dev
   ```
   The console should show `[postgres] connected: ...`. Open http://localhost:3000

## Database scripts (`postgres/`)

| File | What it does |
|---|---|
| `01_create_database.sql` | Tables, indexes, seed users/SKUs/stores, SKU-detail trigger, `v_itemized_sku_export` view |
| `02_import_csv.ts` | Loads Supabase CSV exports (`<table>_rows.csv`) - `npx tsx postgres/02_import_csv.ts ./doc` (empties the tables first) |
| `03_repair_missing_activations.sql` | Restores visits that exist only in `user_locations` backups |
| `04_check_latest_saves.sql` | Checks the latest saved visit and overall data health |
| `05_duplicate_invoices_review.sql` | Read-only list of duplicate invoice numbers |
| `api_smoke_test.ts` | End-to-end API test against a running app - `npx tsx postgres/api_smoke_test.ts` |
