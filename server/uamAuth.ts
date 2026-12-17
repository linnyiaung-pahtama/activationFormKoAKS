/**
 * Sign-in through the company Access Portal (UAM, OpenID Connect).
 *
 * The browser signs in at UAM (PKCE) and sends the access token with every /api request
 * (Authorization: Bearer ...). This module checks that token: RS256 signature with UAM's public keys,
 * issuer, audience (our client ID) and expiry, and reads who the person is and their role in this app.
 *
 * Settings (server .env):
 *   UAM_ISSUER     e.g. http://52.77.202.222:8110 (test) or https://uam.pahtama.com (production), no trailing slash
 *   UAM_CLIENT_ID  the client ID UAM gave this app (the token's audience)
 */
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

/** The app's roles, highest first: someone with several roles in UAM gets the highest. */
export const ROLE_ORDER = ['admin', 'nsm', 'brand_manager', 'manager', 'supervisor', 'seller'] as const;
export type AppRole = (typeof ROLE_ORDER)[number];

export interface UamIdentity {
  sub: string; // UAM account ID: the key that links a person to their profile here
  name: string;
  username: string; // UAM username (can change: only used to find an unlinked profile once)
  email?: string;
  employeeNo?: string;
  roles: string[];
  role: AppRole | null; // highest of this app's roles, or null when none
}

export class UamAuthError extends Error {
  readonly status: 401 | 403 | 503;
  constructor(message: string, status: 401 | 403 | 503) {
    super(message);
    this.status = status;
  }
}

let keySource: JWTVerifyGetKey | null = null;
let keySourceFor = '';

function settings() {
  const issuer = (process.env.UAM_ISSUER || '').trim().replace(/\/+$/, '');
  const clientId = (process.env.UAM_CLIENT_ID || '').trim();
  return { issuer, clientId };
}

export function uamConfigured(): boolean {
  const { issuer, clientId } = settings();
  return Boolean(issuer && clientId);
}

function keys(issuer: string): JWTVerifyGetKey {
  if (!keySource || keySourceFor !== issuer) {
    keySource = createRemoteJWKSet(new URL(`${issuer}/oauth/jwks`)); // cached and refreshed by jose
    keySourceFor = issuer;
  }
  return keySource;
}

/** Tests only: verify with this key set instead of fetching UAM's. */
export function setUamKeysForTests(source: JWTVerifyGetKey | null) {
  keySource = source;
  keySourceFor = source ? settings().issuer : '';
}

export function highestRole(roles: unknown): AppRole | null {
  const held = new Set(Array.isArray(roles) ? roles.map((r) => String(r).trim().toLowerCase()) : []);
  return ROLE_ORDER.find((r) => held.has(r)) ?? null;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function identityFrom(payload: JWTPayload): UamIdentity {
  const roles = Array.isArray(payload.roles) ? payload.roles.map(String) : [];
  const username = text(payload.preferred_username) || String(payload.sub);
  return {
    sub: String(payload.sub),
    name: text(payload.name) || username,
    username,
    email: text(payload.email)?.toLowerCase(),
    employeeNo: text(payload.employee_no),
    roles,
    role: highestRole(roles),
  };
}

export async function verifyUamToken(token: string): Promise<UamIdentity> {
  const { issuer, clientId } = settings();
  if (!issuer || !clientId) throw new UamAuthError('Sign-in is not set up on this server (UAM_ISSUER / UAM_CLIENT_ID).', 503);
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keys(issuer), {
      issuer,
      audience: clientId,
      algorithms: ['RS256'],
      clockTolerance: 60,
    }));
  } catch {
    throw new UamAuthError('Your sign-in has expired or is not valid. Please sign in again.', 401);
  }
  if (!payload.sub) throw new UamAuthError('Your sign-in has expired or is not valid. Please sign in again.', 401);
  return identityFrom(payload);
}

export type UamRequest = Request & { uam?: UamIdentity };

/** Express middleware: a valid UAM access token with a role in this app, or 401/403. */
export async function requireUam(req: UamRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    res.status(401).json({ error: 'Please sign in.', data: null });
    return;
  }
  try {
    const who = await verifyUamToken(match[1].trim());
    if (!who.role) {
      res.status(403).json({ error: 'You have no role in Activation Form. Ask IT for access in the Access Portal.', data: null });
      return;
    }
    req.uam = who;
    next();
  } catch (err) {
    const status = err instanceof UamAuthError ? err.status : 401;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Please sign in.', data: null });
  }
}
