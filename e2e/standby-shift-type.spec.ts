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
