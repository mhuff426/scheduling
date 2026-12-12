import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Shift type colours (#135) against the isolated, seeded database (reset
// before each test). No auth: the first roster user is an admin. The Admin
// tab's "⏰ Shift Types" form shows the palette as swatches (a radio group),
// with the shift type's current colour selected. The pick rule and refusing
// off-palette colours are unit-tested in server/shiftTypes.test.ts.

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

const editDay = (page) =>
  shiftTypesCard(page).locator('tbody tr', { has: page.getByRole('cell', { name: 'Day', exact: true }) })
    .getByRole('button', { name: 'Edit' }).click();

test('an admin picks a swatch on a shift type, saves it, and it is still selected after a reload', async ({ page }) => {
  await gotoAdmin(page);
  const card = shiftTypesCard(page);
  const swatches = card.getByRole('radiogroup', { name: 'Colour' });

  // The seeded Day shift type was given the first palette colour on load.
  await editDay(page);
  await expect(swatches.getByRole('radio')).toHaveCount(15);
  await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName('#e7968d');

  // Pick periwinkle and save.
  await swatches.getByRole('radio', { name: '#a9a1f2' }).click();
  await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName('#a9a1f2');
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);

  // Still selected after a reload.
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await editDay(page);
  await expect(swatches.getByRole('radio', { checked: true })).toHaveAccessibleName('#a9a1f2');
  const state = await (await page.request.get('/api/state')).json();
  expect(state.shiftTypes.find((s) => s.name === 'Day').color).toBe('#a9a1f2');
});
