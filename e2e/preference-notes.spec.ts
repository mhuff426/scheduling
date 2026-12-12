import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Preference notes (#118): a person writes their scheduling wishes in their
// own words on the Preferences screen; admins read every note on the Admin
// screen. Only the writer and admins can read a note (ADR 0002). No screening
// yet: every saved note is Not yet screened. Seed: u-admin, u-bea, u-cy.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', { data: SEED });
  expect(res.ok()).toBeTruthy();
});

const card = (page: Page, name: RegExp) =>
  page.locator('.card', { has: page.getByRole('heading', { name }) });

async function openTabAs(page: Page, userId: string, tab: string) {
  await page.goto('/');
  await page.locator('.user-switch select').selectOption(userId);
  await expect(page.locator('.user-switch select')).toHaveValue(userId);
  await page.locator('.tab', { hasText: tab }).click();
}

const signedInAs = async (playwright, userId: string) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/dev/impersonate', { data: { userId } })).ok()).toBeTruthy();
  return ctx;
};

test('a person writes, edits and clears their note, and an admin reads it with its status', async ({ page }) => {
  await openTabAs(page, 'u-bea', 'Preferences');
  const section = card(page, /Preference note/);
  await expect(section.getByText(/a request, never a guarantee/)).toBeVisible();
  await expect(section.getByText(/read by an AI model/)).toBeVisible();
  await expect(section.getByText(/Only you and admins can see it/)).toBeVisible();

  const box = section.getByRole('textbox', { name: 'Preference note' });
  const save = section.getByRole('button', { name: 'Save note' });
  await expect(section.getByText('No note saved.')).toBeVisible();

  // Too long: a clear message, and nothing to save.
  await box.fill('x'.repeat(2001));
  await expect(section.getByText(/at most 2,000 characters \(this one has 2,001\)/)).toBeVisible();
  await expect(save).toBeDisabled();

  await box.fill('I like early weeks, and Fridays off when possible.');
  await save.click();
  await expect(section.getByText('Not yet screened')).toBeVisible();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await page.reload();
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await expect(box).toHaveValue('I like early weeks, and Fridays off when possible.');
  await expect(section.getByText('Not yet screened')).toBeVisible();

  // Edit it.
  await box.fill('Mornings, please.');
  await save.click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);

  // The admin reads it in the Admin screen's Preference notes section.
  await openTabAs(page, 'u-admin', 'Admin');
  const notes = page.locator('section[data-section="preference-notes"]');
  await expect(notes.getByRole('heading', { name: /Preference notes/ })).toBeVisible();
  const bea = notes.locator('tr', { hasText: 'Bea' });
  await expect(bea).toContainText('Mornings, please.');
  await expect(bea).toContainText('Not yet screened');
  await expect(notes.locator('tbody tr')).toHaveCount(1); // only people with a note

  // Whitespace only clears it, and the admin's list empties.
  await openTabAs(page, 'u-bea', 'Preferences');
  await box.fill('   \n  ');
  await save.click();
  await expect(section.getByText('No note saved.')).toBeVisible();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await openTabAs(page, 'u-admin', 'Admin');
  await expect(notes.getByText('No one has written a preference note yet.')).toBeVisible();
});

test('the server refuses a note over 2,000 characters', async ({ playwright }) => {
  const bea = await signedInAs(playwright, 'u-bea');
  const res = await bea.put('/api/users/u-bea', { data: { preferenceNote: 'y'.repeat(2001) } });
  expect(res.status()).toBe(400);
  expect((await res.json()).error).toBe('A preference note can be at most 2,000 characters (this one has 2,001).');
  await bea.dispose();
});

test("no payload sent to an employee carries a coworker's note", async ({ playwright }) => {
  const bea = await signedInAs(playwright, 'u-bea');
  expect((await bea.put('/api/users/u-bea', { data: { preferenceNote: 'bea-secret-note' } })).ok()).toBeTruthy();

  const cy = await signedInAs(playwright, 'u-cy');
  for (const url of ['/api/state', '/api/tabs/schedule', '/api/tabs/preferences', '/api/tabs/trades', '/api/tabs/admin',
    '/api/users', '/api/notifications', '/api/auth/me']) {
    const text = await (await cy.get(url)).text();
    expect(text, url).not.toContain('bea-secret-note');
  }
  // The writer reads their own; an admin reads everyone's.
  const mine = await (await bea.get('/api/users')).json();
  expect(mine.users.find((u) => u.id === 'u-bea').preferenceNote).toEqual({ text: 'bea-secret-note', status: 'unscreened' });
  const admin = await signedInAs(playwright, 'u-admin');
  const all = await (await admin.get('/api/users')).json();
  expect(all.users.find((u) => u.id === 'u-bea').preferenceNote.text).toBe('bea-secret-note');

  await Promise.all([bea.dispose(), cy.dispose(), admin.dispose()]);
});
