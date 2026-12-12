// Smoke test: tsx server/anthropicKey.test.ts
// The Anthropic API key store (ADR 0008): encrypted with APP_SECRET, written
// only by admins, and never handed back whole. No DB, no network.
import assert from 'assert';
import {
  encryptApiKey, decryptApiKey, memoryKeyStore, apiKeyStatus, saveApiKey, clearApiKey, readApiKey,
  type ApiKeyStore,
} from './anthropicKey.js';
import { refuse, type Outcome } from './outcome.js';
import type { User } from '../shared/types.js';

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

// ---- the commands, against an in-memory key store ----
const mkUser = (id: string, roles: string[]): User => ({ id, name: id, roles, vacationDays: 10, color: '#888' });
const ADMIN = mkUser('ada', ['role-admin', 'role-employee']);
const EMPLOYEE = mkUser('bea', ['role-employee']);
// The secret defaults to SECRET only when left out; an explicit undefined means "APP_SECRET unset".
const ctx = (actor: User, store: ApiKeyStore, ...secret: [string | undefined] | []) =>
  ({ actor, store, secret: secret.length ? secret[0] : SECRET });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}

// ---- an admin saves a key: the status shows only its last four characters ----
{
  const store = memoryKeyStore();
  assert.deepStrictEqual(value(await apiKeyStatus(ctx(ADMIN, store))), { state: 'none' });
  const saved = value(await saveApiKey(ctx(ADMIN, store), { key: KEY }));
  assert.deepStrictEqual(saved, { state: 'set', last4: 'a1b2' });
  assert.deepStrictEqual(value(await apiKeyStatus(ctx(ADMIN, store))), { state: 'set', last4: 'a1b2' });
  const stored = await store.read();
  assert.ok(stored && !stored.includes(KEY), 'the store holds ciphertext, not the key');
  assert.strictEqual(await readApiKey(store, SECRET), KEY, 'the server can read it back');
}

// ---- an admin replaces the key, then clears it ----
{
  const store = memoryKeyStore();
  value(await saveApiKey(ctx(ADMIN, store), { key: KEY }));
  const other = 'sk-ant-api03-zyxwvutsrqponmlkjihgfedcba9876543210-z9y8';
  assert.deepStrictEqual(value(await saveApiKey(ctx(ADMIN, store), { key: other })), { state: 'set', last4: 'z9y8' });
  assert.strictEqual(await readApiKey(store, SECRET), other);
  assert.deepStrictEqual(value(await clearApiKey(ctx(ADMIN, store))), { state: 'none' });
  assert.strictEqual(await store.read(), null, 'nothing left stored');
  assert.strictEqual(await readApiKey(store, SECRET), null);
}

// ---- someone without the capability is refused on every key command, and nothing changes ----
{
  const before = encryptApiKey(KEY, SECRET);
  const store = memoryKeyStore(before);
  const refusals = [
    await apiKeyStatus(ctx(EMPLOYEE, store)),
    await saveApiKey(ctx(EMPLOYEE, store), { key: 'sk-ant-api03-intruder-key-0000' }),
    await clearApiKey(ctx(EMPLOYEE, store)),
  ];
  for (const o of refusals) {
    assert.ok(!o.ok && o.refusal.reason === 'forbidden', 'forbidden');
  }
  assert.strictEqual(await store.read(), before, 'the stored key is untouched');
}

// ---- a blank or malformed key is refused with a clear message, and nothing is stored ----
{
  const store = memoryKeyStore();
  const cases: [unknown, RegExp][] = [
    [undefined, /enter/i], ['', /enter/i], ['   ', /enter/i], [42, /enter/i],
    ['not-a-key', /sk-ant-/], ['sk-live-abcdefghijklmnop', /sk-ant-/],
    ['sk-ant-', /sk-ant-/], ['sk-ant-has spaces inside it', /sk-ant-/],
  ];
  for (const [key, message] of cases) {
    const o = await saveApiKey(ctx(ADMIN, store), { key });
    assert.ok(!o.ok && o.refusal.reason === 'invalid', `refused: ${JSON.stringify(key)}`);
    assert.match(o.refusal.message, message, `message for ${JSON.stringify(key)}`);
  }
  assert.strictEqual(await store.read(), null, 'nothing stored');
  // Whitespace around a pasted key is trimmed, not refused.
  assert.deepStrictEqual(value(await saveApiKey(ctx(ADMIN, store), { key: `  ${KEY}\n` })), { state: 'set', last4: 'a1b2' });
  assert.strictEqual(await readApiKey(store, SECRET), KEY);
}

// ---- a key that can't be read with the current APP_SECRET shows as unreadable, and the app acts as if no key were set ----
{
  const store = memoryKeyStore(encryptApiKey(KEY, 'the-old-secret'));
  assert.deepStrictEqual(value(await apiKeyStatus(ctx(ADMIN, store, SECRET))), { state: 'unreadable' });
  assert.deepStrictEqual(value(await apiKeyStatus(ctx(ADMIN, store, undefined))), { state: 'unreadable' }, 'secret missing');
  assert.strictEqual(await readApiKey(store, SECRET), null);
  // Entering the key again under the current secret fixes it.
  value(await saveApiKey(ctx(ADMIN, store, SECRET), { key: KEY }));
  assert.strictEqual(await readApiKey(store, SECRET), KEY);
}

// ---- without APP_SECRET a key can't be saved (it couldn't be encrypted) ----
{
  for (const secret of [undefined, '']) {
    const store = memoryKeyStore();
    const o = await saveApiKey(ctx(ADMIN, store, secret), { key: KEY });
    assert.ok(!o.ok && o.refusal.reason === 'invalid', 'refused');
    assert.match(o.refusal.message, /APP_SECRET/);
    assert.strictEqual(await store.read(), null, 'nothing stored');
  }
}

// ---- a key check (the seam #117 fills with a test call) can refuse a key; the old key stays ----
{
  const before = encryptApiKey(KEY, SECRET);
  const store = memoryKeyStore(before);
  const seen: string[] = [];
  const refusing = async (key: string) => { seen.push(key); return refuse('invalid', 'This key has no credits.'); };
  const o = await saveApiKey(ctx(ADMIN, store), { key: '  sk-ant-api03-unfunded-key-9999 ' }, refusing);
  assert.ok(!o.ok && o.refusal.reason === 'invalid', 'refused');
  assert.strictEqual(o.refusal.message, 'This key has no credits.');
  assert.deepStrictEqual(seen, ['sk-ant-api03-unfunded-key-9999'], 'the check sees the trimmed key');
  assert.strictEqual(await store.read(), before, 'the old key is kept');
  // A passing check lets the key through; a malformed key never reaches the check.
  const passing = async (key: string) => { seen.push(key); return null; };
  assert.deepStrictEqual(value(await saveApiKey(ctx(ADMIN, store), { key: 'sk-ant-api03-funded-key-7777' }, passing)), { state: 'set', last4: '7777' });
  await saveApiKey(ctx(ADMIN, store), { key: 'nope' }, passing);
  assert.strictEqual(seen.length, 2, 'malformed key not checked');
}

console.log('All anthropicKey tests passed.');
