import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { sha256 } from '../src/lib/httpCryptoShim.ts';

const nodeSha = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest());

test('sha256 matches Node for the known vectors', () => {
  const abc = Buffer.from(sha256(new TextEncoder().encode('abc'))).toString('hex');
  assert.equal(abc, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual(sha256(new Uint8Array(0)), nodeSha(new Uint8Array(0)));
});

test('sha256 matches Node at block edges and for PKCE-sized codes', () => {
  for (const len of [55, 56, 63, 64, 65, 96, 128, 1000]) {
    const bytes = randomBytes(len);
    assert.deepEqual(sha256(bytes), nodeSha(bytes), `length ${len}`);
  }
});
