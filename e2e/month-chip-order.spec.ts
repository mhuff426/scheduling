import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Month cell chips sit in one order (#134): shift type start time, then the
// person's name (a contractor shift by its label), whatever order the
// assignments were stored in, with filters on or off.
//
// Runs against the isolated, seeded e2e database (reset before each test). The
// default `request` fixture and page are signed in as the admin (u-admin).

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

const night = { id: 's-night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, allowedRoles: [] };
const A = (userId: string, shiftTypeId: string) => ({ userId, date: '2099-01-05', shiftTypeId });
const C = (shiftTypeId: string, label: string | null) => ({ date: '2099-01-05', shiftTypeId, label });
const schedule = {
  id: 'sch-2099',
  createdAt: '2099-01-01T00:00:00.000Z',
  startDate: '2099-01-01',
  endDate: '2099-01-31',
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  // Stored deliberately out of order: latest shift first, names reversed.
  assignments: [A('u-cy', 's-eve'), A('u-bea', 's-day'), A('u-admin', 's-day')],
  contractorShifts: [C('s-night', 'Zed Staffing'), C('s-eve', null), C('s-day', 'Acme')],
  unfilled: [],
  counts: {},
  warnings: [],
};

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, shiftTypes: [...SEED.shiftTypes, night], schedules: [schedule] },
  });
  expect(res.ok()).toBeTruthy();
});

const chipsOnThe5th = (page) =>
  page.locator('.cal-cell').filter({ has: page.locator('.cal-day', { hasText: /^5$/ }) }).locator('.chip');

test('a day with several shift types lists its chips by start time, then name', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();

  await expect(chipsOnThe5th(page)).toHaveText([
    'Acme · Day', 'Admin · Day', 'Bea · Day',
    'Contractor · Evening', 'Cy · Evening',
    'Zed Staffing · Night',
  ]);
});

test('the order holds with the shift type filter and the employee filter applied', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();

  await page.locator('select', { has: page.locator('option', { hasText: 'All shift types' }) }).selectOption('s-day');
  await expect(chipsOnThe5th(page)).toHaveText(['Acme · Day', 'Admin · Day', 'Bea · Day']);

  await page.locator('select', { has: page.locator('option', { hasText: 'All shift types' }) }).selectOption('');
  // The legend lists people in employee colour mode (#136).
  await page.getByRole('group', { name: 'Colour by' }).getByRole('button', { name: 'Employee' }).click();
  await page.locator('.legend button', { hasText: 'Bea' }).click();
  await expect(chipsOnThe5th(page)).toHaveText(['Bea · Day']);
});
