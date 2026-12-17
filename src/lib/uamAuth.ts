/**
 * Sign-in through the company Access Portal (UAM) in the browser: OpenID Connect with PKCE (oidc-client-ts).
 *
 * The server tells the browser where UAM is (GET /auth/config), so test and production differ only in the
 * server's .env. Tokens live in sessionStorage (not localStorage); the refresh token renews them quietly.
 * Every /api request carries the access token (authHeaders); if the server still answers 401, the app shows
 * a "sign in again" banner instead of leaving the page, so a half-filled form is never lost.
 */
import './httpCryptoShim'; // PKCE on plain-HTTP addresses (the test server); does nothing on HTTPS
import { UserManager, WebStorageStateStore } from 'oidc-client-ts';

export const CALLBACK_PATH = '/auth/callback';
export const SIGN_IN_NEEDED_EVENT = 'uam-sign-in-needed';

let managerPromise: Promise<UserManager> | null = null;

function getManager(): Promise<UserManager> {
  if (!managerPromise) {
    managerPromise = (async () => {
      const res = await fetch('/auth/config', { cache: 'no-store' });
      const cfg = (await res.json().catch(() => ({}))) as { issuer?: string; clientId?: string };
      if (!res.ok || !cfg.issuer || !cfg.clientId) {
        throw new Error('Sign-in is not set up on this server yet (UAM_ISSUER / UAM_CLIENT_ID).');
      }
      return new UserManager({
        authority: cfg.issuer,
        client_id: cfg.clientId,
        redirect_uri: `${window.location.origin}${CALLBACK_PATH}`,
        post_logout_redirect_uri: `${window.location.origin}/`,
        response_type: 'code',
        scope: 'openid profile email roles offline_access',
        userStore: new WebStorageStateStore({ store: window.sessionStorage }),
        automaticSilentRenew: true,
      });
    })();
    managerPromise.catch(() => {
      managerPromise = null; // try again next time
    });
  }
  return managerPromise;
}

/** A valid access token, renewed with the refresh token when it has expired; null when not signed in. */
export async function getAccessToken(): Promise<string | null> {
  const mgr = await getManager().catch(() => null);
  if (!mgr) return null;
  let user = await mgr.getUser().catch(() => null);
  if (user?.expired) {
    user = await mgr.signinSilent().catch(() => null);
  }
  return user && !user.expired ? user.access_token : null;
}

export async function authHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** The server refused the sign-in (401): let the app ask the person to sign in again. */
export function signInNeeded() {
  window.dispatchEvent(new Event(SIGN_IN_NEEDED_EVENT));
}

/** Go to UAM to sign in, then come back to the page the person was on. */
export async function startSignIn(): Promise<void> {
  const mgr = await getManager();
  const here = window.location.pathname + window.location.search + window.location.hash;
  await mgr.signinRedirect({ state: { returnTo: here.startsWith('/auth/') ? '/' : here } });
}

/** On /auth/callback: finish the sign-in and return where to go next. */
export async function finishSignIn(): Promise<string> {
  const mgr = await getManager();
  const user = await mgr.signinRedirectCallback();
  const returnTo = (user.state as { returnTo?: unknown } | undefined)?.returnTo;
  return typeof returnTo === 'string' && returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
}

export async function isSignedIn(): Promise<boolean> {
  return (await getAccessToken()) !== null;
}

/** Sign out here and at UAM. */
export async function signOut(): Promise<void> {
  const mgr = await getManager().catch(() => null);
  if (!mgr) {
    window.location.assign('/');
    return;
  }
  const user = await mgr.getUser().catch(() => null);
  await mgr.removeUser().catch(() => undefined);
  await mgr
    .signoutRedirect({ id_token_hint: user?.id_token })
    .catch(() => window.location.assign('/'));
}
