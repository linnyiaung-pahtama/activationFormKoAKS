/**
 * Runs DbQuerySpec queries (see src/lib/dbClient.ts) against PostgreSQL.
 *
 * Safety:
 *  - only the tables in ALLOWED_TABLES can be touched
 *  - every table/column name is checked against the live schema
 *    (information_schema) and written as "quoted" identifiers; nothing from the
 *    request is pasted into SQL text
 *  - every value is sent as a $n parameter (bulk inserts/upserts send the rows
 *    as one JSON parameter, expanded with jsonb_to_recordset)
 *  - UPDATE and DELETE without a filter are refused
 *
 * Connection settings come from environment variables (see .env.example):
 *  DATABASE_URL           postgres://user:password@host:5432/pls
 *  or PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD (standard libpq vars)
 *  PGSSL=true             use TLS (set PGSSL_REJECT_UNAUTHORIZED=false for
 *                         self-signed certificates)
 */
import pg from 'pg';
import type { DbError, DbExecutor, DbFilter, DbQuerySpec, DbResult } from '../src/lib/dbClient.ts';

export const ALLOWED_TABLES = [
  'app_users',
  'noodle_activations',
  'noodle_activation_sku_details',
  'wholesale_stores',
  'product_master_skus',
  'user_locations',
] as const;

const DB_SCHEMA = process.env.PGSCHEMA || 'public';

/** Natural keys that ON CONFLICT targets may use besides the primary key. */
const ALLOWED_CONFLICT_TARGETS: Record<string, string[][]> = {
  app_users: [['id'], ['username']],
  wholesale_stores: [['id'], ['name']],
  product_master_skus: [['id'], ['code']],
};

interface ColumnInfo {
  name: string;
  type: string; // udt name: text, int4, bool, numeric, jsonb, uuid, date, timestamptz ...
  sqlType: string; // type usable in a jsonb_to_recordset column list
  nullable: boolean;
  isJson: boolean;
}

interface TableInfo {
  name: string;
  columns: Map<string, ColumnInfo>;
  columnOrder: string[];
  primaryKey: string[];
}

// Return DATE / NUMERIC / BIGINT as strings so nothing is shifted by time zones
// or rounded; fromDbRow converts numbers back for the app.
pg.types.setTypeParser(1082, (v: string) => v); // date -> 'YYYY-MM-DD'
pg.types.setTypeParser(1700, (v: string) => v); // numeric
pg.types.setTypeParser(20, (v: string) => v); // int8

let pool: pg.Pool | null = null;
let schemaPromise: Promise<Map<string, TableInfo>> | null = null;

const instanceId = Date.now();
const tableVersions: Record<string, number> = {};

export function isPostgresBackend(): boolean {
  const v = String(process.env.DATA_BACKEND || '').trim().toLowerCase();
  return v === 'postgres' || v === 'postgresql' || v === 'pg';
}

function getPool(): pg.Pool {
  if (!pool) {
    const ssl =
      String(process.env.PGSSL || '').toLowerCase() === 'true'
        ? { rejectUnauthorized: String(process.env.PGSSL_REJECT_UNAUTHORIZED ?? 'true') !== 'false' }
        : undefined;
    const connectionString = process.env.DATABASE_URL?.trim();
    pool = new pg.Pool({
      ...(connectionString
        ? { connectionString }
        : {
            host: process.env.PGHOST || 'localhost',
            port: process.env.PGPORT ? Number(process.env.PGPORT) : 5432,
            database: process.env.PGDATABASE || 'pls',
            user: process.env.PGUSER || 'postgres',
            password: process.env.PGPASSWORD,
          }),
      ...(ssl ? { ssl } : {}),
      max: Number(process.env.PGPOOL_MAX || 10),
      idleTimeoutMillis: 30000,
    });
    // An idle client error would otherwise crash the whole app server.
    pool.on('error', (err) => {
      console.error('[postgres] idle client error:', err?.message || err);
    });
  }
  return pool;
}

async function getSchema(): Promise<Map<string, TableInfo>> {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const db = getPool();
      const cols = await db.query(
        `SELECT c.table_name, c.column_name, c.udt_name, c.data_type,
                c.character_maximum_length, c.numeric_precision, c.numeric_scale,
                c.is_nullable, c.ordinal_position
           FROM information_schema.columns c
          WHERE c.table_schema = $1 AND c.table_name = ANY($2::text[])
          ORDER BY c.table_name, c.ordinal_position`,
        [DB_SCHEMA, ALLOWED_TABLES]
      );
      const pks = await db.query(
        `SELECT tc.table_name, kcu.column_name
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON kcu.constraint_name = tc.constraint_name
            AND kcu.constraint_schema = tc.constraint_schema
            AND kcu.table_name = tc.table_name
          WHERE tc.constraint_type = 'PRIMARY KEY'
            AND tc.table_schema = $1 AND tc.table_name = ANY($2::text[])
          ORDER BY kcu.ordinal_position`,
        [DB_SCHEMA, ALLOWED_TABLES]
      );

      const schema = new Map<string, TableInfo>();
      for (const r of cols.rows) {
        let info = schema.get(r.table_name);
        if (!info) {
          info = { name: r.table_name, columns: new Map(), columnOrder: [], primaryKey: [] };
          schema.set(r.table_name, info);
        }
        const type = String(r.udt_name).toLowerCase();
        let sqlType: string;
        switch (type) {
          case 'numeric':
            sqlType = r.numeric_precision ? `numeric(${r.numeric_precision},${r.numeric_scale ?? 0})` : 'numeric';
            break;
          case 'varchar':
          case 'bpchar':
            sqlType = 'text'; // length is enforced by the table itself
            break;
          default:
            sqlType = type; // int4, bool, uuid, date, timestamptz, jsonb, text ...
        }
        info.columns.set(r.column_name, {
          name: r.column_name,
          type,
          sqlType,
          nullable: r.is_nullable === 'YES',
          isJson: type === 'json' || type === 'jsonb',
        });
        info.columnOrder.push(r.column_name);
      }
      for (const r of pks.rows) schema.get(r.table_name)?.primaryKey.push(r.column_name);
      for (const t of ALLOWED_TABLES) {
        if (!schema.has(t)) {
          throw new Error(`Table ${DB_SCHEMA}.${t} not found - run postgres/01_create_database.sql first`);
        }
      }
      return schema;
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

class QueryError extends Error {
  constructor(message: string, public status = 400, public code = 'PGRST100') {
    super(message);
  }
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const tbl = (name: string) => `${q(DB_SCHEMA)}.${q(name)}`;

function requireColumn(table: TableInfo, column: string): ColumnInfo {
  const col = table.columns.get(column);
  if (!col) {
    throw new QueryError(
      `Could not find the '${column}' column of '${table.name}' in the schema cache`,
      400,
      'PGRST204'
    );
  }
  return col;
}

function parseColumnList(table: TableInfo, columns: string | undefined): string[] {
  const raw = (columns || '*').trim();
  if (raw === '*' || raw === '') return table.columnOrder;
  const names = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.includes('*')) return table.columnOrder;
  return names.map((n) => requireColumn(table, n).name);
}

const NUMERIC_TYPES = new Set(['int2', 'int4', 'int8', 'numeric', 'float4', 'float8']);
const TIME_TYPES = new Set(['date', 'timestamp', 'timestamptz', 'time', 'timetz']);

/** Convert one incoming value into something PostgreSQL accepts for this column. */
function toDbValue(col: ColumnInfo, value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (col.isJson) {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        throw new QueryError(`Invalid JSON for column ${col.name}`);
      }
    }
    return value;
  }
  if (col.type === 'bool') {
    if (typeof value === 'string') {
      const s = value.trim().toLowerCase();
      if (['true', 't', '1', 'yes', 'y'].includes(s)) return true;
      if (['false', 'f', '0', 'no', 'n'].includes(s)) return false;
      if (s === '') return null;
    }
    return Boolean(value);
  }
  if (NUMERIC_TYPES.has(col.type)) {
    if (typeof value === 'string' && value.trim() === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    if (Number.isNaN(n)) throw new QueryError(`invalid input syntax for type ${col.type}: "${String(value)}"`, 400, '22P02');
    return n;
  }
  if (TIME_TYPES.has(col.type)) {
    if (value instanceof Date) return value.toISOString();
    const s = String(value).trim();
    return s === '' ? null : s;
  }
  if (col.type === 'uuid') {
    const s = String(value).trim();
    return s === '' ? null : s;
  }
  return typeof value === 'string' ? value : String(value);
}

/** Convert a PostgreSQL row into the shape Supabase/PostgREST would return. */
function fromDbRow(table: TableInfo, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const col = table.columns.get(key);
    if (!col || value === null || value === undefined) {
      out[key] = value ?? null;
      continue;
    }
    if (value instanceof Date) {
      out[key] = value.toISOString();
    } else if ((col.type === 'numeric' || col.type === 'int8') && typeof value === 'string') {
      const n = Number(value);
      out[key] = Number.isFinite(n) ? n : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

class ParamBag {
  readonly values: unknown[] = [];
  add(col: ColumnInfo | null, value: unknown): string {
    if (col?.isJson && value !== null) {
      this.values.push(JSON.stringify(value));
      return `$${this.values.length}::jsonb`;
    }
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

function buildWhere(table: TableInfo, filters: DbFilter[] | undefined, params: ParamBag): string {
  if (!filters || filters.length === 0) return '';
  const parts = filters.map((f) => {
    const col = requireColumn(table, f.column);
    const c = q(col.name);
    const v = f.op === 'in' || f.op === 'is' ? f.value : toDbValue(col, f.value);
    switch (f.op) {
      case 'eq':
        return v === null ? `${c} IS NULL` : `${c} = ${params.add(col, v)}`;
      case 'neq':
        return v === null ? `${c} IS NOT NULL` : `${c} IS DISTINCT FROM ${params.add(col, v)}`;
      case 'gt':
        return `${c} > ${params.add(col, v)}`;
      case 'gte':
        return `${c} >= ${params.add(col, v)}`;
      case 'lt':
        return `${c} < ${params.add(col, v)}`;
      case 'lte':
        return `${c} <= ${params.add(col, v)}`;
      case 'ilike':
        return `${c}::text ILIKE ${params.add(null, String(f.value))}`;
      case 'like':
        return `${c}::text LIKE ${params.add(null, String(f.value))}`;
      case 'in': {
        const list = Array.isArray(f.value) ? f.value : [];
        if (list.length === 0) return 'FALSE';
        return `${c} IN (${list.map((x) => params.add(col, toDbValue(col, x))).join(', ')})`;
      }
      case 'is':
        if (f.value === null) return `${c} IS NULL`;
        if (f.value === true) return `${c} IS TRUE`;
        if (f.value === false) return `${c} IS FALSE`;
        return `${c} = ${params.add(col, toDbValue(col, f.value))}`;
      default:
        throw new QueryError(`Unsupported filter operator: ${String(f.op)}`);
    }
  });
  return ` WHERE ${parts.join(' AND ')}`;
}

function buildOrder(table: TableInfo, spec: DbQuerySpec, needed: boolean): string {
  const order = (spec.order || []).map(
    (o) => `${q(requireColumn(table, o.column).name)} ${o.ascending ? 'ASC' : 'DESC'}`
  );
  if (needed) {
    // add the primary key as a tie-breaker so paging is stable
    const pk = table.primaryKey.length ? table.primaryKey : [table.columnOrder[0]];
    const used = new Set((spec.order || []).map((o) => o.column));
    order.push(...pk.filter((k) => !used.has(k)).map((k) => `${q(k)} ASC`));
  }
  return order.length ? ` ORDER BY ${order.join(', ')}` : '';
}

async function runSelect(table: TableInfo, spec: DbQuerySpec): Promise<DbResult> {
  const db = getPool();
  const columns = parseColumnList(table, spec.columns);
  const paging = spec.range
    ? { offset: spec.range.from, fetch: spec.range.to - spec.range.from + 1 }
    : spec.limit !== undefined
      ? { offset: 0, fetch: spec.limit }
      : null;

  const params = new ParamBag();
  const where = buildWhere(table, spec.filters, params);

  let count: number | null = null;
  if (spec.count === 'exact') {
    const r = await db.query(`SELECT COUNT(*)::bigint AS total FROM ${tbl(table.name)}${where}`, params.values);
    count = Number(r.rows[0]?.total ?? 0);
  }
  let rows: Record<string, unknown>[] | null = null;
  if (!spec.head) {
    let sqlText = `SELECT ${columns.map(q).join(', ')} FROM ${tbl(table.name)}${where}`;
    sqlText += buildOrder(table, spec, Boolean(paging));
    if (paging) {
      sqlText += ` LIMIT ${Math.max(0, Math.floor(paging.fetch))} OFFSET ${Math.max(0, Math.floor(paging.offset))}`;
    }
    const r = await db.query(sqlText, params.values);
    rows = r.rows.map((row) => fromDbRow(table, row));
  }
  return { data: rows, error: null, count, status: 200, statusText: 'OK' };
}

function resolveConflictTarget(table: TableInfo, onConflict?: string): string[] {
  if (!onConflict) return table.primaryKey;
  const cols = onConflict.split(',').map((s) => s.trim()).filter(Boolean);
  cols.forEach((c) => requireColumn(table, c));
  const allowed = [table.primaryKey, ...(ALLOWED_CONFLICT_TARGETS[table.name] || [])];
  const ok = allowed.some((a) => a.length === cols.length && a.every((c) => cols.includes(c)));
  if (!ok) {
    throw new QueryError(
      `there is no unique or exclusion constraint matching the ON CONFLICT specification (${onConflict})`,
      400,
      '42P10'
    );
  }
  return cols;
}

/** INSERT or UPSERT a batch of rows using one JSON parameter + jsonb_to_recordset. */
async function runWrite(table: TableInfo, spec: DbQuerySpec): Promise<DbResult> {
  const inputRows = (spec.rows || []).filter((r) => r && typeof r === 'object');
  if (inputRows.length === 0) {
    return { data: spec.returning ? [] : null, error: null, count: null, status: 201, statusText: 'Created' };
  }

  // Normalise rows: drop unknown columns (logged), convert values
  const unknown = new Set<string>();
  const rows = inputRows.map((r) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      const col = table.columns.get(k);
      if (!col) {
        unknown.add(k);
        continue;
      }
      const converted = toDbValue(col, v);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  });
  if (unknown.size) {
    console.warn(`[postgres] ${table.name}: ignored unknown columns ${[...unknown].join(', ')}`);
  }

  const conflict = spec.action === 'upsert' ? resolveConflictTarget(table, spec.onConflict) : [];

  // Group rows by the set of columns they provide, so a missing key means
  // "use the column default" rather than "set NULL" (PostgREST behaviour).
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const r of rows) {
    const key = Object.keys(r).sort().join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }

  const returned: Record<string, unknown>[] = [];
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const [key, groupRows0] of groups) {
      const cols = key ? key.split('|') : [];
      if (cols.length === 0) continue;
      const isUpsert = spec.action === 'upsert' && conflict.every((c) => cols.includes(c));

      // De-duplicate on the conflict key (last row wins): ON CONFLICT cannot
      // touch the same row twice in one statement.
      let groupRows = groupRows0;
      if (isUpsert) {
        const byKey = new Map<string, Record<string, unknown>>();
        for (const r of groupRows0) byKey.set(JSON.stringify(conflict.map((c) => r[c])), r);
        groupRows = [...byKey.values()];
      }

      const recordDef = cols.map((c) => `${q(c)} ${table.columns.get(c)!.sqlType}`).join(', ');
      const colList = cols.map(q).join(', ');
      let sqlText =
        `INSERT INTO ${tbl(table.name)} (${colList}) ` +
        `SELECT ${colList} FROM jsonb_to_recordset($1::jsonb) AS src(${recordDef})`;
      if (isUpsert) {
        const updatable = cols.filter((c) => !conflict.includes(c));
        sqlText += ` ON CONFLICT (${conflict.map(q).join(', ')}) `;
        sqlText += updatable.length
          ? `DO UPDATE SET ${updatable.map((c) => `${q(c)} = EXCLUDED.${q(c)}`).join(', ')}`
          : `DO UPDATE SET ${q(conflict[0])} = EXCLUDED.${q(conflict[0])}`;
      }
      if (spec.returning) sqlText += ' RETURNING *';

      const res = await client.query(sqlText, [JSON.stringify(groupRows)]);
      if (spec.returning) returned.push(...res.rows);
    }
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // connection already broken
    }
    throw err;
  } finally {
    client.release();
  }

  bumpVersion(table.name);
  const projected = spec.returning ? projectRows(table, returned, spec.columns) : null;
  return { data: projected, error: null, count: null, status: 201, statusText: 'Created' };
}

function projectRows(table: TableInfo, rows: Record<string, unknown>[], columns?: string) {
  const wanted = parseColumnList(table, columns);
  return rows.map((r) => {
    const full = fromDbRow(table, r);
    const out: Record<string, unknown> = {};
    for (const c of wanted) out[c] = full[c] ?? null;
    return out;
  });
}

async function runUpdate(table: TableInfo, spec: DbQuerySpec): Promise<DbResult> {
  if (!spec.filters?.length) throw new QueryError('UPDATE requires a WHERE clause', 400, '21000');
  const params = new ParamBag();
  const sets: string[] = [];
  for (const [k, v] of Object.entries(spec.values || {})) {
    const col = table.columns.get(k);
    if (!col) {
      console.warn(`[postgres] ${table.name}: ignored unknown column ${k} in update`);
      continue;
    }
    const converted = toDbValue(col, v);
    if (converted === undefined) continue;
    sets.push(`${q(k)} = ${params.add(col, converted)}`);
  }
  if (!sets.length) return { data: spec.returning ? [] : null, error: null, count: null, status: 204, statusText: 'No Content' };
  const where = buildWhere(table, spec.filters, params);
  const result = await getPool().query(
    `UPDATE ${tbl(table.name)} SET ${sets.join(', ')}${where}${spec.returning ? ' RETURNING *' : ''}`,
    params.values
  );
  bumpVersion(table.name);
  return {
    data: spec.returning ? projectRows(table, result.rows, spec.columns) : null,
    error: null,
    count: null,
    status: spec.returning ? 200 : 204,
    statusText: 'OK',
  };
}

async function runDelete(table: TableInfo, spec: DbQuerySpec): Promise<DbResult> {
  if (!spec.filters?.length) throw new QueryError('DELETE requires a WHERE clause', 400, '21000');
  const params = new ParamBag();
  const where = buildWhere(table, spec.filters, params);
  const result = await getPool().query(
    `DELETE FROM ${tbl(table.name)}${where}${spec.returning ? ' RETURNING *' : ''}`,
    params.values
  );
  bumpVersion(table.name);
  return {
    data: spec.returning ? projectRows(table, result.rows, spec.columns) : null,
    error: null,
    count: null,
    status: spec.returning ? 200 : 204,
    statusText: 'OK',
  };
}

function bumpVersion(table: string) {
  tableVersions[table] = (tableVersions[table] || 0) + 1;
  if (table === 'noodle_activations') {
    // the trigger / ON DELETE CASCADE also changed the SKU detail rows
    tableVersions.noodle_activation_sku_details = (tableVersions.noodle_activation_sku_details || 0) + 1;
  }
}

export function getTableVersions(): Record<string, number> {
  return { __instance: instanceId, ...tableVersions };
}

/**
 * A parameterised query for server code (e.g. linking a UAM sign-in to its profile). Text is written by
 * the server, never taken from a request; values go in as $n. Pass `changes` to tell open browsers.
 */
export async function sqlQuery(
  text: string,
  params: unknown[] = [],
  changes?: string
): Promise<{ rows: Record<string, any>[] }> {
  const result = await getPool().query(text, params);
  if (changes && result.rowCount) bumpVersion(changes);
  return { rows: result.rows };
}

function toDbError(err: unknown): { error: DbError; status: number } {
  if (err instanceof QueryError) {
    return { error: { message: err.message, code: err.code, details: null, hint: null }, status: err.status };
  }
  // pg errors already carry PostgreSQL SQLSTATE codes (23505 unique violation, ...)
  const e = err as { message?: string; code?: string; detail?: string; hint?: string };
  const message = e?.message || String(err);
  const code = e?.code || 'PG';
  const status = /^23/.test(code) ? 409 : /^22/.test(code) || code === '42703' ? 400 : 500;
  return { error: { message, code, details: e?.detail ?? null, hint: e?.hint ?? null }, status };
}

/** Broken/stale connection (DB restarted, network blip) — safe to retry. */
function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code && /^(08|57P0[1-3])/.test(e.code)) return true; // connection exception / admin shutdown
  return /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|Connection terminated|terminating connection|Client has encountered a connection error/i.test(
    `${e?.code || ''} ${e?.message || ''}`
  );
}

export async function executeDbQuery(spec: DbQuerySpec): Promise<DbResult> {
  const first = await executeDbQueryOnce(spec);
  // A plain INSERT is not retried: if the first attempt reached the server we could save twice.
  // SELECT / UPSERT / UPDATE / DELETE give the same result when repeated.
  if (first.error?.code === 'RETRY' && spec?.action !== 'insert') {
    console.warn('[postgres] connection lost, retrying once');
    const second = await executeDbQueryOnce(spec);
    if (second.error?.code === 'RETRY') second.error.code = '08006';
    return second;
  }
  if (first.error?.code === 'RETRY') first.error.code = '08006';
  return first;
}

async function executeDbQueryOnce(spec: DbQuerySpec): Promise<DbResult> {
  try {
    if (!spec || typeof spec !== 'object') throw new QueryError('Invalid query');
    if (!(ALLOWED_TABLES as readonly string[]).includes(spec.table)) {
      throw new QueryError(`Table '${String(spec.table)}' is not available`, 404, '42P01');
    }
    const schema = await getSchema();
    const table = schema.get(spec.table)!;
    switch (spec.action) {
      case 'select':
        return await runSelect(table, spec);
      case 'insert':
      case 'upsert':
        return await runWrite(table, spec);
      case 'update':
        return await runUpdate(table, spec);
      case 'delete':
        return await runDelete(table, spec);
      default:
        throw new QueryError(`Unsupported action: ${String(spec.action)}`);
    }
  } catch (err) {
    const { error, status } = toDbError(err);
    if (isConnectionError(err)) {
      error.code = 'RETRY'; // handled by executeDbQuery
    } else if (status >= 500) {
      console.error('[postgres]', spec?.action, spec?.table, '-', error.message);
    }
    return { data: null, error, count: null, status, statusText: 'Error' };
  }
}

/** Executor for server-side code (server.ts) — no HTTP round trip. */
export const serverDbExecutor: DbExecutor = {
  query: executeDbQuery,
  versions: async () => getTableVersions(),
};

export async function checkPostgresConnection(): Promise<string> {
  const r = await getPool().query(
    `SELECT current_database() AS db, COALESCE(inet_server_addr()::text, 'local socket') AS host,
            split_part(version(), ' ', 2) AS version`
  );
  await getSchema();
  const row = r.rows[0];
  return `${row.host} / ${row.db} (PostgreSQL ${row.version})`;
}
