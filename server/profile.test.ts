import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveProfile, type Sql } from './profile.ts';
import type { UamIdentity } from './uamAuth.ts';

type Row = Record<string, any>;

/** A tiny stand-in for app_users that understands the statements resolveProfile sends. */
function fakeDb(rows: Row[]): { sql: Sql; rows: Row[] } {
  let nextId = 1000;
  const sql: Sql = async (text, params = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    if (t.startsWith('SELECT * FROM app_users WHERE uam_sub = $1')) {
      return { rows: rows.filter((r) => r.uam_sub === params[0]) };
    }
    if (t.startsWith('SELECT id FROM app_users WHERE uam_sub IS NULL')) {
      const names = params[0] as string[];
      return { rows: rows.filter((r) => !r.uam_sub && names.includes(r.username.toLowerCase())) };
    }
    if (t.startsWith('UPDATE app_users SET uam_sub')) {
      const r = rows.find((x) => x.id === params[1] && !x.uam_sub);
      if (r) r.uam_sub = params[0];
      return { rows: r ? [r] : [] };
    }
    if (t.startsWith('INSERT INTO app_users')) {
      if (rows.some((r) => r.username === params[0])) return { rows: [] };
      const r = { id: nextId++, username: params[0], full_name: params[1], role: params[2], uam_sub: params[3], active: true };
      rows.push(r);
      return { rows: [r] };
    }
    if (t.startsWith('UPDATE app_users SET full_name')) {
      const r = rows.find((x) => x.id === params[0])!;
      Object.assign(r, { full_name: params[1], role: params[2], active: true });
      return { rows: [r] };
    }
    throw new Error(`unexpected SQL: ${t}`);
  };
  return { sql, rows };
}

const who = (extra: Partial<UamIdentity> = {}): UamIdentity => ({
  sub: 'sub-1', name: 'Mya Mya', username: 'myamya', employeeNo: 'E1001', email: 'mya@example.com',
  roles: ['seller'], role: 'seller', ...extra,
});

test('links the profile prepared under the UAM username', async () => {
  const db = fakeDb([{ id: 1, username: 'MyaMya', password: 'x', role: 'seller' }]);
  const out = await resolveProfile(who(), db.sql);
  assert.equal(out.linked, 'matched');
  assert.equal(out.profile.id, 1);
  assert.equal(out.profile.password, undefined);
  assert.equal(db.rows[0].uam_sub, 'sub-1');
});

test('links the profile prepared under the Employee No.', async () => {
  const db = fakeDb([{ id: 2, username: 'e1001', role: 'seller' }]);
  assert.equal((await resolveProfile(who(), db.sql)).profile.id, 2);
});

test('does not link by email', async () => {
  const db = fakeDb([{ id: 3, username: 'mya@example.com', role: 'seller' }]);
  const out = await resolveProfile(who(), db.sql);
  assert.equal(out.linked, 'created');
  assert.equal(db.rows[0].uam_sub, undefined);
});

test('links nothing when username and Employee No. match different profiles', async () => {
  const db = fakeDb([{ id: 4, username: 'myamya', role: 'seller' }, { id: 5, username: 'e1001', role: 'seller' }]);
  const out = await resolveProfile(who(), db.sql);
  assert.equal(out.linked, 'created');
  assert.equal(out.profile.username, 'myamya-2');
  assert.ok(db.rows.slice(0, 2).every((r) => !r.uam_sub));
});

test('the linked profile is used next time, with name and role from UAM', async () => {
  const db = fakeDb([{ id: 6, username: 'old-name', uam_sub: 'sub-1', role: 'seller', active: false }]);
  const out = await resolveProfile(who({ name: 'New Name', role: 'supervisor' }), db.sql);
  assert.equal(out.linked, 'existing');
  assert.equal(out.profile.full_name, 'New Name');
  assert.equal(out.profile.role, 'supervisor');
});
