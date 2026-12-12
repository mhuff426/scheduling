// Smoke test: tsx server/claude.test.ts
// The shared Claude client (#117, ADR 0008): handed out only when a working
// key is stored, and a key is tried with Anthropic before it is saved. No
// network and no real key: every client here runs on the scripted stub, whose
// fetch answers the way Anthropic would.
import assert from 'assert';
import { getClaude } from './claude.js';
import { memoryKeyStore, encryptApiKey } from './anthropicKey.js';

const SECRET = 'a-server-secret-of-reasonable-length';
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-a1b2';

// ---- no key stored: no client ----
{
  assert.strictEqual(await getClaude(memoryKeyStore(), SECRET), null);
}

// ---- a key that can't be decrypted (APP_SECRET changed or missing): no client ----
{
  const store = memoryKeyStore(encryptApiKey(KEY, 'the-old-secret'));
  assert.strictEqual(await getClaude(store, SECRET), null, 'changed secret');
  assert.strictEqual(await getClaude(store, undefined), null, 'missing secret');
}

// ---- a readable key: a client on that key ----
{
  const client = await getClaude(memoryKeyStore(encryptApiKey(KEY, SECRET)), SECRET);
  assert.ok(client, 'a client');
  assert.strictEqual(client.apiKey, KEY);
}

console.log('All claude tests passed.');
