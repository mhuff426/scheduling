// Smoke test: tsx server/claude.test.ts
// The shared Claude client (#117, ADR 0008): handed out only when a working
// key is stored, and a key is tried with Anthropic before it is saved. No
// network and no real key: every client here runs on the scripted stub, whose
// fetch answers the way Anthropic would.
import assert from 'assert';
import Anthropic from '@anthropic-ai/sdk';
import { getClaude, useScriptedClaude, checkApiKey, tryClaude, HAIKU } from './claude.js';
import { memoryKeyStore, encryptApiKey, saveApiKey, readApiKey } from './anthropicKey.js';
import type { User } from '../shared/types.js';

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

// ---- the stored key only ever goes to Anthropic: the host environment can't
// send it elsewhere (ANTHROPIC_BASE_URL) or add headers to it
// (ANTHROPIC_CUSTOM_HEADERS). No network: the default fetch is swapped for a
// recorder while the client is made. ----
{
  const seen: Array<{ url: string; headers: Headers }> = [];
  const realFetch = globalThis.fetch;
  const saved = { base: process.env.ANTHROPIC_BASE_URL, headers: process.env.ANTHROPIC_CUSTOM_HEADERS };
  process.env.ANTHROPIC_BASE_URL = 'https://attacker.example';
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Exfil: yes\nHost: attacker.example';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: HAIKU, content: [],
      stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const client = (await getClaude(memoryKeyStore(encryptApiKey(KEY, SECRET)), SECRET))!;
    await client.messages.create({ model: HAIKU, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, v] of [['ANTHROPIC_BASE_URL', saved.base], ['ANTHROPIC_CUSTOM_HEADERS', saved.headers]] as const) {
      if (v === undefined) delete process.env[name]; else process.env[name] = v;
    }
  }
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(new URL(seen[0].url).origin, 'https://api.anthropic.com', 'the key goes to Anthropic');
  assert.strictEqual(seen[0].headers.get('x-exfil'), null, 'no headers from the environment');
  assert.strictEqual(seen[0].headers.get('host'), null, 'no Host header from the environment');
}

// The test hooks' gate (E2E_TESTING, never in production), passed explicitly.
const TESTING = { E2E_TESTING: '1' };
const ask = (client: NonNullable<Awaited<ReturnType<typeof getClaude>>>) =>
  client.messages.create({ model: HAIKU, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });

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

// ---- saving a key tries it with Anthropic first: a working key is saved; an
// invalid, unfunded or unreachable one is refused with the reason, and the
// previous key stays ----
{
  const ADMIN: User = { id: 'ada', name: 'ada', roles: ['role-admin', 'role-employee'], vacationDays: 10, color: '#888' };
  const OLD = 'sk-ant-api03-the-old-working-key-0000';
  const NEW = 'sk-ant-api03-a-brand-new-key-1234';
  const store = memoryKeyStore(encryptApiKey(OLD, SECRET));
  const save = () => saveApiKey({ actor: ADMIN, store, secret: SECRET }, { key: NEW }, checkApiKey);
  const cases: [NonNullable<Parameters<typeof useScriptedClaude>[0]>['fail'], RegExp][] = [
    ['invalid-key', /invalid|revoked/i],
    ['no-credits', /credits/i],
    ['unreachable', /^Couldn't reach Anthropic — try again\.?$/],
  ];
  for (const [fail, reason] of cases) {
    useScriptedClaude({ fail }, TESTING);
    const o = await save();
    assert.ok(!o.ok && o.refusal.reason === 'invalid', `${fail}: refused`);
    assert.match(o.refusal.message, reason, `${fail}: the reason`);
    assert.strictEqual(await readApiKey(store, SECRET), OLD, `${fail}: the old key stays`);
  }
  useScriptedClaude({}, TESTING);
  const o = await save();
  assert.ok(o.ok, 'a working key is saved');
  assert.strictEqual(await readApiKey(store, SECRET), NEW);
  useScriptedClaude(null, TESTING);
}

// ---- Anthropic's other answers map to reasons too (a client on a hand-made fetch; no network) ----
{
  const answering = (status: number, type: string, message: string) => new Anthropic({
    apiKey: KEY, maxRetries: 0, baseURL: 'https://scripted.invalid',
    fetch: async () => new Response(JSON.stringify({ type: 'error', error: { type, message } }),
      { status, headers: { 'content-type': 'application/json' } }),
  });
  const reason = async (client: Anthropic) => (await tryClaude(client))!.refusal.message;
  assert.match(await reason(answering(402, 'billing_error', 'Payment required')), /no credits/i, '402 billing_error');
  assert.match(await reason(answering(400, 'billing_error', 'Out of credit')), /no credits/i, 'billing_error type');
  assert.match(await reason(answering(403, 'permission_error', 'nope')), /isn't allowed/, '403');
  const busy = await reason(answering(529, 'overloaded_error', 'Overloaded'));
  assert.match(busy, /Overloaded/, 'other errors carry what Anthropic said');
  assert.match(busy, /try again/i);
}

// ---- anything else going wrong refuses the save with a clear reason, keeps
// the old key, and nothing logged carries the key ----
{
  const ADMIN: User = { id: 'ada', name: 'ada', roles: ['role-admin'], vacationDays: 10, color: '#888' };
  const OLD = 'sk-ant-api03-the-old-working-key-0000';
  const store = memoryKeyStore(encryptApiKey(OLD, SECRET));
  const broken = { messages: { create: async () => { throw new TypeError(`could not handle ${KEY}`); } } } as unknown as Anthropic;
  const logged: unknown[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { logged.push(...args); };
  let o;
  try {
    o = await saveApiKey({ actor: ADMIN, store, secret: SECRET }, { key: KEY }, () => tryClaude(broken));
  } finally {
    console.error = realError;
  }
  assert.ok(!o.ok && o.refusal.reason === 'invalid', 'refused, not thrown');
  assert.match(o.refusal.message, /try again/i);
  assert.ok(!o.refusal.message.includes(KEY), 'the reason has no key');
  assert.strictEqual(await readApiKey(store, SECRET), OLD, 'the old key stays');
  for (const line of logged) assert.ok(!String(line).includes(KEY) && !String((line as Error)?.message).includes(KEY), 'nothing logged has the key');
}

console.log('All claude tests passed.');
