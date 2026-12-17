/**
 * What a signed-in person may do through /api/db/query (the browser's database API).
 *
 * - Everyone signed in (any role in UAM) may read and write the app's data tables, as before.
 * - User profiles (app_users): everyone may read them (the app shows names, routes and the
 *   seller -> supervisor -> manager chain), but only an admin may change them.
 * - Passwords are gone (people sign in through UAM): the password column is never returned, never
 *   filtered on and never written; the UAM link (uam_sub) is set by the server only.
 */
import type { DbQuerySpec, DbResult } from '../src/lib/dbClient.ts';
import type { UamIdentity } from './uamAuth.ts';

const PROFILE_TABLE = 'app_users';
const SERVER_ONLY_COLUMNS = ['password', 'uam_sub'];

export class AccessDenied extends Error {
  readonly status: number;
  constructor(message: string, status = 403) {
    super(message);
    this.status = status;
  }
}

function strip(row: Record<string, unknown> | undefined) {
  if (!row || typeof row !== 'object') return row;
  const copy = { ...row };
  for (const c of SERVER_ONLY_COLUMNS) delete copy[c];
  return copy;
}

/** Checks the query and returns the one to run (server-only columns removed). Throws AccessDenied. */
export function authorizeQuery(spec: DbQuerySpec, who: UamIdentity): DbQuerySpec {
  if (!spec || typeof spec !== 'object' || spec.table !== PROFILE_TABLE) return spec;

  const mentions = (col: string) => col.trim().replace(/"/g, '').toLowerCase();
  if ((spec.filters || []).some((f) => SERVER_ONLY_COLUMNS.includes(mentions(String(f.column))))
    || (spec.order || []).some((o) => SERVER_ONLY_COLUMNS.includes(mentions(String(o.column))))
    || String(spec.columns || '').split(',').some((c) => mentions(c) === 'password')) {
    throw new AccessDenied('That column is not available.', 400);
  }

  if (spec.action === 'select') return spec;
  if (who.role !== 'admin') throw new AccessDenied('Only an admin can change user profiles.');
  return {
    ...spec,
    rows: spec.rows?.map((r) => strip(r) as Record<string, unknown>),
    values: spec.values ? (strip(spec.values) as Record<string, unknown>) : spec.values,
  };
}

/** Removes server-only columns from what goes back to the browser. */
export function redactResult(spec: DbQuerySpec, result: DbResult): DbResult {
  if (spec?.table !== PROFILE_TABLE || !result?.data) return result;
  const data = Array.isArray(result.data) ? result.data.map((r) => strip(r)) : strip(result.data);
  return { ...result, data };
}

/** The same for the older /api/users answers (rows in the app's own shape). */
export function withoutPasswords<T extends object>(users: T[]): T[] {
  return users.map((u) => {
    const { password: _password, uam_sub: _uamSub, ...rest } = u as Record<string, unknown>;
    return rest as T;
  });
}
