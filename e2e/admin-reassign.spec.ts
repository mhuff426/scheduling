import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Admin reassign under the admin reassign policy (ADR 0001): hard rules and
// affordable must-off days block; an unaffordable must-off day and the
// consecutive-night limit are eligibility warnings the admin confirms. Nothing
// stops an admin giving someone more than their required shifts (ADR 0012). Confirmation contract: a request that triggers warnings is refused
// with code `eligibility_warnings` carrying the warnings, until it is resent
// with `confirmedWarnings` listing their messages.
//
// The rules themselves are unit-tested in server/schedules.test.ts; this spec
// keeps one reassign past required shifts, one confirmed reassign and one
// declined one, through the UI, plus handing an open shift to a contractor and
// releasing it.
//
// Runs against the isolated, seeded e2e database (reset before each test). The
// default `request` fixture is auto-authenticated as the admin (u-admin).

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

const night = { id: 's-night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, allowedRoles: [] };
const A = (userId: string, date: string, shiftTypeId: string) => ({ userId, date, shiftTypeId });
const schedule = {
  id: 'sch-2099',
  createdAt: '2099-01-01T00:00:00.000Z',
  startDate: '2099-01-01',
  endDate: '2099-01-31',
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  assignments: [A('u-bea', '2099-01-05', 's-day'), A('u-bea', '2099-01-09', 's-night')],
  unfilled: [{ date: '2099-01-12', shiftTypeId: 's-day' }, { date: '2099-01-10', shiftTypeId: 's-night' }],
  counts: {},
  warnings: [],
};

async function reset(request, bea: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const users = SEED.users.map((u) => (u.id === 'u-bea' ? { ...u, ...bea } : u));
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, users, shiftTypes: [...SEED.shiftTypes, night], schedules: [schedule], ...extra },
  });
  expect(res.ok()).toBeTruthy();
}

// Bea's must-off days on the 12th and 13th outrun her one-day balance, so the
// open Day on the 12th is an unaffordable must-off day: a warning to confirm.
const mustOff = "2099-01-12 is one of Bea's must-off days.";
const unaffordable = [
  { id: 't-12', userId: 'u-bea', date: '2099-01-12', type: 'vacation' },
  { id: 't-13', userId: 'u-bea', date: '2099-01-13', type: 'vacation' },
];

test('admin reassigns someone past their required shifts with no confirm dialog', async ({ page, request }) => {
  // Bea owes 2 and already holds 2.
  await reset(request, { requiredShifts: 2 });
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
  // Let the first load's fetches settle: a re-render remounts the chip's select.
  await page.waitForLoadState('networkidle');

  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });

  await page.locator('.chip-open', { hasText: 'Day' }).click();
  await page.locator('select.chip-edit').selectOption('u-bea');

  await expect(page.locator('.chip', { hasText: 'Bea · Day' })).toHaveCount(2);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  expect(dialogs, 'no warning about how many shifts Bea holds').toEqual([]);

  // Saved: still there after a reload.
  await page.reload();
  await expect(page.locator('.chip', { hasText: 'Bea · Day' })).toHaveCount(2);
});

test('admin reassigns onto an unaffordable must-off day through the confirm dialog', async ({ page, request }) => {
  await reset(request, { vacationDays: 1 }, { timeOff: unaffordable });
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
  // Let the first load's fetches settle: a re-render remounts the chip's select.
  await page.waitForLoadState('networkidle');

  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });

  await page.locator('.chip-open', { hasText: 'Day' }).click();
  await page.locator('select.chip-edit').selectOption('u-bea');

  await expect(page.locator('.chip', { hasText: 'Bea · Day' })).toHaveCount(2);
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain(mustOff);
  await expect(page.locator('.banner.error')).toHaveCount(0);

  // Saved: still there after a reload.
  await page.reload();
  await expect(page.locator('.chip', { hasText: 'Bea · Day' })).toHaveCount(2);
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(0);
});

test('declining the confirm dialog leaves the schedule unchanged, with no error', async ({ page, request }) => {
  await reset(request, { vacationDays: 1 }, { timeOff: unaffordable });
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
  // Let the first load's fetches settle: a re-render remounts the chip's select.
  await page.waitForLoadState('networkidle');

  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });

  await page.locator('.chip-open', { hasText: 'Day' }).click();
  await page.locator('select.chip-edit').selectOption('u-bea');

  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain(mustOff);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(1);
  await expect(page.locator('.chip', { hasText: 'Bea · Day' })).toHaveCount(1);

  // Nothing saved.
  await page.reload();
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(1);
});

// Contractor shifts after the build: an open seat goes to a named contractor
// from the picker, then is released back to open.
test('admin hands an open shift to a contractor and releases it again', async ({ page, request }) => {
  await reset(request);
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
  // Let the first load's fetches settle: a re-render remounts the chip's select.
  await page.waitForLoadState('networkidle');

  await page.locator('.chip-open', { hasText: 'Day' }).click();
  await page.locator('select.chip-edit').selectOption({ label: 'Contractor…' });
  await page.getByRole('textbox', { name: 'Contractor name' }).fill('Dana');
  await page.getByRole('button', { name: 'Save' }).click();

  const dana = page.locator('.chip-contractor', { hasText: 'Dana · Day' });
  await expect(dana).toHaveCount(1);
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(page.locator('body[data-saving]')).toHaveCount(0);

  // Saved: still there after a reload.
  await page.reload();
  await expect(dana).toHaveCount(1);
  await page.waitForLoadState('networkidle');

  await dana.click();
  await page.locator('select.chip-edit').selectOption({ label: 'Release to open' });
  await expect(page.locator('.chip-contractor')).toHaveCount(0);
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(1);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(page.locator('body[data-saving]')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.chip-open', { hasText: 'Day' })).toHaveCount(1);
  await expect(page.locator('.chip-contractor')).toHaveCount(0);
});
