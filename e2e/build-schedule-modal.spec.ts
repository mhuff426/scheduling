import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// The build-schedule modal (Admin → Generate Schedule → Build schedule): step
// 1 picks the block and included shift types, step 2 the people, and the
// confirmation step runs the build. Runs against the ISOLATED, seeded
// database, reset before each test with a two-week cadence anchored today.
// Seed: Admin, Bea, Cy; shift types Day (8am–4pm) and Evening (4pm–10pm).

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const pad = (n: number) => String(n).padStart(2, '0');
const d = new Date();
const TODAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

test.beforeEach(async ({ request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const res = await request.post('/api/test/reset', { data: { ...SEED, settings: { ...SEED.settings, cadence } } });
  expect(res.ok()).toBeTruthy();
});

const generateCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });
const modal = (page) => page.getByRole('dialog', { name: 'Build schedule' });
const check = (page, name: string) => modal(page).getByRole('checkbox', { name });
const button = (page, name: string) => modal(page).getByRole('button', { name, exact: true });

async function openModal(page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  await expect(modal(page)).toBeVisible();
}

test('walks the steps; Next needs a shift type and a person; Back keeps the draft; closing discards it', async ({ page }) => {
  await openModal(page);

  // Step 1: every shift type checked by default.
  await expect(check(page, 'Day · 8am–4pm')).toBeChecked();
  await expect(check(page, 'Evening · 4pm–10pm')).toBeChecked();
  await check(page, 'Day · 8am–4pm').uncheck();
  await check(page, 'Evening · 4pm–10pm').uncheck();
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(modal(page).getByText('Check at least one shift type.')).toBeVisible();
  await check(page, 'Day · 8am–4pm').check();
  await button(page, 'Next').click();

  // Step 2: everyone checked by default.
  for (const name of ['Admin', 'Bea', 'Cy']) await expect(check(page, name)).toBeChecked();
  for (const name of ['Admin', 'Bea', 'Cy']) await check(page, name).uncheck();
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(modal(page).getByText('Check at least one person.')).toBeVisible();
  await check(page, 'Bea').check();
  await check(page, 'Cy').check();

  // Back and Next again: both steps kept what was entered.
  await button(page, 'Back').click();
  await expect(check(page, 'Day · 8am–4pm')).toBeChecked();
  await expect(check(page, 'Evening · 4pm–10pm')).not.toBeChecked();
  await button(page, 'Next').click();
  await expect(check(page, 'Admin')).not.toBeChecked();
  await expect(check(page, 'Bea')).toBeChecked();
  await button(page, 'Next').click();

  // Confirmation summarises both steps.
  const summary = modal(page).locator('.build-summary');
  await expect(summary).toContainText('Day · 8am–4pm');
  await expect(summary).toContainText('Left out: Evening');
  await expect(summary).toContainText('People (2)');
  await expect(summary).toContainText('Bea, Cy');
  await expect(summary).toContainText('Left out: Admin');

  // Closing throws the draft away: reopening starts from the defaults.
  await button(page, 'Cancel').click();
  await expect(modal(page)).toHaveCount(0);
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  await expect(check(page, 'Evening · 4pm–10pm')).toBeChecked();
  await button(page, 'Close').click();
  await expect(generateCard(page).getByText(/created so far/)).toHaveCount(0);
});

test('Run with a shift type left out builds a schedule without it', async ({ page, request }) => {
  await openModal(page);
  await check(page, 'Evening · 4pm–10pm').uncheck();
  await button(page, 'Next').click();
  await button(page, 'Next').click();
  await button(page, 'Run').click();
  await expect(modal(page)).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(generateCard(page).getByText('1 schedule created so far')).toBeVisible();

  // The built schedule has no Evening shifts at all: no assignments, no open
  // shifts and no open-shift warnings.
  const { schedules } = await (await request.get('/api/state')).json();
  expect(schedules).toHaveLength(1);
  const [schedule] = schedules;
  expect(schedule.shiftTypeIds).toEqual(['s-day']);
  expect(schedule.assignments.length + schedule.unfilled.length).toBe(14);
  expect([...schedule.assignments, ...schedule.unfilled].every((s) => s.shiftTypeId === 's-day')).toBe(true);
  expect(schedule.warnings.some((w: string) => w.includes('Evening'))).toBe(false);

  // The Schedule tab shows only the included shift type.
  await page.locator('.tab', { hasText: 'Schedule' }).click();
  await expect(page.locator('.chip', { hasText: '· Day' }).first()).toBeVisible();
  await expect(page.locator('.chip', { hasText: 'Evening' })).toHaveCount(0);
  const typeFilter = page.locator('select', { has: page.locator('option', { hasText: 'All shift types' }) });
  await expect(typeFilter.locator('option')).toHaveText(['All shift types', 'Day']);
});
