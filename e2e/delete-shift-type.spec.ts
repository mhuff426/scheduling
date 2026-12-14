import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Deleting a scheduled shift type is refused (#139, ADR 0009), against the
// isolated, seeded database (reset at the start of the test). No auth: the
// first roster user is an admin. The rule itself (what "scheduled" means) is
// unit-tested in server/shiftTypes.test.ts; this shows the admin screen
// offering Retire instead of Delete for it (#140, e2e/retire-shift-type.spec.ts),
// a delete from a stale screen refused with the reason, and a never-scheduled
// type deleting.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

const shiftTypesCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Shift Types/ }) });

test('deleting a shift type held in a saved schedule is refused with the reason; a never-scheduled one deletes', async ({ page, request }) => {
  const backup = { id: 's-backup', name: 'Backup', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, allowedRoles: [] };
  const spare = { ...backup, id: 's-spare', name: 'Spare', standby: false };
  const schedule = {
    id: 'sch-2099', createdAt: '2099-01-01T00:00:00.000Z', startDate: '2099-01-01', endDate: '2099-01-31',
    userIds: ['u-admin', 'u-bea', 'u-cy'],
    // Bea holds a Backup shift; Spare is never scheduled.
    assignments: [{ userId: 'u-bea', date: '2099-01-05', shiftTypeId: 's-backup' }],
    unfilled: [], counts: {}, warnings: [],
  };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, shiftTypes: [...SEED.shiftTypes, backup, spare], schedules: [schedule] },
  });
  expect(res.ok(), await res.text()).toBeTruthy();

  page.on('dialog', (d) => d.accept());
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  const card = shiftTypesCard(page);
  const row = (name: string) => card.locator('tbody tr', { hasText: name });
  const del = (name: string) => row(name).getByTitle('Delete shift type').click();

  // Scheduled: no Delete to click; a delete sent anyway (a stale screen) is
  // refused with the reason, and the type kept.
  await expect(row('Backup').getByTitle('Delete shift type')).toHaveCount(0);
  const refused = await page.request.delete('/api/shift-types/s-backup');
  expect(refused.status()).toBe(409);
  expect((await refused.json()).error).toBe("Backup is already scheduled, so it can't be deleted. Retire it instead.");
  const state = await (await page.request.get('/api/state')).json();
  expect(state.shiftTypes.some((s) => s.id === 's-backup')).toBe(true);

  // Never scheduled: deletes as before.
  await del('Spare');
  await expect(row('Spare')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
});
