import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccessDenied, authorizeQuery, redactResult, withoutPasswords } from './dbAccess.ts';
import type { UamIdentity } from './uamAuth.ts';
import type { DbQuerySpec } from '../src/lib/dbClient.ts';

const person = (role: UamIdentity['role']): UamIdentity => ({ sub: 's', name: 'n', username: 'u', roles: [], role });
const seller = person('seller');
const admin = person('admin');
const q = (spec: Partial<DbQuerySpec>) => ({ table: 'app_users', action: 'select', ...spec }) as DbQuerySpec;

function denied(fn: () => unknown, status: number) {
  assert.throws(fn, (e: unknown) => e instanceof AccessDenied && e.status === status);
}

test('anyone signed in may read profiles', () => {
  assert.doesNotThrow(() => authorizeQuery(q({ columns: 'id,username,full_name' }), seller));
});

test('nobody may filter, order or select on passwords or the UAM link', () => {
  denied(() => authorizeQuery(q({ filters: [{ column: 'password', op: 'eq', value: 'x' }] } as any), admin), 400);
  denied(() => authorizeQuery(q({ filters: [{ column: '"UAM_SUB"', op: 'eq', value: 'x' }] } as any), admin), 400);
  denied(() => authorizeQuery(q({ order: [{ column: 'password' }] } as any), admin), 400);
  denied(() => authorizeQuery(q({ columns: 'id, password' }), admin), 400);
});

test('only an admin may change profiles', () => {
  for (const action of ['insert', 'update', 'upsert', 'delete']) {
    denied(() => authorizeQuery(q({ action } as any), seller), 403);
  }
  assert.doesNotThrow(() => authorizeQuery(q({ action: 'update', values: { full_name: 'x' } } as any), admin));
});

test('an admin cannot write passwords or the UAM link', () => {
  const out = authorizeQuery(q({ action: 'upsert', rows: [{ username: 'a', password: 'p', uam_sub: 'z' }] } as any), admin) as any;
  assert.deepEqual(out.rows, [{ username: 'a' }]);
  const out2 = authorizeQuery(q({ action: 'update', values: { full_name: 'b', password: 'p' } } as any), admin) as any;
  assert.deepEqual(out2.values, { full_name: 'b' });
});

test('other tables pass through unchanged', () => {
  const spec = { table: 'activation_records', action: 'delete' } as DbQuerySpec;
  assert.equal(authorizeQuery(spec, seller), spec);
});

test('passwords and the UAM link never go back to the browser', () => {
  const res = redactResult(q({}), { data: [{ username: 'a', password: 'p', uam_sub: 'z' }], error: null } as any) as any;
  assert.deepEqual(res.data, [{ username: 'a' }]);
  assert.deepEqual(withoutPasswords([{ username: 'a', password: 'p', uam_sub: 'z' }]), [{ username: 'a' }]);
});
