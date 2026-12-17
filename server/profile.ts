/**
 * The signed-in person's profile in this app (app_users): the app's own data about them (route, region,
 * branch, supervisor and manager), linked to their UAM account by UAM's account ID (uam_sub).
 *
 * At each sign-in:
 *  1. the profile already linked to this UAM account, else
 *  2. the one unlinked profile whose username is the person's UAM username or Employee No. (so an admin can
 *     prepare a profile, or rename an existing one, before the person's first sign-in), linked now. Not by
 *     email (UAM doesn't say it was checked), and nothing is linked when the two match different profiles, else
 *  3. a new profile (no route or region yet: an admin fills them in under Users).
 * The role and name always come from UAM, so access is managed in one place.
 */
import type { UamIdentity } from './uamAuth.ts';

export type Sql = (text: string, params?: unknown[]) => Promise<{ rows: Record<string, any>[] }>;

export interface ProfileResult {
  profile: Record<string, any>; // app_users row without password / uam_sub
  linked: 'existing' | 'matched' | 'created';
}

function publicRow(row: Record<string, any>) {
  const { password: _p, uam_sub: _s, ...rest } = row;
  return rest;
}

export async function resolveProfile(who: UamIdentity, sql: Sql): Promise<ProfileResult> {
  if (!who.role) throw new Error('No role in this app');

  let linked: ProfileResult['linked'] = 'existing';
  let row = (await sql('SELECT * FROM app_users WHERE uam_sub = $1', [who.sub])).rows[0];

  if (!row) {
    const names = [...new Set([who.username, who.employeeNo]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.toLowerCase()))];
    const candidates = (await sql(
      'SELECT id FROM app_users WHERE uam_sub IS NULL AND lower(username) = ANY($1::text[])',
      [names]
    )).rows;
    if (candidates.length === 1) {
      row = (await sql(
        `UPDATE app_users SET uam_sub = $1, updated_at = NOW()
          WHERE id = $2 AND uam_sub IS NULL
          RETURNING *`,
        [who.sub, candidates[0].id]
      )).rows[0];
    }
    if (row) linked = 'matched';
  }

  if (!row) {
    // A new profile: the UAM username, or the username with a number if a linked profile already has it.
    const base = who.username.toLowerCase();
    for (let n = 1; !row && n <= 50; n++) {
      const username = n === 1 ? base : `${base}-${n}`;
      row = (await sql(
        `INSERT INTO app_users (username, full_name, role, route_code, region_scope, uam_sub, active)
         VALUES ($1, $2, $3, '', '', $4, TRUE)
         ON CONFLICT (username) DO NOTHING
         RETURNING *`,
        [username, who.name, who.role, who.sub]
      )).rows[0];
    }
    if (!row) throw new Error('Could not create a profile');
    linked = 'created';
  }

  // Name and role always follow UAM; signing in through UAM means access was given there.
  row = (await sql(
    `UPDATE app_users SET full_name = $2, role = $3, active = TRUE, updated_at = NOW()
      WHERE id = $1 RETURNING *`,
    [row.id, who.name, who.role]
  )).rows[0];

  return { profile: publicRow(row), linked };
}
