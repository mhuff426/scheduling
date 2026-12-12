// Smoke test: tsx server/claude.test.ts
// The shared Claude client (#117, ADR 0008): handed out only when a working
// key is stored, and a key is tried with Anthropic before it is saved. No
// network and no real key: every client here runs on the scripted stub, whose
// fetch answers the way Anthropic would.
import assert from 'assert';
import Anthropic from '@anthropic-ai/sdk';
import { getClaude, useScriptedClaude } from './claude.js';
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

// The test hooks' gate (E2E_TESTING, never in production), passed explicitly.
const TESTING = { E2E_TESTING: '1' };
const ask = (client: NonNullable<Awaited<ReturnType<typeof getClaude>>>) =>
  client.messages.create({ model: 'claude-haiku-5-5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });

// ---- the scripted stub can't be turned on outside the test hooks, nor in production ----
{
  for (const env of [{}, { E2E_TESTING: '0' }, { E2E_TESTING: '1', NODE_ENV: 'production' }]) {
    assert.throws(() => useScriptedClaude({}, env), /test/i, `refused for ${JSON.stringify(env)}`);
  }
  const client = await getClaude(memoryKeyStore(encryptApiKey(KEY, SECRET)), SECRET);
  assert.ok(client instanceof Anthropic && client.apiKey === KEY, 'still the real client');
}

// ---- switched on, a stored key gets the scripted stub: scripted replies in order, then a stock one, no network ----
{
  useScriptedClaude({ replies: [{ content: [{ type: 'text', text: 'first', citations: null }] }, { stop_reason: 'end_turn' }] }, TESTING);
  const store = memoryKeyStore(encryptApiKey(KEY, SECRET));
  const client = (await getClaude(store, SECRET))!;
  const first = await ask(client);
  assert.deepStrictEqual(first.content, [{ type: 'text', text: 'first', citations: null }]);
  assert.strictEqual((await ask(client)).stop_reason, 'end_turn');
  const stock = await ask(client);
  assert.strictEqual(stock.role, 'assistant');
  // Still nothing without a key.
  assert.strictEqual(await getClaude(memoryKeyStore(), SECRET), null, 'no key, no client');
  // Switched off again, the real client is back.
  useScriptedClaude(null, TESTING);
  assert.ok((await getClaude(store, SECRET)) instanceof Anthropic);
}

console.log('All claude tests passed.');
