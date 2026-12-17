/**
 * Who is using the app: signs in through the Access Portal (UAM) and loads the person's profile from the
 * server (GET /api/me), which links it to their UAM account at the first sign-in.
 *
 * Offline (a seller in the field with no signal): the last profile saved on this device is used so records
 * can still be filled in; they wait in the device's queue and are sent once the person is online and signed in.
 */
import { CALLBACK_PATH, finishSignIn, getAccessToken, startSignIn } from '../lib/uamAuth';
import { mapRowToUser } from './UserManager';
import { getActiveSessionUser, saveActiveSessionUser } from './dataService';
import type { UserAccount } from '../types';

export type SignInResult =
  | { kind: 'signed-in'; user: UserAccount }
  | { kind: 'offline'; user: UserAccount }
  | { kind: 'redirecting' }
  | { kind: 'no-access'; message: string }
  | { kind: 'error'; message: string };

const NO_ACCESS = 'You have no access to Activation Form. Ask IT to give you a role in the Access Portal.';
const STARTED_KEY = 'uam-sign-in-started'; // when we last sent the browser to UAM (stops a redirect loop)

function startedRecently(): boolean {
  return Date.now() - Number(sessionStorage.getItem(STARTED_KEY) || 0) < 60_000;
}

async function goSignIn(): Promise<SignInResult> {
  if (startedRecently()) {
    sessionStorage.removeItem(STARTED_KEY);
    return { kind: 'error', message: 'Signing in did not work. Please try again, or ask IT if it keeps happening.' };
  }
  sessionStorage.setItem(STARTED_KEY, String(Date.now()));
  await startSignIn();
  return { kind: 'redirecting' };
}

function offlineFallback(): SignInResult | null {
  const cached = getActiveSessionUser();
  return cached ? { kind: 'offline', user: cached } : null;
}

export async function loadSignedInUser(): Promise<SignInResult> {
  if (window.location.pathname === CALLBACK_PATH) {
    try {
      const next = await finishSignIn();
      window.history.replaceState(null, '', next);
    } catch (err) {
      window.history.replaceState(null, '', '/');
      const e = err as { error?: string; error_description?: string; message?: string };
      if (e?.error === 'access_denied') return { kind: 'no-access', message: e.error_description || NO_ACCESS };
      return { kind: 'error', message: `Sign-in did not finish (${e?.error_description || e?.message || 'unknown error'}). Please try again.` };
    }
  }

  let token: string | null;
  try {
    token = await getAccessToken();
  } catch {
    token = null;
  }
  if (!token) {
    if (!navigator.onLine) return offlineFallback() ?? { kind: 'error', message: 'You are offline. Connect to the internet to sign in.' };
    try {
      return await goSignIn();
    } catch (err) {
      return { kind: 'error', message: err instanceof Error ? err.message : 'Sign-in is not available right now.' };
    }
  }

  let res: Response;
  try {
    res = await fetch('/api/me', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
  } catch {
    return offlineFallback() ?? { kind: 'error', message: 'Cannot reach the server. Check your connection and try again.' };
  }
  const body = (await res.json().catch(() => ({}))) as { profile?: Record<string, any>; error?: string };
  if (res.status === 401) return goSignIn();
  if (res.status === 403) return { kind: 'no-access', message: body.error || NO_ACCESS };
  if (!res.ok || !body.profile) {
    return { kind: 'error', message: body.error || `Could not load your profile (HTTP ${res.status}). Please try again.` };
  }

  sessionStorage.removeItem(STARTED_KEY);
  const user = mapRowToUser(body.profile);
  saveActiveSessionUser(user);
  return { kind: 'signed-in', user };
}
