import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Outside shifts on the schedule view and in the calendar export (#151).
// Admins see everyone's outside shifts on the schedule view in the neutral
// hatched style, labelled with the type name; coworkers never do (ADR 0002).
// A person's calendar export holds their own outside shifts, nobody else's.
// The export's contents are unit-tested in server/ics.test.ts. Runs against
// the isolated, seeded e2e database (reset before each test).
//
// Seed: u-admin, u-bea, u-cy; shift types s-day (Day 08:00-16:00), s-eve.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const BASE = 'http://localhost:5173';

// 2099-01-01 is a Thursday: the Week view opens on the week of Dec 28 - Jan 3.
const schedule = {
  id: 'sch-2099', createdAt: '2099-01-01T00:00:00.000Z', startDate: '2099-01-01', endDate: '2099-01-31',
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  assignments: [{ userId: 'u-bea', date: '2099-01-02', shiftTypeId: 's-day' }],
  unfilled: [], counts: {}, warnings: [],
};
const outsideShiftTypes = [
  { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] },
  { id: 'ost-float', name: 'Float', startTime: '07:00', endTime: '15:00', allowedRoles: [] },
];
const outsideShifts = [
  { id: 'os-bea', userId: 'u-bea', date: '2099-01-03', outsideShiftTypeId: 'ost-er' },
  { id: 'os-cy', userId: 'u-cy', date: '2099-01-01', outsideShiftTypeId: 'ost-float' },
];

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, schedules: [schedule], outsideShiftTypes, outsideShifts },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
});

const signedInAs = async (playwright, userId: string) => {
  const ctx = await playwright.request.newContext({ baseURL: BASE });
  expect((await ctx.post('/api/dev/impersonate', { data: { userId } })).ok()).toBeTruthy();
  return ctx;
};

async function openScheduleAs(page, userId: string) {
  await page.goto('/');
  await page.locator('.user-switch select').selectOption(userId);
  await expect(page.locator('.user-switch select')).toHaveValue(userId);
  await expect(page.locator('.cal-grid')).toBeVisible();
  await expect(page.locator('.cal-nav h2')).toContainText('2099');
}

const cell = (page, day: number) =>
  page.locator('.cal-cell').filter({ has: page.locator('.cal-day', { hasText: new RegExp(`^${day}$`) }) });

test("an admin sees each person's outside shifts on the schedule view, hatched and labelled with the type name", async ({ page }) => {
  await openScheduleAs(page, 'u-admin');

  await expect(cell(page, 3).locator('.chip-outside')).toHaveText(/Bea · ER night/);
  await expect(cell(page, 1).locator('.chip-outside')).toHaveText(/Cy · Float/);
  // The neutral hatched style, not a shift type's colour.
  await expect(cell(page, 3).locator('.chip-outside')).toHaveCSS('background-image', /repeating-linear-gradient/);
  // Bea's shift on the schedule is still an ordinary chip.
  await expect(cell(page, 2).locator('.chip', { hasText: 'Bea · Day' })).not.toHaveClass(/chip-outside/);

  // Filtering to one person shows only their outside shifts.
  await page.getByRole('button', { name: 'Employee' }).click();
  await page.locator('.legend-btn', { hasText: 'Bea' }).click();
  await expect(page.locator('.chip-outside')).toHaveText([/Bea · ER night/]);
  await page.getByRole('button', { name: /Clear filter/ }).click();

  // The Week view shows them as hatched blocks at the type's times.
  await page.getByRole('button', { name: /Week/ }).click();
  await expect(page.locator('.week-block.chip-outside')).toHaveText([/Cy · Float/, /Bea · ER night/]);
});

test("a coworker never sees anyone's outside shifts on the schedule view", async ({ page, playwright }) => {
  await openScheduleAs(page, 'u-bea');
  await expect(cell(page, 2).locator('.chip', { hasText: 'Bea · Day' })).toBeVisible();
  await expect(page.locator('.chip-outside')).toHaveCount(0);
  await page.getByRole('button', { name: /Week/ }).click();
  await expect(page.locator('.week-block', { hasText: 'Bea · Day' })).toBeVisible();
  await expect(page.locator('.chip-outside')).toHaveCount(0);

  // Nor is it sent: the schedule tab carries no outside shifts for her.
  const bea = await signedInAs(playwright, 'u-bea');
  const tab = await (await bea.get('/api/tabs/schedule')).json();
  expect(tab.outsideShifts).toEqual([]);
  expect(JSON.stringify(tab)).not.toContain('os-cy');
});

test("a person's calendar export holds their own outside shifts and nobody else's", async ({ playwright }) => {
  const bea = await signedInAs(playwright, 'u-bea');
  const own = await (await bea.get('/api/schedules/sch-2099/ics')).text();
  expect(own).toContain('SUMMARY:Day');
  expect(own).toMatch(/DTSTART:20990103T190000\r\nDTEND:20990104T070000\r\nSUMMARY:ER night/);
  expect(own).not.toContain('Float');

  // Asking for a coworker's export still gets her own.
  const other = await (await bea.get('/api/schedules/sch-2099/ics?userId=u-cy')).text();
  expect(other).toContain('ER night');
  expect(other).not.toContain('Float');

  // An admin exporting Cy's calendar gets Cy's outside shift only.
  const admin = await signedInAs(playwright, 'u-admin');
  const cy = await (await admin.get('/api/schedules/sch-2099/ics?userId=u-cy')).text();
  expect(cy).toMatch(/DTSTART:20990101T070000\r\nDTEND:20990101T150000\r\nSUMMARY:Float/);
  expect(cy).not.toContain('ER night');
});
