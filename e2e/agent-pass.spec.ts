import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// The agent pass on Build (#123), driven by the test-only scripted agent: no
// key is sent anywhere and no network is used (the Claude stub accepts any
// well-shaped key). Seed: Admin, Bea, Cy; Day and Evening, one seat each.
// Two-week cadence anchored today. Each owes 10 shifts, so between them they
// cover the block's 28 seats (the generator gives no one more, ADR 0012).

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));
SEED.users = SEED.users.map((u) => ({ ...u, requiredShifts: 10 }));
const pad = (n: number) => String(n).padStart(2, '0');
const d = new Date();
const TODAY = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const KEY = 'sk-ant-api03-e2eAgentPassKeyAAAAAAAAAAAA-a1b2';
const STALE = 'This changed since the agent ran — run again';
const PENDING = 'An agent pass for this block is running or waiting for review — save or discard it first.';

test.beforeEach(async ({ request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const res = await request.post('/api/test/reset', { data: { ...SEED, settings: { ...SEED.settings, cadence } } });
  expect(res.ok()).toBeTruthy();
});

const generateCard = (page) =>
  page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });
const buildModal = (page) => page.getByRole('dialog', { name: 'Build schedule' });
const preview = (page) => page.getByRole('dialog', { name: 'Agent pass' });
const agentPassBox = (page) => buildModal(page).getByRole('checkbox', { name: 'Run agent pass' });

// Opens the Build modal and goes to the confirmation step with the defaults.
async function toConfirm(page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  for (let i = 0; i < 4; i++) await buildModal(page).getByRole('button', { name: 'Next', exact: true }).click();
}

// Runs the Build with the agent pass ticked (and any run instructions); the preview opens.
async function runWithAgent(page, instructions = '') {
  await toConfirm(page);
  await agentPassBox(page).check();
  if (instructions) await buildModal(page).getByTestId('agent-run-instructions').fill(instructions);
  await buildModal(page).getByRole('button', { name: 'Run', exact: true }).click();
  await expect(buildModal(page)).toHaveCount(0);
  await expect(preview(page)).toBeVisible();
}

const state = async (request) => (await request.get('/api/state')).json();

type Seat = { date: string; shiftTypeId: string; userId: string };

// A swap of one of Bea's shifts (a Day one if there is one) for one of Cy's,
// each on a day the other is free. A swap, as no one holds more than their
// required shifts (ADR 0012): handing a shift over outright would leave Bea
// short, which the never-worse limits refuse.
function swapPair(assignments: Seat[]): { bea: Seat; cy: Seat } {
  const free = (userId: string, date: string) => !assignments.some((a) => a.userId === userId && a.date === date);
  const beas = assignments.filter((a) => a.userId === 'u-bea' && free('u-cy', a.date))
    .sort((a, b) => Number(b.shiftTypeId === 's-day') - Number(a.shiftTypeId === 's-day'));
  const cys = assignments.filter((a) => a.userId === 'u-cy' && free('u-bea', a.date));
  expect(beas.length && cys.length, 'Bea and Cy each hold a shift on a day the other is free').toBeTruthy();
  return { bea: beas[0], cy: cys[0] };
}

// The generator draft the UI's Build makes (the generator is deterministic):
// a run with no moves, read and then discarded. Then the move the script
// plays: one of Bea's shifts swapped for one of Cy's.
async function scriptedMove(page, request, extra: Record<string, unknown> = {}, reason = 'Cy prefers days') {
  await runWithAgent(page);
  const [run] = (await state(request)).agentRuns;
  expect((await request.delete(`/api/agent-runs/${run.id}`)).ok()).toBeTruthy();
  const { bea, cy } = swapPair(run.draft.schedule.assignments);
  const calls = [
    { tool: 'swap', first: bea, second: cy, reason },
    // Blocked: Cy already holds it after the swap.
    { tool: 'reassign', date: bea.date, shiftTypeId: bea.shiftTypeId, from: { kind: 'person', userId: 'u-cy' }, to: { kind: 'person', userId: 'u-cy' }, reason: 'again' },
    { tool: 'finish' },
  ];
  expect((await request.post('/api/test/agent', { data: { calls, ...extra } })).ok()).toBeTruthy();
  return { draft: run.draft.schedule, moved: { ...bea, userId: 'u-cy' } };
}

// How the preview words the scripted swap, with its reason (no regex characters).
const SWAPPED = (reason = 'Cy prefers days') => new RegExp(`Bea's .+ ⇄ Cy's .+ — ${reason}`);

test('with no key, Run agent pass is greyed out and Build behaves as today', async ({ page, request }) => {
  await toConfirm(page);
  await expect(agentPassBox(page)).toBeDisabled();
  await expect(buildModal(page).getByText('Set an Anthropic API key on the Admin screen')).toBeVisible();
  expect((await request.post('/api/agent-runs', { data: {} })).status()).toBe(400);
  await buildModal(page).getByRole('button', { name: 'Run', exact: true }).click();
  await expect(buildModal(page)).toHaveCount(0);
  await expect(generateCard(page).getByText('1 schedule created so far')).toBeVisible();
  expect((await state(request)).agentRuns).toEqual([]);
});

test.describe('with a key', () => {
  test.beforeEach(async ({ request }) => {
    expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
  });

  test('the model and limits start from the defaults every time; the run keeps what was chosen', async ({ page, request }) => {
    const model = buildModal(page).getByTestId('agent-model');
    const limit = (key: string) => buildModal(page).getByTestId(`agent-limit-${key}`);
    await toConfirm(page);
    await expect(model).toHaveCount(0);
    await agentPassBox(page).check();
    await expect(model).toHaveValue('claude-opus-5-5');
    await expect(limit('moves')).toHaveValue('300');
    await expect(limit('turns')).toHaveValue('40');
    await expect(limit('minutes')).toHaveValue('15');

    // Out of range: Run waits until it's fixed.
    await limit('minutes').fill('31');
    await expect(buildModal(page).getByText('Minutes must be a whole number from 1 to 30.')).toBeVisible();
    await expect(buildModal(page).getByRole('button', { name: 'Run', exact: true })).toBeDisabled();

    await model.selectOption('claude-sonnet-5-5');
    await limit('moves').fill('25');
    await limit('turns').fill('5');
    await limit('minutes').fill('2');
    await buildModal(page).getByRole('button', { name: 'Run', exact: true }).click();
    await expect(preview(page)).toBeVisible();
    const [run] = (await state(request)).agentRuns;
    expect(run.model).toBe('claude-sonnet-5-5');
    expect(run.limits).toEqual({ moves: 25, turns: 5, minutes: 2 });
    expect((await request.delete(`/api/agent-runs/${run.id}`)).ok()).toBeTruthy();

    // Opened again: the defaults, not the last run's values.
    await page.reload();
    await toConfirm(page);
    await agentPassBox(page).check();
    await expect(model).toHaveValue('claude-opus-5-5');
    await expect(limit('moves')).toHaveValue('300');
    await expect(limit('turns')).toHaveValue('40');
    await expect(limit('minutes')).toHaveValue('15');
  });

  test('build, preview, save agent version: the moves are saved and only then settled', async ({ page, request }) => {
    const { moved } = await scriptedMove(page, request);
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
    await expect(preview(page).getByTestId('agent-pass-moves')).toContainText(SWAPPED());
    await expect(preview(page).getByTestId('agent-pass-rejected')).toContainText('1 proposed move was blocked');
    await expect(preview(page).locator('[data-metric="openShifts"] td')).toHaveText(['0', '0']);

    // Nothing saved yet: no schedule, cursor where it was.
    let s = await state(request);
    expect(s.schedules).toEqual([]);
    expect(s.meta.rotationCursor).toBe(0);

    await preview(page).getByRole('button', { name: 'Save agent version' }).click();
    await expect(preview(page)).toHaveCount(0);
    await expect(generateCard(page).getByText('1 schedule created so far')).toBeVisible();
    s = await state(request);
    expect(s.agentRuns).toEqual([]);
    expect(s.schedules).toHaveLength(1);
    expect(s.schedules[0].assignments).toContainEqual(moved);
    expect(s.meta.rotationCursor).not.toBe(0);
  });

  test('the run log: admins read it from the schedule, employees get nothing, deleting the schedule deletes it', async ({ page, request, playwright, baseURL }) => {
    await scriptedMove(page, request); // logs a discarded run on the block
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
    await preview(page).getByRole('button', { name: 'Save agent version' }).click();
    await expect(preview(page)).toHaveCount(0);
    const [schedule] = (await state(request)).schedules;
    expect((await state(request)).agentRunLogs, 'not on /api/state').toBeUndefined();

    await page.locator('.tab', { hasText: 'Schedule' }).click();
    await page.getByTestId('agent-run-logs-open').click();
    const logs = page.getByRole('dialog', { name: 'Agent pass logs' }).getByTestId('agent-run-log');
    await expect(logs).toHaveCount(2);
    await expect(logs.nth(0)).toHaveAttribute('data-outcome', 'discarded');
    const saved = logs.nth(1);
    await expect(saved).toHaveAttribute('data-outcome', 'saved agent version');
    await saved.locator('summary').click();
    await expect(saved).toContainText('Started by Admin');
    await expect(saved).toContainText('Model: claude-opus-5-5');
    await expect(saved).toContainText('Limits: 300 moves, 40 turns, 15 minutes');
    await expect(saved.getByTestId('agent-run-log-moves')).toContainText(SWAPPED());
    await expect(saved.getByTestId('agent-run-log-rejected')).toContainText('Blocked:');
    await expect(saved.locator('[data-metric="openShifts"] td')).toHaveText(['0', '0']);

    const bea = await playwright.request.newContext({ baseURL });
    expect((await bea.post('/api/dev/impersonate', { data: { userId: 'u-bea' } })).ok()).toBeTruthy();
    expect((await bea.get(`/api/agent-run-logs?scheduleId=${schedule.id}`)).status()).toBe(403);
    await bea.dispose();

    expect((await request.delete(`/api/schedules/${schedule.id}`)).ok()).toBeTruthy();
    const left = await (await request.get('/api/agent-run-logs')).json();
    expect(left.map((l) => [l.outcome, l.scheduleId])).toEqual([['discarded', null]]);
  });

  test('the preview compares every figure side by side and lists each person\'s moves', async ({ page, request }) => {
    await scriptedMove(page, request);
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
    const compare = preview(page).getByTestId('agent-pass-compare');
    await expect(compare.locator('tbody th')).toHaveText([
      'Preferred-off days honoured (full claim)', 'Preferred-off days honoured (over the outlier cap)',
      'Unaffordable must-off days kept off', 'Vacation charges', 'Uncovered shortfall', 'Open shifts',
      'Distance from overnight targets (shifts)', 'Shift-type switches within runs', 'Holidays worked this year (fewest–most)',
    ]);
    // The seed asks for no days off and has no holidays.
    await expect(compare.locator('[data-metric="preferredOffFull"] td')).toHaveText(['0 of 0', '0 of 0']);
    await expect(compare.locator('[data-metric="holidaySpread"] td')).toHaveText(['0–0', '0–0']);
    await expect(compare.locator('[data-metric="vacationCharges"] td')).toHaveText(['0', '0']);
    await expect(compare.locator('[data-metric="runSwitches"] td')).toHaveText([/^\d+$/, /^\d+$/]);

    // The one move touches Bea and Cy: each lists it with the agent's reason.
    const people = preview(page).getByTestId('agent-pass-person');
    await expect(people).toHaveCount(2);
    for (const id of ['u-bea', 'u-cy']) {
      const person = preview(page).locator(`[data-person="${id}"]`);
      await expect(person).toContainText('1 move');
      await expect(person).toContainText(SWAPPED());
    }
    await expect(preview(page).locator('[data-person="u-bea"] h4')).toContainText('Bea');
  });

  test('build, preview, save generator draft', async ({ page, request }) => {
    const { draft } = await scriptedMove(page, request);
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-moves')).toContainText('Cy prefers days');
    await preview(page).getByRole('button', { name: 'Save generator draft' }).click();
    await expect(preview(page)).toHaveCount(0);
    const s = await state(request);
    expect(s.agentRuns).toEqual([]);
    expect(s.schedules[0].assignments).toEqual(draft.assignments);
  });

  test('build, preview, discard: nothing is saved', async ({ page, request }) => {
    await scriptedMove(page, request);
    await page.reload();
    await runWithAgent(page);
    page.once('dialog', (dialog) => dialog.accept());
    await preview(page).getByRole('button', { name: 'Discard' }).click();
    await expect(preview(page)).toHaveCount(0);
    const s = await state(request);
    expect(s.agentRuns).toEqual([]);
    expect(s.schedules).toEqual([]);
    expect(s.meta.rotationCursor).toBe(0);

    // No schedule was saved, so the block's logs are read from the Generate Schedule card.
    const unsaved = generateCard(page).getByTestId('unsaved-agent-run-logs');
    await expect(unsaved.locator('li')).toHaveCount(1);
    await unsaved.getByRole('button', { name: 'Logs' }).click();
    const logs = page.getByTestId('agent-run-log');
    await expect(logs).toHaveCount(2);
    await expect(logs.nth(0)).toHaveAttribute('data-outcome', 'discarded');
    await expect(logs.nth(1)).toHaveAttribute('data-outcome', 'discarded');
  });

  test('the run goes on with the modal closed; the block is held until it is saved', async ({ page, request }) => {
    await scriptedMove(page, request, { turnMs: 1500 });
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('Agent pass running');
    await preview(page).getByRole('button', { name: 'Close' }).click();
    await expect(generateCard(page).getByTestId('agent-run-state')).toHaveText(' · Agent pass running');
    // The Schedule tab's schedules view shows it for the block too.
    await page.locator('.tab', { hasText: 'Schedule' }).click();
    await expect(page.getByTestId('schedules-agent-runs').getByTestId('agent-run-state')).toHaveText('Agent pass running');

    // Building the block again is refused while the run is pending.
    await toConfirm(page);
    await buildModal(page).getByRole('button', { name: 'Run', exact: true }).click();
    await expect(buildModal(page).getByRole('alert')).toHaveText(PENDING);
    await buildModal(page).getByRole('button', { name: 'Cancel' }).click();

    await expect(generateCard(page).getByTestId('agent-run-state')).toHaveText(' · Agent pass ready to review', { timeout: 15_000 });
    await generateCard(page).getByRole('button', { name: 'Review' }).click();
    await expect(preview(page).getByRole('button', { name: 'Save agent version' })).toBeVisible();
  });

  test('a stale preview cannot be saved', async ({ page, request }) => {
    await scriptedMove(page, request);
    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
    // Something the build read changes: a preferred-off day.
    expect((await request.post('/api/timeoff', { data: { date: TODAY, type: 'preferred' } })).ok()).toBeTruthy();
    await preview(page).getByRole('button', { name: 'Save agent version' }).click();
    await expect(preview(page).getByRole('alert')).toHaveText(STALE);
    await preview(page).getByRole('button', { name: 'Save generator draft' }).click();
    await expect(preview(page).getByRole('alert')).toHaveText(STALE);
    expect((await state(request)).schedules).toEqual([]);
  });

  // #125: under the test hooks the screener is the Claude stub, scripted
  // here; the scripted agent quotes the note its brief carries ({note:…}).
  test("an unscreened note is screened before the run and reaches the agent; a move's reason cites it", async ({ page, request }) => {
    const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
    const users = SEED.users.map((u) => (u.id === 'u-cy' ? { ...u, preferenceNote: { text: 'Days suit me best', status: 'unscreened' } } : u));
    expect((await request.post('/api/test/reset', { data: { ...SEED, users, settings: { ...SEED.settings, cadence } } })).ok()).toBeTruthy();
    expect((await request.put('/api/anthropic-key', { data: { key: KEY } })).ok()).toBeTruthy();
    const passed = { content: [{ type: 'text', text: JSON.stringify({ outcome: 'passed', reason: '' }) }] };
    expect((await request.post('/api/test/claude', { data: { replies: [passed] } })).ok()).toBeTruthy();

    // The first run (learning the draft) screens the note before the agent starts.
    await scriptedMove(page, request, {}, "Cy's note: '{note:u-cy}'");
    const cy = (await state(request)).users.find((u) => u.id === 'u-cy');
    expect(cy.preferenceNote.status).toBe('passed');

    await page.reload();
    await runWithAgent(page);
    await expect(preview(page).getByTestId('agent-pass-status')).toContainText('finished');
    await expect(preview(page).getByTestId('agent-pass-moves')).toContainText(SWAPPED("Cy's note: 'Days suit me best'"));
  });

  test('run instructions: names it can\'t match are warned about; kept on the run, never for the next', async ({ page, request }) => {
    await runWithAgent(page, 'Give Cy the day shifts. Keep Zed off nights.');
    await expect(preview(page).getByTestId('agent-pass-instruction-warnings')).toContainText("Couldn't match a name: 'Zed'");
    await expect(preview(page).getByTestId('agent-pass-instruction-warnings')).not.toContainText('Cy');
    const [run] = (await state(request)).agentRuns;
    expect(run.runInstructions).toBe('Give Cy the day shifts. Keep Zed off nights.');
    expect((await request.delete(`/api/agent-runs/${run.id}`)).ok()).toBeTruthy();

    // Opened again: the run instructions start empty.
    await page.reload();
    await toConfirm(page);
    await agentPassBox(page).check();
    await expect(buildModal(page).getByTestId('agent-run-instructions')).toHaveValue('');
    await buildModal(page).getByRole('button', { name: 'Run', exact: true }).click();
    await expect(preview(page)).toBeVisible();
    expect((await state(request)).agentRuns[0].runInstructions).toBe('');
    await expect(preview(page).getByTestId('agent-pass-instruction-warnings')).toHaveCount(0);
  });
});
