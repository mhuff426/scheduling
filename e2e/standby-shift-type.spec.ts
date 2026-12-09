import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Standby shift types (#73) against the isolated, seeded database (reset
// before each test). No auth: the first roster user is an admin. The Admin
// tab's "⏰ Shift Types" card shows a Standby column (a check mark or blank)
// and a Standby checkbox on its form. Parsing (anything but true = counting,
// weight ignored) is unit-tested in server/shiftTypes.test.ts.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', { data: SEED });
  expect(res.ok()).toBeTruthy();
});

const shiftTypesCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Shift Types/ }) });

async function gotoAdmin(page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(page.getByRole('heading', { name: /Shift Types/ })).toBeVisible();
}

test('an admin ticks Standby on a new shift type and it is saved as standby', async ({ page }) => {
  await gotoAdmin(page);
  const card = shiftTypesCard(page);

  // The table has a Standby column (no Weight), and the seeded types count.
  const headers = card.locator('thead th');
  await expect(headers.filter({ hasText: /^Standby$/ })).toHaveCount(1);
  await expect(headers.filter({ hasText: /Weight/ })).toHaveCount(0);
  const standbyCol = (await headers.allTextContents()).indexOf('Standby');
  const standbyCell = (name: string) => card.locator('tbody tr', { hasText: name }).locator('td').nth(standbyCol);
  await expect(standbyCell('Day')).toHaveText('');

  // A new shift type, with Standby ticked.
  const name = `Backup ${Date.now()}`;
  const standbyBox = card.getByLabel('Standby');
  await expect(standbyBox).not.toBeChecked();
  await card.locator('label', { hasText: 'Name' }).locator('input').fill(name);
  await standbyBox.check();
  await card.getByRole('button', { name: 'Add shift type' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(standbyCell(name)).toHaveText('✓');
  // The form resets to counting for the next one.
  await expect(standbyBox).not.toBeChecked();

  // Saved as standby: survives a reload, and the API carries standby, not weight.
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(standbyCell(name)).toHaveText('✓');
  const state = await (await page.request.get('/api/state')).json();
  const saved = state.shiftTypes.find((s) => s.name === name);
  expect(saved.standby).toBe(true);
  expect(saved).not.toHaveProperty('weight');
  expect(state.shiftTypes.find((s) => s.name === 'Day').standby).toBe(false);

  // Editing shows it ticked; unticking saves it as counting again.
  await card.locator('tbody tr', { hasText: name }).getByRole('button', { name: 'Edit' }).click();
  await expect(standbyBox).toBeChecked();
  await standbyBox.uncheck();
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(standbyCell(name)).toHaveText('');
});

// Standby is locked once a shift type is scheduled (#74, ADR 0005). The rule
// and its refusal are unit-tested in server/shiftTypes.test.ts; this shows the
// admin screen working it out from the saved schedules it loads.
test('the Standby checkbox is disabled, with the reason, for a shift type held in a saved schedule', async ({ page, request }) => {
  const backup = { id: 's-backup', name: 'Backup', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, allowedRoles: [] };
  const schedule = {
    id: 'sch-2099', createdAt: '2099-01-01T00:00:00.000Z', startDate: '2099-01-01', endDate: '2099-01-31',
    userIds: ['u-admin', 'u-bea', 'u-cy'],
    // Bea holds a Backup shift; Evening only has an unfilled slot.
    assignments: [{ userId: 'u-bea', date: '2099-01-05', shiftTypeId: 's-backup' }],
    unfilled: [{ date: '2099-01-06', shiftTypeId: 's-eve' }],
    counts: {}, warnings: [],
  };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, shiftTypes: [...SEED.shiftTypes, backup], schedules: [schedule] },
  });
  expect(res.ok()).toBeTruthy();

  await gotoAdmin(page);
  const card = shiftTypesCard(page);
  const standbyBox = card.getByLabel('Standby');
  const reason = 'Backup is already scheduled; make a new shift type to change standby.';
  const edit = (name: string) => card.locator('tbody tr', { hasText: name }).getByRole('button', { name: 'Edit' }).click();

  // Scheduled: disabled, still showing its setting, with the reason.
  await edit('Backup');
  await expect(standbyBox).toBeChecked();
  await expect(standbyBox).toBeDisabled();
  await expect(card.getByText(reason)).toBeVisible();

  // Every other field stays editable: a rename saves, and standby is kept.
  await card.locator('label', { hasText: 'Name' }).locator('input').fill('On call');
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(card.locator('tbody tr', { hasText: 'On call' })).toHaveCount(1);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  const state =await (await page.request.get('/api/state')).json();
  expect(state.shiftTypes.find((s) => s.id === 's-backup')).toMatchObject({ name: 'On call', standby: true });

  // Only unfilled slots, or never scheduled: enabled, no reason.
  await edit('Evening');
  await expect(standbyBox).toBeEnabled();
  await expect(card.getByText(/already scheduled/)).toHaveCount(0);
  await card.getByRole('button', { name: 'Cancel' }).click();
  await expect(standbyBox).toBeEnabled();
});
