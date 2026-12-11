/**
 * Load the Supabase CSV exports ("<table>_rows.csv") into PostgreSQL.
 *
 *   npx tsx postgres/02_import_csv.ts [csvDir]      (default csvDir: ./doc)
 *
 * Connection: DATABASE_URL or PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD (.env).
 *
 * - Columns are matched BY NAME, so column order in the CSV doesn't matter.
 * - Every target table is EMPTIED first, then reloaded, in one transaction.
 *   If anything fails, nothing is changed.
 * - noodle_activation_sku_details is NOT loaded from CSV: the trigger on
 *   noodle_activations rebuilds it, exactly like Supabase does.
 * - Empty cells become NULL, except in NOT NULL text columns (-> '').
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import pg from 'pg';
import * as XLSX from 'xlsx';

// product_master_skus first: the trigger looks up SKU codes / Myanmar names.
const TABLES = ['product_master_skus', 'app_users', 'wholesale_stores', 'noodle_activations', 'user_locations'];

const csvDir = path.resolve(process.argv[2] || 'doc');

function readCsv(file: string): Record<string, string>[] {
  const text = fs.readFileSync(file, 'utf-8').replace(/^﻿/, '');
  const wb = XLSX.read(text, { type: 'string', raw: true, cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json<Record<string, string>>(sheet, { raw: false, defval: '' });
}

async function main() {
  const client = new pg.Client(
    process.env.DATABASE_URL
      ? { connectionString: process.env.DATABASE_URL }
      : { database: process.env.PGDATABASE || 'pls', user: process.env.PGUSER || 'postgres' }
  );
  await client.connect();
  const { rows: who } = await client.query('SELECT current_database() AS db');
  console.log(`Connected to database ${who[0].db}; reading CSV files from ${csvDir}`);

  try {
    await client.query('BEGIN');
    await client.query(`TRUNCATE ${TABLES.map((t) => `public.${t}`).join(', ')} CASCADE`);

    for (const table of TABLES) {
      const file = path.join(csvDir, `${table}_rows.csv`);
      if (!fs.existsSync(file)) throw new Error(`Missing file: ${file}`);
      const rows = readCsv(file);

      const { rows: cols } = await client.query(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1`,
        [table]
      );
      const colInfo = new Map(cols.map((c) => [c.column_name, c]));
      const csvCols = rows.length ? Object.keys(rows[0]) : [];
      const unknown = csvCols.filter((c) => !colInfo.has(c));
      if (unknown.length) console.warn(`${table}: CSV columns not in table (ignored): ${unknown.join(', ')}`);
      const useCols = csvCols.filter((c) => colInfo.has(c));

      const clean = rows.map((r, idx) => {
        const out: Record<string, unknown> = {};
        for (const c of useCols) {
          const v = r[c];
          const info = colInfo.get(c)!;
          if (v === '' || v === undefined) {
            out[c] = info.data_type === 'text' && info.is_nullable === 'NO' ? '' : null;
          } else if (info.data_type === 'jsonb' || info.data_type === 'json') {
            try {
              out[c] = JSON.parse(v); // keep arrays/objects as JSON, not as a JSON string
            } catch {
              throw new Error(`${table} line ${idx + 2}: invalid JSON in column ${c}`);
            }
          } else {
            out[c] = v;
          }
        }
        return out;
      });

      // jsonb_populate_recordset casts each text value to the column's type
      const list = useCols.map((c) => `"${c}"`).join(', ');
      for (let i = 0; i < clean.length; i += 500) {
        await client.query(
          `INSERT INTO public.${table} (${list})
           SELECT ${list} FROM jsonb_populate_recordset(NULL::public.${table}, $1::jsonb)`,
          [JSON.stringify(clean.slice(i, i + 500))]
        );
      }
      console.log(`${table.padEnd(28)} ${String(clean.length).padStart(6)} rows loaded`);
    }

    await client.query('COMMIT');
    console.log('Done. All tables committed.');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('FAILED - nothing was changed.');
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
