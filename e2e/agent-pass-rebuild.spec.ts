import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// The agent pass on Rebuild (#127), driven by the test-only scripted agent
// (see agent-pass.spec.ts). Seed: Admin, Bea, Cy; Day and Evening, one seat
// each. Two-week cadence anchored today; block 1 (starts in two weeks) has a
// schedule with a trade on it, so Rebuild needs "I understand". Each owes 10
// shifts on it, so between them they cover its 28 seats (ADR 0012).

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
const pad = (n: number) => String(n).padStart(2, '0');
const d = new Date();
const ymd = (x: Date) => `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
const TODAY = ymd(d);
const plus = (n: number) => ymd(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n));
const KEY = 'sk-ant-api03-e2eAgentPassKeyAAAAAAAAAAAA-a1b2';
const STALE = 'This changed since the agent ran — run again';

const OLD = {
  id: 'sch-up', version: 1, startDate: plus(14), endDate: plus(27), createdAt: '2020-01-01T00:00:00Z',
  userIds: ['u-admin', 'u-bea', 'u-cy'], shiftTypeIds: ['s-day', 's-eve'], contractorShifts: [],
  personValues: Object.fromEntries(['u-admin', 'u-bea', 'u-cy'].map((id) => [id, { requiredShifts: 10 }])),
  assignments: [{ userId: 'u-admin', date: plus(20), shiftTypeId: 's-day' }], unfilled: [],
};
const TRADE = {
  id: 'tr-1', scheduleId: 'sch-up', type: 'open', status: 'cancelled', fromUserId: 'u-admin',
  offered: { date: plus(20), shiftTypeId: 's-day' }, toUserId: null, requested: null, responses: [],
  claimedBy: null, createdAt: '2020-01-01T00:00:00Z', resolvedAt: '2020-01-01T00:00:00Z',
};

test.beforeEach(async ({ request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, settings: { ...SEED.settings, cadence }, schedules: [OLD], trades: [TRADE] },
  });
  expect(res.ok()).toBeTruthy();
  expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
});

const generateCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });
const rebuildModal = (page) => page.getByRole('dialog', { name: 'Rebuild schedule' });
const preview = (page) => page.getByRole('dialog', { name: 'Agent pass' });
const state = async (request) => (await request.get('/api/state')).json();

// Rebuilds sch-up with the agent pass ticked and the discards acknowledged;
// the preview opens.
async function rebuildWithAgent(page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' }).click();
  const dialog = rebuildModal(page);
  for (let i = 0; i < 4; i++) await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(dialog.getByTestId('rebuild-discards')).toContainText('1 trade');
  await dialog.getByRole('checkbox', { name: 'Run agent pass' }).check();
  const run = dialog.getByRole('button', { name: 'Run', exact: true });
  await expect(run).toBeDisabled(); // "I understand" still applies
  await dialog.getByRole('checkbox', { name: 'I understand' }).check();
  await run.click();
  await expect(dialog).toHaveCount(0);
  await expect(preview(page)).toBeVisible();
}

type Seat = { date: string; shiftTypeId: string; userId: string };

// The rebuild's generator draft (the generator is deterministic): a run with
// no moves, read and discarded. Then the script swaps one of Bea's shifts (a
// Day one if there is one) for one of Cy's, each on a day the other is free:
// a swap, as handing a shift over outright would leave Bea short (ADR 0012).
async function scriptedMove(page, request) {
  await rebuildWithAgent(page);
  const [run] = (await state(request)).agentRuns;
  expect(run.draft.replaces).toEqual({ id: 'sch-up', version: 1 });
  expect((await request.delete(`/api/agent-runs/${run.id}`)).ok()).toBeTruthy();
  const assignments = run.draft.schedule.assignments as Seat[];
  const free = (userId: string, date: string) => !assignments.some((a) => a.userId === userId && a.date === date);
  const [bea] = assignments.filter((a) => a.userId === 'u-bea' && free('u-cy', a.date))
    .sort((a, b) => Number(b.shiftTypeId === 's-day') - Number(a.shiftTypeId === 's-day'));
  const [cy] = assignments.filter((a) => a.userId === 'u-cy' && free('u-bea', a.date));
  expect(bea && cy, 'Bea and Cy each hold a shift on a day the other is free').toBeTruthy();
  const calls = [{ tool: 'swap', first: bea, second: cy, reason: 'Cy prefers days' }, { tool: 'finish' }];
  expect((await request.post('/api/test/agent', { data: { calls } })).ok()).toBeTruthy();
  return { draft: run.draft.schedule, moved: { ...bea, userId: 'u-cy' } };
}

test('rebuild, preview, save agent version: the old schedule is replaced, its trade discarded', async ({ page, request }) => {
  const { moved } = await scriptedMove(page, request);
  await page.reload();
  await rebuildWithAgent(page);
  await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
  await expect(preview(page).getByTestId('agent-pass-moves')).toContainText(/Bea's .+ ⇄ Cy's .+ — Cy prefers days/);

  // Nothing replaced or discarded yet; the block is held.
  let s = await state(request);
  expect(s.schedules).toEqual([expect.objectContaining({ id: 'sch-up', version: 1, assignments: OLD.assignments })]);
  expect(s.trades).toHaveLength(1);

  await preview(page).getByRole('button', { name: 'Save agent version' }).click();
  await expect(preview(page)).toHaveCount(0);
  s = await state(request);
  expect(s.agentRuns).toEqual([]);
  expect(s.schedules).toHaveLength(1);
  expect(s.schedules[0].id).toBe('sch-up');
  expect(s.schedules[0].version).toBe(2);
  expect(s.schedules[0].assignments).toContainEqual(moved);
  expect(s.trades).toEqual([]);
});

test('rebuild, preview, save generator draft', async ({ page, request }) => {
  const { draft } = await scriptedMove(page, request);
  await page.reload();
  await rebuildWithAgent(page);
  await expect(preview(page).getByTestId('agent-pass-moves')).toContainText('Cy prefers days');
  await preview(page).getByRole('button', { name: 'Save generator draft' }).click();
  await expect(preview(page)).toHaveCount(0);
  const s = await state(request);
  expect(s.agentRuns).toEqual([]);
  expect(s.schedules).toHaveLength(1);
  expect(s.schedules[0].id).toBe('sch-up');
  expect(s.schedules[0].assignments).toEqual(draft.assignments);
  expect(s.trades).toEqual([]);
});

test('a stale rebuild preview is refused: the old schedule changed meanwhile', async ({ page, request }) => {
  await scriptedMove(page, request);
  await page.reload();
  await rebuildWithAgent(page);
  await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
  // Rebuild is held for the block while the preview is pending.
  await expect(generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' })).toBeDisabled();
  // Admin offers their shift on the old schedule: its version moves on.
  const posted = await request.post('/api/trades', {
    data: { scheduleId: 'sch-up', type: 'open', offered: { date: plus(20), shiftTypeId: 's-day' } },
  });
  expect(posted.ok()).toBeTruthy();
  await preview(page).getByRole('button', { name: 'Save agent version' }).click();
  await expect(preview(page).getByRole('alert')).toHaveText(STALE);
  await preview(page).getByRole('button', { name: 'Save generator draft' }).click();
  await expect(preview(page).getByRole('alert')).toHaveText(STALE);
  const s = await state(request);
  expect(s.schedules).toEqual([expect.objectContaining({ id: 'sch-up', assignments: OLD.assignments })]);
});

test('without the option ticked, Rebuild replaces the schedule as today', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' }).click();
  const dialog = rebuildModal(page);
  for (let i = 0; i < 4; i++) await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(dialog.getByRole('checkbox', { name: 'Run agent pass' })).not.toBeChecked();
  await dialog.getByRole('checkbox', { name: 'I understand' }).check();
  await dialog.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(preview(page)).toHaveCount(0);
  const s = await state(request);
  expect(s.agentRuns).toEqual([]);
  expect(s.schedules).toEqual([expect.objectContaining({ id: 'sch-up', version: 2 })]);
  expect(s.trades).toEqual([]);
});

// A shift type retired while its agent pass waits (ADR 0009): the Build card,
// the preview and the schedules view say so, and running the pass again
// leaves the type out.
test('a pending rebuild pass that included a since-retired shift type notes it; run again leaves it out', async ({ page, request }) => {
  const NOTE = '1 retired shift type left out — discard and run again';
  await rebuildWithAgent(page);
  await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
  await expect(preview(page).getByTestId('agent-pass-retired')).toHaveCount(0);
  await preview(page).getByRole('button', { name: 'Close' }).click();
  const runItem = generateCard(page).getByTestId('agent-runs').locator('li');
  await expect(runItem).not.toContainText('retired');

  // Another admin retires Day (the old schedule has Admin on it); the data refreshes.
  expect((await request.post('/api/shift-types/s-day/retire')).ok()).toBeTruthy();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(runItem.getByTestId('agent-run-retired')).toHaveText(NOTE);
  await runItem.getByRole('button', { name: 'Review' }).click();
  await expect(preview(page).getByTestId('agent-pass-retired')).toHaveText(NOTE);

  // The schedules view says so too.
  await preview(page).getByRole('button', { name: 'Close' }).click();
  await page.locator('.tab', { hasText: /^Schedule$/ }).click();
  await expect(page.getByTestId('schedules-agent-runs')).toContainText(NOTE);

  // Discarded and run again: the Rebuild leaves Day out, saying so.
  await page.locator('.tab', { hasText: 'Admin' }).click();
  page.once('dialog', (dlg) => dlg.accept());
  await runItem.getByRole('button', { name: 'Review' }).click();
  await preview(page).getByRole('button', { name: 'Discard' }).click();
  await expect(preview(page)).toHaveCount(0);
  await generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' }).click();
  const dialog = rebuildModal(page);
  await expect(dialog.locator('.build-notice')).toHaveText('1 retired shift type left out');
  await expect(dialog.getByRole('checkbox', { name: /Day/ })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox', { name: /Evening/ })).toBeChecked();
});
