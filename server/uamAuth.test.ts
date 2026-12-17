import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { highestRole, setUamKeysForTests, verifyUamToken, UamAuthError } from './uamAuth.ts';

const ISSUER = 'http://uam.test';
const CLIENT = 'activation-form';
let key: CryptoKey;
let otherKey: CryptoKey;

before(async () => {
  process.env.UAM_ISSUER = ISSUER;
  process.env.UAM_CLIENT_ID = CLIENT;
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  setUamKeysForTests(createLocalJWKSet({ keys: [jwk] }));
});

after(() => setUamKeysForTests(null));

function token(claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: number | string; signWith?: CryptoKey } = {}) {
  return new SignJWT({ name: 'Test Person', preferred_username: 'tperson', roles: ['seller'], ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setSubject('user-1')
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? CLIENT)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.signWith ?? key);
}

async function rejects401(t: Promise<string>) {
  await assert.rejects(verifyUamToken(await t), (e: unknown) => e instanceof UamAuthError && e.status === 401);
}

test('a good token gives the person and their highest role', async () => {
  const who = await verifyUamToken(await token({ roles: ['seller', 'supervisor'], employee_no: 'E100', email: 'A@B.COM' }));
  assert.equal(who.sub, 'user-1');
  assert.equal(who.username, 'tperson');
  assert.equal(who.employeeNo, 'E100');
  assert.equal(who.email, 'a@b.com');
  assert.equal(who.role, 'supervisor');
});

test('wrong issuer is rejected', () => rejects401(token({}, { iss: 'http://elsewhere' })));
test('token for another app is rejected', () => rejects401(token({}, { aud: 'project-hub' })));
test('expired token is rejected', () => rejects401(token({}, { exp: Math.floor(Date.now() / 1000) - 3600 })));
test('token signed with another key is rejected', () => rejects401(token({}, { signWith: otherKey })));
test('garbage is rejected', async () => {
  await assert.rejects(verifyUamToken('not.a.token'), (e: unknown) => e instanceof UamAuthError && e.status === 401);
});

test('no role in this app gives role null', async () => {
  const who = await verifyUamToken(await token({ roles: ['some_other_app_role'] }));
  assert.equal(who.role, null);
});

test('highestRole picks admin over everything and ignores case', () => {
  assert.equal(highestRole(['Seller', 'ADMIN']), 'admin');
  assert.equal(highestRole(['brand_manager', 'manager']), 'brand_manager');
  assert.equal(highestRole(undefined), null);
});
