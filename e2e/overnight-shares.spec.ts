import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Overnight shares (#107, #110): the built schedule stores each person's
// overnight share next to their overnight target. Admins see them in the
// settlement overview; employees' copies leave them out.
//
// Seed: u-admin (bypass-authenticated admin), u-bea, u-cy.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';

const schedule = {
  id: 'sch-on',
  createdAt: '2099-01-01T00:00:00.000Z',
  startDate: '2099-06-01',
  endDate: '2099-06-14',
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  assignments: [],
  unfilled: [],
  counts: {},
  warnings: [],
  overnightShares: {
    'u-admin': { overnight: 0, counting: 0, share: 0, target: 0.4 },
    'u-bea': { overnight: 3, counting: 4, share: 0.75, target: 0.9 },
    'u-cy': { overnight: 1, counting: 5, share: 0.2, target: 0.1 },
  },
};

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', { data: { ...SEED, schedules: [schedule] } });
  expect(res.ok()).toBeTruthy();
});

const signedInAs = async (playwright, userId: string) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/dev/impersonate', { data: { userId } })).ok()).toBeTruthy();
  return ctx;
};

test('the settlement overview shows each person\'s overnight share next to their target', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.getByRole('button', { name: /My Shifts/ }).click();
  const overview = page.locator('.card', { hasText: 'Settlement overview' });
  await expect(overview.locator('th', { hasText: 'Overnight share' })).toBeVisible();
  const bea = overview.locator('tbody tr', { hasText: /Bea/ });
  await expect(bea).toContainText('75% (target 90%; 3 of 4)');
  const cy = overview.locator('tbody tr', { hasText: /Cy/ });
  await expect(cy).toContainText('20% (target 10%; 1 of 5)');
});

test('overnight shares are stored, and hidden from employees', async ({ playwright }) => {
  const admin = await signedInAs(playwright, 'u-admin');
  const adminState = await (await admin.get('/api/state')).json();
  expect(adminState.schedules[0].overnightShares).toEqual(schedule.overnightShares);
  await admin.dispose();

  const bea = await signedInAs(playwright, 'u-bea');
  for (const url of ['/api/tabs/schedule', '/api/tabs/preferences', '/api/tabs/trades']) {
    const res = await bea.get(url);
    expect(res.status(), url).toBe(200);
    expect(await res.text(), url).not.toContain('overnightShares');
  }
  await bea.dispose();
});
