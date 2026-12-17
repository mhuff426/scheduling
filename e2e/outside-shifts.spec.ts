import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Recording outside shifts (#145, GLOSSARY.md "Outside shift") against the
// isolated, seeded database (reset before each test). People record their own
// from the Preferences calendar's "Add type" dropdown; outside shifts are
// private to the person and admins (ADR 0002). The commands' rules are
// unit-tested in server/outsideShifts.test.ts.
//
// Seed: u-admin, u-bea (given the ER role here), u-cy; shift types s-day
// (Day 08:00-16:00) and s-eve. Outside shift types: ER night (ER only),
// ICU day (ICU only), Float (anyone). Dates are in next month, so every one
// is in the future.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';
const pad = (n: number) => String(n).padStart(2, '0');
const now = new Date();
const next = new Date(now.getFullYear(), now.getMonth() + 1, 1);
const NEXT_MONTH = `${next.getFullYear()}-${pad(next.getMonth() + 1)}`;
const on = (day: number) => `${NEXT_MONTH}-${pad(day)}`;

const OUTSIDE_TYPES = [
  { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'] },
  { id: 'ost-icu', name: 'ICU day', startTime: '07:00', endTime: '19:00', allowedRoles: ['role-icu'] },
  { id: 'ost-float', name: 'Float', startTime: '07:00', endTime: '15:00', allowedRoles: [] },
];
// A saved schedule with Bea on Day on the 10th of next month.
const schedule = {
  id: 'sch-next', createdAt: `${on(1)}T00:00:00.000Z`, startDate: on(1), endDate: on(14),
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  assignments: [{ userId: 'u-bea', date: on(10), shiftTypeId: 's-day' }],
  unfilled: [], counts: {}, warnings: [],
};

test.beforeEach(async ({ request }) => {
  const users = SEED.users.map((u) => (u.id === 'u-bea' ? { ...u, roles: [...u.roles, 'role-er'] } : u));
  const roles = [...SEED.roles, { id: 'role-er', name: 'ER' }, { id: 'role-icu', name: 'ICU' }];
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, users, roles, outsideShiftTypes: OUTSIDE_TYPES, schedules: [schedule] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
});

const signedInAs = async (playwright, userId: string) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/dev/impersonate', { data: { userId } })).ok()).toBeTruthy();
  return ctx;
};

async function openNextMonthAs(page, userId: string) {
  await page.goto('/');
  await page.locator('.user-switch select').selectOption(userId);
  await expect(page.locator('.user-switch select')).toHaveValue(userId);
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await page.locator('.cal-nav button').last().click();
  await expect(page.locator('.cal-nav h2')).toContainText(String(next.getFullYear()));
}

const cellOf = (page) => (day: number) =>
  page.locator('.cal-cell').filter({ has: page.locator('.cal-day', { hasText: new RegExp(`^${day}$`) }) });
const settled = async (page) => {
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
};

test('add type: the dropdown records and removes outside shifts, shown hatched with the type name', async ({ page }) => {
  await openNextMonthAs(page, 'u-bea');
  const cell = cellOf(page);
  const addType = page.getByRole('combobox', { name: 'Add type' });
  const outside = (day: number) => cell(day).locator('.chip-outside');

  // Must-off day, Preferred-off day, then the outside shift types Bea's roles allow.
  await expect(addType.locator('option')).toHaveText(['Must-off day', 'Preferred-off day', 'ER night', 'Float']);

  // Two dates in a row with ER night selected.
  await addType.selectOption({ label: 'ER night' });
  await cell(20).click();
  await expect(outside(20)).toHaveText(/ER night/);
  await settled(page);
  await cell(21).click();
  await expect(outside(21)).toHaveText(/ER night/);
  await settled(page);
  await expect(addType.locator('option:checked')).toHaveText('ER night');

  // The neutral hatched style.
  const background = await outside(20).evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(background).toContain('repeating-linear-gradient');

  // A click on a filled date removes it, whatever is selected.
  await addType.selectOption({ label: 'Must-off day' });
  await cell(20).click();
  await expect(outside(20)).toHaveCount(0);
  await expect(cell(20).locator('.chip', { hasText: 'Must off' })).toHaveCount(0);
  await settled(page);

  await page.reload();
  await page.locator('.tab', { hasText: 'Preferences' }).click();
  await page.locator('.cal-nav button').last().click();
  await expect(outside(21)).toHaveText(/ER night/);
  await expect(outside(20)).toHaveCount(0);
});

test('an outside shift that clashes with a saved schedule is refused inline, naming the shift', async ({ page }) => {
  await openNextMonthAs(page, 'u-bea');
  const cell = cellOf(page);
  const addType = page.getByRole('combobox', { name: 'Add type' });
  const refusal = page.locator('.cal-wrap [role="alert"]');

  // Same day as her Day shift.
  await addType.selectOption({ label: 'Float' });
  await cell(10).click();
  await expect(refusal).toContainText(`That clashes with your Day shift on ${on(10)}`);
  await expect(cell(10).locator('.chip-outside')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);

  // ER night on the 9th ends at 07:00 on the 10th: under 8 hours before Day.
  await addType.selectOption({ label: 'ER night' });
  await cell(9).click();
  await expect(refusal).toContainText(`That clashes with your Day shift on ${on(10)}`);
  await expect(cell(9).locator('.chip-outside')).toHaveCount(0);

  // A date with room clears the refusal.
  await cell(12).click();
  await expect(cell(12).locator('.chip-outside')).toHaveText(/ER night/);
  await expect(refusal).toHaveCount(0);
});

test('the preference note points people to recording an outside shift', async ({ page }) => {
  await openNextMonthAs(page, 'u-bea');
  const card = page.locator('.card', { has: page.getByRole('heading', { name: /Preference note/ }) });
  await expect(card).toContainText(/record an outside shift/i);
  await expect(card).toContainText(/a note can't protect a shift you work elsewhere/i);
});

test("outside shifts are private: coworkers never receive them, and can't record or remove anyone else's", async ({ playwright }) => {
  const admin = await signedInAs(playwright, 'u-admin');
  const recorded = await admin.post('/api/outside-shifts', { data: { userId: 'u-bea', date: on(20), outsideShiftTypeId: 'ost-er' } });
  expect(recorded.ok(), await recorded.text()).toBeTruthy();
  const { id } = await recorded.json();

  const cy = await signedInAs(playwright, 'u-cy');
  for (const url of ['/api/tabs/schedule', '/api/tabs/preferences', '/api/tabs/trades', '/api/users', '/api/auth/me']) {
    const text = await (await cy.get(url)).text();
    expect(text, url).not.toContain(id);
  }
  expect((await cy.post('/api/outside-shifts', { data: { userId: 'u-bea', date: on(21), outsideShiftTypeId: 'ost-float' } })).status()).toBe(403);
  expect((await cy.delete(`/api/outside-shifts/${id}`)).status()).toBe(403);

  const bea = await signedInAs(playwright, 'u-bea');
  const mine = await (await bea.get('/api/tabs/preferences')).json();
  expect(mine.outsideShifts.map((o) => [o.id, o.date, o.outsideShiftTypeId])).toEqual([[id, on(20), 'ost-er']]);
  const adminTab = await (await admin.get('/api/tabs/admin')).json();
  expect(adminTab.outsideShifts.map((o) => o.id)).toEqual([id]);

  // No notification for anyone, recording or removing.
  expect((await admin.delete(`/api/outside-shifts/${id}`)).ok()).toBeTruthy();
  expect((await (await admin.get('/api/state')).json()).notifications).toEqual([]);
  await Promise.all([admin.dispose(), cy.dispose(), bea.dispose()]);
});
