import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import mysql from 'mysql2/promise';

// The Anthropic API key (#116, ADR 0008): an admin saves, replaces and clears
// it on the Admin screen. It is stored encrypted in `app_secrets`, outside the
// app's data, so no state or tab payload carries it, and the screen only ever
// shows its last four characters. The e2e server runs with a fixed APP_SECRET
// (playwright.config.cjs); the reset clears any stored key.
//
// Under E2E_TESTING a request with NO sid cookie acts as the first admin, so
// the bare `request` fixture is u-admin.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';
const KEY = 'sk-ant-api03-e2eFirstKeyAAAAAAAAAAAAAAAA-a1b2';
const OTHER = 'sk-ant-api03-e2eSecondKeyBBBBBBBBBBBBBBBB-z9y8';

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', { data: SEED });
  expect(res.ok()).toBeTruthy();
});

// The e2e database, read directly to see what is really stored.
async function storedKeyRow(): Promise<string | null> {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || 'shiftly', database: 'ShiftlyE2E0',
  });
  try {
    const [rows] = await conn.query('SELECT `value` FROM `app_secrets` WHERE `name` = ?', ['anthropic_api_key']);
    return (rows as Array<{ value: string }>)[0]?.value ?? null;
  } finally {
    await conn.end();
  }
}

async function writeKeyRow(value: string) {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || 'shiftly', database: 'ShiftlyE2E0',
  });
  try {
    await conn.query('INSERT INTO `app_secrets` (`name`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
      ['anthropic_api_key', value]);
  } finally {
    await conn.end();
  }
}

const signedInAs = async (playwright, userId: string) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/dev/impersonate', { data: { userId } })).ok()).toBeTruthy();
  return ctx;
};

const keySection = (page: Page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Anthropic API key/ }) });

async function gotoKeySection(page: Page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(keySection(page)).toBeVisible();
  return keySection(page);
}

test('an admin saves, replaces and clears the key, and only its last four characters show', async ({ page }) => {
  const section = await gotoKeySection(page);
  const input = section.getByLabel('API key');

  // How to get a key sits next to the field.
  await section.getByText('How do I get a key?').click();
  await expect(section.getByText('console.anthropic.com')).toBeVisible();

  // Save.
  await input.fill(KEY);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByText('Key set, ends …a1b2')).toBeVisible();
  await expect(section.getByLabel('API key')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(KEY);
  const stored = await storedKeyRow();
  expect(stored).toBeTruthy();
  expect(stored).not.toContain(KEY);
  expect(stored).not.toContain('sk-ant-');

  // It survives a reload: the status comes from the server.
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(section.getByText('Key set, ends …a1b2')).toBeVisible();

  // Replace.
  await section.getByRole('button', { name: 'Replace' }).click();
  await section.getByLabel('API key').fill(OTHER);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByText('Key set, ends …z9y8')).toBeVisible();
  expect(await storedKeyRow()).not.toBe(stored);

  // Clear.
  page.once('dialog', (d) => d.accept());
  await section.getByRole('button', { name: 'Clear' }).click();
  await expect(section.getByLabel('API key')).toBeVisible();
  await expect(section.getByText(/Key set/)).toHaveCount(0);
  expect(await storedKeyRow()).toBeNull();
});

test('a blank or malformed key is refused with a clear message', async ({ page }) => {
  const section = await gotoKeySection(page);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('alert')).toContainText('Enter an Anthropic API key');

  await section.getByLabel('API key').fill('sk-live-not-anthropic');
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('alert')).toContainText('sk-ant-');
  expect(await storedKeyRow()).toBeNull();
});

test('a key the server can no longer read asks to be entered again, and nothing breaks', async ({ page, request }) => {
  // A key stored under some other APP_SECRET.
  await writeKeyRow('v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA');
  expect(await (await request.get('/api/anthropic-key')).json()).toEqual({ state: 'unreadable' });
  expect((await request.get('/api/state')).ok()).toBeTruthy();

  const section = await gotoKeySection(page);
  await expect(section.getByText(/Enter the key again/)).toBeVisible();
  await section.getByLabel('API key').fill(KEY);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByText('Key set, ends …a1b2')).toBeVisible();
});

test('an employee gets 403 on every key route and never sees the section', async ({ page, playwright, request }) => {
  expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
  const before = await storedKeyRow();

  const bea = await signedInAs(playwright, 'u-bea');
  expect((await bea.get('/api/anthropic-key')).status()).toBe(403);
  expect((await bea.put('/api/anthropic-key', { data: { key: OTHER } })).status()).toBe(403);
  expect((await bea.delete('/api/anthropic-key')).status()).toBe(403);
  await bea.dispose();
  expect(await storedKeyRow()).toBe(before);

  await page.goto('/');
  await page.locator('.user-switch select').selectOption('u-bea');
  await expect(page.locator('.user-switch select')).toHaveValue('u-bea');
  await expect(page.locator('.tab', { hasText: 'Admin' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Anthropic API key/ })).toHaveCount(0);
});

test('nobody signed in gets 401 on every key route, as on every other command', async ({ playwright }) => {
  const nobody = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Cookie: 'sid=logged-out' } });
  for (const res of [
    await nobody.get('/api/anthropic-key'),
    await nobody.put('/api/anthropic-key', { data: { key: KEY } }),
    await nobody.delete('/api/anthropic-key'),
  ]) {
    expect(res.status()).toBe(401);
    expect(await res.json()).toEqual({ error: 'Please log in.', code: 'unauthenticated' });
  }
  await nobody.dispose();
  expect(await storedKeyRow()).toBeNull();
});

test('no state or tab payload, for an admin or an employee, carries the key or its ciphertext', async ({ playwright, request }) => {
  expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
  const stored = (await storedKeyRow())!;
  const [, iv, tag, ct] = stored.split(':');
  const secretBits = [KEY, KEY.slice(0, 20), stored, iv, tag, ct];

  const admin = await signedInAs(playwright, 'u-admin');
  const bea = await signedInAs(playwright, 'u-bea');
  const bodies: string[] = [];
  bodies.push(await (await admin.get('/api/state')).text());
  for (const ctx of [admin, bea]) {
    for (const tab of ['schedule', 'preferences', 'trades', 'admin']) bodies.push(await (await ctx.get(`/api/tabs/${tab}`)).text());
    bodies.push(await (await ctx.get('/api/users')).text());
    bodies.push(await (await ctx.get('/api/auth/me')).text());
  }
  // The key's own route says only that it is set.
  bodies.push(await (await admin.get('/api/anthropic-key')).text());
  for (const body of bodies) {
    for (const bit of secretBits) expect(body).not.toContain(bit);
  }
  await admin.dispose();
  await bea.dispose();
});

// #117: saving a key first tries it with Anthropic. Under the test hooks every
// Claude client is the scripted stub (POST /api/test/claude scripts it; each
// reset puts back the stock script, which accepts any key), so nothing here
// touches the network or needs a real key.
const scriptClaude = async (request, script: object) =>
  expect((await request.post('/api/test/claude', { data: script })).ok()).toBeTruthy();

test('a key Anthropic refuses is not saved: the reason shows and the previous key stays', async ({ page, request }) => {
  const section = await gotoKeySection(page);
  await section.getByLabel('API key').fill(KEY);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByText('Key set, ends …a1b2')).toBeVisible();
  const before = await storedKeyRow();

  // Replacing it with a key Anthropic calls invalid is refused, with the reason.
  await scriptClaude(request, { fail: 'invalid-key' });
  await section.getByRole('button', { name: 'Replace' }).click();
  await section.getByLabel('API key').fill(OTHER);
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('alert')).toContainText(/invalid or has been revoked/);
  expect(await storedKeyRow()).toBe(before);

  // An unfunded key, and Anthropic out of reach, are refused the same way.
  await scriptClaude(request, { fail: 'no-credits' });
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('alert')).toContainText('no credits');
  await scriptClaude(request, { fail: 'unreachable' });
  await section.getByRole('button', { name: 'Save' }).click();
  await expect(section.getByRole('alert')).toContainText("Couldn't reach Anthropic — try again");
  expect(await storedKeyRow()).toBe(before);

  // The old key is still the one set, after a reload too.
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(section.getByText('Key set, ends …a1b2')).toBeVisible();

  // Once Anthropic accepts it, the replacement saves.
  await scriptClaude(request, {});
  const res = await request.put('/api/anthropic-key', { data: { key: OTHER } });
  expect(await res.json()).toEqual({ state: 'set', last4: 'z9y8' });
});
