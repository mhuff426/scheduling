import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Retiring a scheduled shift type (#140, ADR 0009), against the isolated,
// seeded database (reset at the start of the test). No auth: the first roster
// user is an admin. The rules (who may retire, which types, Build/Rebuild
// refusals, drafts dropping retired types, saved schedules unchanged) are
// unit-tested in server/shiftTypes.test.ts, server/schedules.test.ts and
// client/src/buildDraft.test.ts; this shows the admin screen offering Retire,
// the type leaving the admin list and the Build picker, and the saved
// schedule still showing it.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const pad = (n: number) => String(n).padStart(2, '0');
const d = new Date();
const TODAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const shiftTypesCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Shift Types/ }) });
const generateCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });
const modal = (page) => page.getByRole('dialog', { name: 'Build schedule' });

test('a scheduled shift type is retired: gone from the admin list and the Build picker, still on the saved schedule', async ({ page, request }) => {
  const backup = { id: 's-backup', name: 'Backup', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, allowedRoles: [] };
  const schedule = {
    id: 'sch-2099', createdAt: '2099-01-01T00:00:00.000Z', startDate: '2099-01-01', endDate: '2099-01-31',
    userIds: ['u-admin', 'u-bea', 'u-cy'], shiftTypeIds: ['s-day', 's-eve', 's-backup'],
    // Bea holds a Backup shift on Friday 2 January.
    assignments: [{ userId: 'u-bea', date: '2099-01-02', shiftTypeId: 's-backup' }],
    unfilled: [], counts: {}, warnings: [],
  };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, settings: { ...SEED.settings, cadence }, shiftTypes: [...SEED.shiftTypes, backup], schedules: [schedule] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();

  const dialogs: string[] = [];
  page.on('dialog', (dlg) => { dialogs.push(dlg.message()); dlg.accept(); });
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  const card = shiftTypesCard(page);
  const row = (name: string) => card.locator('tbody tr', { hasText: name });

  // Scheduled: Retire where Delete would be, with why. Never scheduled: Delete.
  await expect(row('Backup').getByTitle('Delete shift type')).toHaveCount(0);
  await expect(row('Backup')).toContainText("It's in saved schedules, so it can't be deleted.");
  await expect(row('Evening').getByTitle('Delete shift type')).toHaveCount(1);
  await expect(row('Evening').getByRole('button', { name: 'Retire' })).toHaveCount(0);

  // Retire, confirmed: the confirmation names the type and says it's final here.
  await row('Backup').getByRole('button', { name: 'Retire' }).click();
  await expect(row('Backup')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0]).toContain('"Backup"');
  expect(dialogs[0]).toContain("can't be undone here");

  // Stored (the server reads it back from MySQL), and still gone after a reload.
  const state = await (await page.request.get('/api/state')).json();
  expect(state.shiftTypes.find((s) => s.id === 's-backup').retired).toBe(true);
  await page.reload();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(row('Evening')).toHaveCount(1);
  await expect(row('Backup')).toHaveCount(0);

  // The Build picker doesn't offer it.
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  await expect(modal(page).getByRole('checkbox', { name: 'Day · 8am–4pm' })).toBeChecked();
  await expect(modal(page).getByRole('checkbox', { name: /Backup/ })).toHaveCount(0);
  await modal(page).getByRole('button', { name: 'Cancel', exact: true }).click();

  // The saved schedule (the page opens on it) still shows it.
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
  const jan2 = page.locator('.cal-cell').filter({ has: page.locator('.cal-day', { hasText: /^2$/ }) });
  await expect(jan2.locator('.chip', { hasText: 'Bea · Backup' })).toHaveCount(1);
  await expect(page.locator('.legend')).toContainText('Backup');
});

// A type retired while a Rebuild is open (the data refreshes): it leaves the
// draft with its note added to the notes the pre-fill showed, not replacing them.
test('a type retired while a Rebuild is open adds its note to the pre-fill notes', async ({ page, request }) => {
  const plus = (n: number) => {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  // Block 1's schedule: Day and Evening, Bea on an Evening shift, and a
  // person since removed.
  const schedule = {
    id: 'sch-up', version: 1, startDate: plus(14), endDate: plus(27), createdAt: '2020-01-01T00:00:00Z',
    userIds: ['u-admin', 'u-bea', 'u-gone'], shiftTypeIds: ['s-day', 's-eve'], contractorShifts: [],
    assignments: [{ userId: 'u-bea', date: plus(20), shiftTypeId: 's-eve' }], unfilled: [],
  };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, settings: { ...SEED.settings, cadence }, schedules: [schedule] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();

  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rebuild schedule' });
  await expect(dialog.locator('.build-notice')).toHaveText('1 removed person left out');
  await expect(dialog.getByRole('checkbox', { name: /Evening/ })).toBeChecked();

  expect((await request.post('/api/shift-types/s-eve/retire')).ok()).toBeTruthy();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(dialog.getByRole('checkbox', { name: /Evening/ })).toHaveCount(0);
  await expect(dialog.locator('.build-notice')).toHaveText('1 removed person left out · 1 retired shift type left out');
});

// Another admin retires the type being edited: once the data refreshes, the
// stale edit form closes.
test('the edit form closes when the type being edited is retired elsewhere', async ({ page, request }) => {
  const backup = { id: 's-backup', name: 'Backup', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, allowedRoles: [] };
  const schedule = {
    id: 'sch-2099', createdAt: '2099-01-01T00:00:00.000Z', startDate: '2099-01-01', endDate: '2099-01-31',
    userIds: ['u-admin', 'u-bea'], shiftTypeIds: ['s-day', 's-backup'],
    assignments: [{ userId: 'u-bea', date: '2099-01-02', shiftTypeId: 's-backup' }],
    unfilled: [], counts: {}, warnings: [],
  };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, shiftTypes: [...SEED.shiftTypes, backup], schedules: [schedule] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();

  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  const card = shiftTypesCard(page);
  await card.locator('tbody tr', { hasText: 'Backup' }).getByRole('button', { name: 'Edit' }).click();
  await expect(card.getByRole('button', { name: 'Save changes' })).toBeVisible();

  expect((await request.post('/api/shift-types/s-backup/retire')).ok()).toBeTruthy();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(card.locator('tbody tr', { hasText: 'Backup' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
  await expect(card.locator('.editing-note')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Add shift type' })).toBeVisible();
});
