// Smoke test: tsx server/anthropicKey.test.ts
// The Anthropic API key store (ADR 0008): encrypted with APP_SECRET, written
// only by admins, and never handed back whole. No DB, no network.
import assert from 'assert';
import { encryptApiKey, decryptApiKey } from './anthropicKey.js';

const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-a1b2';
const SECRET = 'a-server-secret-of-reasonable-length';

// ---- a key encrypted with the secret decrypts with the same secret ----
{
  const stored = encryptApiKey(KEY, SECRET);
  assert.ok(!stored.includes(KEY), 'the stored value is not the plain key');
  assert.ok(!stored.includes('sk-ant-'), 'not even the key prefix shows');
  assert.strictEqual(decryptApiKey(stored, SECRET), KEY);
}

// ---- a changed secret, a tampered value or junk can't be read, and never throws ----
{
  const stored = encryptApiKey(KEY, SECRET);
  assert.strictEqual(decryptApiKey(stored, 'a-different-secret'), null, 'wrong secret');
  assert.strictEqual(decryptApiKey(stored, ''), null, 'missing secret');
  const [v, iv, tag, ct] = stored.split(':');
  const flipped = Buffer.from(ct, 'base64');
  flipped[0] ^= 1;
  assert.strictEqual(decryptApiKey([v, iv, tag, flipped.toString('base64')].join(':'), SECRET), null, 'tampered');
  for (const junk of ['', 'garbage', 'v1:a:b', 'v2:a:b:c', KEY]) {
    assert.strictEqual(decryptApiKey(junk, SECRET), null, `junk ${JSON.stringify(junk)}`);
  }
}

// ---- encrypting twice gives different stored values (random IV) ----
{
  assert.notStrictEqual(encryptApiKey(KEY, SECRET), encryptApiKey(KEY, SECRET));
}

console.log('All anthropicKey tests passed.');
