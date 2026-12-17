import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Outside shift types (#144, ADR 0010) against the isolated, seeded database
// (reset before each test, with a two-week cadence anchored today so the
// build modal opens). No auth: the first roster user is an admin. The Admin
// tab lists them in their own "🏥 Outside shift types" card, apart from the
// "⏰ Shift Types" card, and the build modal never offers one. The commands'
// rules are unit-tested in server/outsideShiftTypes.test.ts.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';
const pad = (n: number) => String(n).padStart(2, '0');
const d = new Date();
const TODAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ER = { id: 'role-er', name: 'ER' };

test.beforeEach(async ({ request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, roles: [...SEED.roles, ER], settings: { ...SEED.settings, cadence } },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
});

const outsideCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Outside shift types/ }) });
const shiftTypesCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Shift Types/ }) });

async function gotoAdmin(page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(page.getByRole('heading', { name: /Outside shift types/ })).toBeVisible();
}

test('an admin adds, edits and deletes an outside shift type, listed apart from shift types', async ({ page }) => {
  page.on('dialog', (dlg) => dlg.accept());
  await gotoAdmin(page);
  const card = outsideCard(page);
  const row = (name: string) => card.locator('tbody tr', { hasText: name });

  // Add an overnight one restricted to ER.
  await card.locator('label', { hasText: 'Name' }).locator('input').fill('ER night');
  await card.locator('label', { hasText: 'Start' }).locator('input').fill('19:00');
  await card.locator('label', { hasText: 'End' }).locator('input').fill('07:00');
  await card.getByPlaceholder('Anyone (add roles to restrict)…').click();
  await card.locator('.ms-option', { hasText: /^ER$/ }).click();
  await card.getByRole('button', { name: 'Add outside shift type' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(row('ER night')).toContainText('7pm');
  await expect(row('ER night')).toContainText('ER');
  await expect(row('ER night').getByTitle('Overnight — ends the next day')).toBeVisible();
  // Its own list: not among the shift types.
  await expect(shiftTypesCard(page).locator('tbody tr', { hasText: 'ER night' })).toHaveCount(0);

  // Stored (through MySQL) as its own collection, and survives a reload.
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(row('ER night')).toBeVisible();
  const state = await (await page.request.get('/api/state')).json();
  expect(state.outsideShiftTypes.map(({ id: _id, ...o }) => o)).toEqual([
    { name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'], version: 1 },
  ]);
  expect(state.shiftTypes.map((s) => s.name)).toEqual(['Day', 'Evening']);

  // Edit: rename, retime to a day shift; no roles left means anyone.
  await row('ER night').getByRole('button', { name: 'Edit' }).click();
  await card.locator('label', { hasText: 'Name' }).locator('input').fill('4W float');
  await card.locator('label', { hasText: 'Start' }).locator('input').fill('07:00');
  await card.locator('label', { hasText: 'End' }).locator('input').fill('15:00');
  await card.getByTitle('Remove ER').click();
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(row('ER night')).toHaveCount(0);
  await expect(row('4W float')).toContainText('Anyone');
  await expect(row('4W float').getByTitle('Overnight — ends the next day')).toHaveCount(0);

  // Delete.
  await row('4W float').getByTitle('Delete outside shift type').click();
  await expect(row('4W float')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  expect((await (await page.request.get('/api/state')).json()).outsideShiftTypes).toEqual([]);
});

test('an employee is refused every outside shift type command', async ({ playwright, request }) => {
  const made = await request.post('/api/outside-shift-types', { data: { name: 'Float', startTime: '07:00', endTime: '19:00' } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();

  const bea = await playwright.request.newContext({ baseURL: BASE });
  expect((await bea.post('/api/dev/impersonate', { data: { userId: 'u-bea' } })).ok()).toBeTruthy();
  const refused = [
    await bea.post('/api/outside-shift-types', { data: { name: 'Mine', startTime: '07:00', endTime: '19:00' } }),
    await bea.put(`/api/outside-shift-types/${id}`, { data: { name: 'Renamed', startTime: '07:00', endTime: '19:00' } }),
    await bea.delete(`/api/outside-shift-types/${id}`),
  ];
  for (const res of refused) {
    expect(res.status()).toBe(403);
    expect((await res.json()).error).toBe('Admin access required.');
  }
  await bea.dispose();
  const state = await (await request.get('/api/state')).json();
  expect(state.outsideShiftTypes.map((o) => o.name)).toEqual(['Float']);
});

test('the build modal never offers an outside shift type among its shift types', async ({ page, request }) => {
  const made = await request.post('/api/outside-shift-types', { data: { name: 'ER night', startTime: '19:00', endTime: '07:00' } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await gotoAdmin(page);
  await expect(outsideCard(page).locator('tbody tr', { hasText: 'ER night' })).toBeVisible();

  const generate = page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });
  await generate.getByRole('button', { name: 'Build schedule' }).click();
  const modal = page.getByRole('dialog', { name: 'Build schedule' });
  await expect(modal.getByRole('checkbox', { name: 'Day · 8am–4pm' })).toBeVisible();
  await expect(modal.getByRole('checkbox', { name: 'Evening · 4pm–10pm' })).toBeVisible();
  await expect(modal.getByText('ER night')).toHaveCount(0);
});

test("a future outside shift locks its type's times and delete; only past ones don't", async ({ page, request }) => {
  const made = await request.post('/api/outside-shift-types', { data: { name: 'ER night', startTime: '19:00', endTime: '07:00' } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json();
  const recorded = await request.post('/api/outside-shifts', { data: { userId: 'u-bea', date: TODAY, outsideShiftTypeId: id } });
  expect(recorded.ok(), await recorded.text()).toBeTruthy();

  await gotoAdmin(page);
  const card = outsideCard(page);
  const row = card.locator('tbody tr', { hasText: 'ER night' });
  const lockReason = "ER night has outside shifts recorded from today on, so its times can't change. Make a new outside shift type for the new times.";

  // Delete is disabled, saying why.
  const del = row.getByTitle("ER night has outside shifts recorded from today on, so it can't be deleted.");
  await expect(del).toBeDisabled();

  // Editing: the times are disabled with the reason; the name still changes.
  await row.getByRole('button', { name: 'Edit' }).click();
  await expect(card.locator('label', { hasText: 'Start' }).locator('input')).toBeDisabled();
  await expect(card.locator('label', { hasText: 'End' }).locator('input')).toBeDisabled();
  await expect(card).toContainText(lockReason);
  await card.locator('label', { hasText: 'Name' }).locator('input').fill('ER nights');
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(card.locator('tbody tr', { hasText: 'ER nights' })).toBeVisible();

  // The server refuses the same, whatever the page shows.
  const retimed = await request.put(`/api/outside-shift-types/${id}`, { data: { name: 'ER nights', startTime: '20:00', endTime: '07:00' } });
  expect(retimed.status()).toBe(409);
  expect((await retimed.json()).error).toBe(lockReason.replace('ER night', 'ER nights'));
});
