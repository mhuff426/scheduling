import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Preference notes (#118): a person writes their scheduling wishes in their
// own words on the Preferences screen; admins read every note on the Admin
// screen. Only the writer and admins can read a note (ADR 0002). A note is
// screened only when an API key is set (#119, below); the seed has none, so
// until then every saved note is Not yet screened. Seed: u-admin, u-bea, u-cy.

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

// Screening (#119): with a key set, a saved note is screened by Claude after
// the save. Under the test hooks every Claude client is the scripted stub
// (POST /api/test/claude), so the verdicts are scripted here and nothing
// touches the network. The bare `request` fixture acts as u-admin.
const KEY = 'sk-ant-api03-e2eScreeningKeyAAAAAAAAAAAAAA-s1s2';
const verdict = (outcome: string, reason = '') =>
  ({ content: [{ type: 'text', text: JSON.stringify({ outcome, reason }) }] });

async function setKeyAndScript(request, replies: object[]) {
  // The key is tried with (stock) Claude before it is saved; script the verdicts after.
  expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
  expect((await request.post('/api/test/claude', { data: { replies } })).ok()).toBeTruthy();
}

// The note's status as its writer gets it, once screening has had its say.
const screenedNote = (ctx, userId: string) => async () =>
  (await (await ctx.get('/api/users')).json()).users.find((u) => u.id === userId).preferenceNote?.status;

test('a saved note is screened: one passes, one is flagged with its reason shown, and admins are told', async ({ page, request, playwright }) => {
  await setKeyAndScript(request, [
    verdict('passed'),
    verdict('rules-out', 'It rules out every weekend.'),
  ]);
  const bea = await signedInAs(playwright, 'u-bea');

  await openTabAs(page, 'u-bea', 'Preferences');
  const section = card(page, /Preference note/);
  await expect(section.getByText(/file a must-off request/)).toBeVisible();
  const box = section.getByRole('textbox', { name: 'Preference note' });
  const status = section.getByTestId('preference-note-status');

  // A note that passes.
  await box.fill('I like early weeks.');
  await section.getByRole('button', { name: 'Save note' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect.poll(screenedNote(bea, 'u-bea')).toBe('passed');
  await page.reload();
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await expect(status).toHaveText('Status: Passed');

  // Edited, it is screened again, and this time flagged, with the reason.
  await box.fill('Never weekends.');
  await section.getByRole('button', { name: 'Save note' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect.poll(screenedNote(bea, 'u-bea')).toBe('flagged');
  await page.reload();
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await expect(status).toContainText('Status: Flagged');
  await expect(section.getByTestId('preference-note-reason')).toHaveText(
    'Rules out a whole kind of shift or day: It rules out every weekend.');

  // The admin is told, and sees the status and reason on the Admin screen.
  const notifications = (await (await request.get('/api/notifications')).json()).notifications;
  expect(notifications.map((n) => n.message)).toContain(
    "Bea's preference note was flagged. Review it under Admin → Preference notes.");
  await openTabAs(page, 'u-admin', 'Admin');
  const row = page.locator('section[data-section="preference-notes"] tr', { hasText: 'Bea' });
  await expect(row).toContainText('Flagged');
  await expect(row).toContainText('It rules out every weekend.');

  // A coworker never gets the note, its status or its reason.
  const cy = await signedInAs(playwright, 'u-cy');
  for (const url of ['/api/state', '/api/tabs/preferences', '/api/tabs/admin', '/api/users', '/api/notifications']) {
    const text = await (await cy.get(url)).text();
    expect(text, url).not.toContain('Never weekends');
    expect(text, url).not.toContain('every weekend');
    expect(text, url).not.toContain('flagged');
  }
  await Promise.all([bea.dispose(), cy.dispose()]);
});

test('with no key set, a saved note stays Not yet screened', async ({ playwright }) => {
  const bea = await signedInAs(playwright, 'u-bea');
  expect((await bea.put('/api/users/u-bea', { data: { preferenceNote: 'Mornings, please.' } })).ok()).toBeTruthy();
  // Give any (wrongly) started screening a moment to land, then check it didn't.
  await new Promise((r) => setTimeout(r, 500));
  expect(await screenedNote(bea, 'u-bea')()).toBe('unscreened');
  await bea.dispose();
});

// Admin review (#120): flagged notes come first on the Admin screen, each
// with Clear flag and Uphold. The writer sees the decision and is told;
// editing the note drops the decision and screens it again.
const notesSection = (page: Page) => page.locator('section[data-section="preference-notes"]');

async function saveNoteAndAwait(ctx, userId: string, text: string, status: string) {
  expect((await ctx.put(`/api/users/${userId}`, { data: { preferenceNote: text } })).ok()).toBeTruthy();
  await expect.poll(screenedNote(ctx, userId)).toBe(status);
}

const messagesFor = async (ctx) => (await (await ctx.get('/api/notifications')).json()).notifications.map((n) => n.message);

test('flag then clear: the note may be used, the writer is told, and editing screens it again', async ({ page, request, playwright }) => {
  await setKeyAndScript(request, [
    verdict('passed'),
    verdict('other-people', 'It asks to work with Bea.'),
    verdict('passed'),
  ]);
  const bea = await signedInAs(playwright, 'u-bea');
  const cy = await signedInAs(playwright, 'u-cy');
  await saveNoteAndAwait(bea, 'u-bea', 'I like early weeks.', 'passed');
  await saveNoteAndAwait(cy, 'u-cy', 'Put me on with Bea.', 'flagged');

  // Only an admin may decide; the writer can't clear their own flag.
  const refused = await cy.put('/api/users/u-cy/preference-note/review', { data: { decision: 'cleared', text: 'Put me on with Bea.' } });
  expect(refused.status()).toBe(403);
  expect((await bea.put('/api/users/u-cy/preference-note/review', { data: { decision: 'upheld', text: 'Put me on with Bea.' } })).status()).toBe(403);

  // Flagged first (Cy comes after Bea in the roster), with the reason and both choices.
  await openTabAs(page, 'u-admin', 'Admin');
  const rows = notesSection(page).locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Cy');
  await expect(rows.first()).toContainText('It asks to work with Bea.');
  await expect(rows.nth(1).getByRole('button')).toHaveCount(0); // a passed note has nothing to review
  await rows.first().getByRole('button', { name: 'Clear flag' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect(rows.first()).toContainText('Flag cleared');

  // The writer is told, without the note's words, and sees the decision.
  const told = await messagesFor(cy);
  expect(told).toContain('An admin cleared the flag on your preference note. It can be used when a schedule is reworked.');
  expect(told.join('\n')).not.toContain('Put me on with Bea');
  await openTabAs(page, 'u-cy', 'Preferences');
  const section = card(page, /Preference note/);
  await expect(section.getByTestId('preference-note-review')).toContainText('An admin cleared the flag');

  // Editing drops the decision; the new words are screened again.
  await section.getByRole('textbox', { name: 'Preference note' }).fill('Early weeks, please.');
  await section.getByRole('button', { name: 'Save note' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect.poll(screenedNote(cy, 'u-cy')).toBe('passed');
  const note = (await (await cy.get('/api/users')).json()).users.find((u) => u.id === 'u-cy').preferenceNote;
  expect(note).toEqual({ text: 'Early weeks, please.', status: 'passed' });

  await Promise.all([bea.dispose(), cy.dispose()]);
});

test('flag then uphold: the note stays unused, the writer is told, and a decision survives a reload', async ({ page, request, playwright }) => {
  await setKeyAndScript(request, [
    verdict('rules-out', 'It rules out every weekend.'),
    verdict('rules-out', 'It still rules out every weekend.'),
  ]);
  const bea = await signedInAs(playwright, 'u-bea');
  await saveNoteAndAwait(bea, 'u-bea', 'Never weekends.', 'flagged');

  await openTabAs(page, 'u-admin', 'Admin');
  const row = notesSection(page).locator('tr', { hasText: 'Bea' });
  await row.getByRole('button', { name: 'Uphold' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect(row).toContainText('Flag upheld');
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(row).toContainText('Flag upheld');

  expect(await messagesFor(bea)).toContain(
    "An admin upheld the flag on your preference note. It isn't used when a schedule is reworked; edit it to have it screened again.");
  await openTabAs(page, 'u-bea', 'Preferences');
  const section = card(page, /Preference note/);
  await expect(section.getByTestId('preference-note-review')).toContainText('An admin upheld the flag');

  // Edited, it is screened again: flagged anew, with no decision yet.
  await section.getByRole('textbox', { name: 'Preference note' }).fill('No weekends at all.');
  await section.getByRole('button', { name: 'Save note' }).click();
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect.poll(async () => (await (await bea.get('/api/users')).json()).users.find((u) => u.id === 'u-bea').preferenceNote?.reason)
    .toBe('It still rules out every weekend.');
  await page.reload();
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await expect(section.getByTestId('preference-note-status')).toContainText('Flagged');
  await expect(section.getByTestId('preference-note-review')).toHaveCount(0);

  await bea.dispose();
});
