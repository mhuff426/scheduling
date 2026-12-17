import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// The build-schedule modal (Admin → Generate Schedule → Build schedule): step
// 1 picks the block and included shift types, step 2 the people, step 3
// records their outside shifts, step 4 marks contractor shifts, and the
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
  // Step 3: outside shifts, then step 4: contractor shifts.
  await expect(modal(page).locator('.build-steps li')).toHaveText([
    '1. Block and shift types', '2. People', '3. Outside shifts', '4. Contractor shifts', 'Confirmation',
  ]);
  await expect(modal(page).locator('.build-steps li[aria-current="step"]')).toHaveText('3. Outside shifts');
  await button(page, 'Next').click();
  // Step 4: no contractor shifts by default.
  await expect(modal(page).getByTestId('contractor-count')).toHaveText('0 contractor shifts');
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
  for (let i = 0; i < 4; i++) await button(page, 'Next').click();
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

// Step 2 shows each person's away time overlapping the chosen block.
test('step 2 shows overlapping away time as chips and flags people away for the whole block', async ({ page, request }) => {
  const plus = (n: number) => {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  // Block 1 is today..+13, block 2 is +14..+27.
  const res = await request.post('/api/test/reset', {
    data: {
      ...SEED,
      settings: { ...SEED.settings, cadence },
      awayTime: [
        { id: 'a-bea-conf', userId: 'u-bea', start: plus(2), end: plus(4), label: 'Conference', memo: 'Booked in March' },
        { id: 'a-bea-trip', userId: 'u-bea', start: plus(12), end: plus(16), label: 'Trip' },
        { id: 'a-bea-later', userId: 'u-bea', start: plus(40), end: plus(45), label: 'Later trip' },
        { id: 'a-cy-leave', userId: 'u-cy', start: plus(-3), end: plus(15), label: 'Leave', memo: 'Parental leave' },
        // Away every day but the last, which is a closed holiday: no schedulable day left.
        { id: 'a-admin-course', userId: 'u-admin', start: plus(0), end: plus(12), label: 'Course' },
      ],
      holidays: [{ id: 'h-closed', name: 'Closure', workable: false, recurrence: { type: 'one-off', date: plus(13) } }],
      // A must-off day: never shown in step 2.
      timeOff: [{ id: 'to-bea', userId: 'u-bea', date: plus(7), type: 'vacation' }],
    },
  });
  expect(res.ok()).toBeTruthy();

  await openModal(page);
  await button(page, 'Next').click();

  const row = (name: string) => modal(page).locator('.build-person', { has: page.getByRole('checkbox', { name, exact: true }) });
  const chips = (name: string) => row(name).locator('.chip-away');
  const FLAG = 'Away entire block';

  // Partly overlapping stretches show (dates and label); the one outside the
  // block and the must-off day don't. The memo is the chip's tooltip.
  await expect(chips('Bea')).toHaveCount(2);
  await expect(chips('Bea').filter({ hasText: 'Conference' })).toHaveAttribute('title', 'Booked in March');
  const short = (date: string) => {
    const [, m, day] = date.split('-').map(Number);
    return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${day}`;
  };
  await expect(chips('Bea').filter({ hasText: 'Conference' })).toContainText(`${short(plus(2))} – ${short(plus(4))}`);
  await expect(chips('Bea').filter({ hasText: 'Trip' })).toBeVisible();
  await expect(row('Bea')).not.toContainText(FLAG);

  // Cy's leave covers the whole block (starting before it): flagged, still checked.
  await expect(chips('Cy')).toHaveCount(1);
  await expect(chips('Cy')).toContainText('Leave');
  await expect(chips('Cy')).toHaveAttribute('title', 'Parental leave');
  await expect(row('Cy')).toContainText(FLAG);
  await expect(check(page, 'Cy')).toBeChecked();

  // Admin's course misses only a closed holiday, which has no shifts.
  await expect(chips('Admin')).toHaveCount(1);
  await expect(row('Admin')).toContainText(FLAG);
  await expect(check(page, 'Admin')).toBeChecked();

  // The confirmation carries the flags.
  for (let i = 0; i < 3; i++) await button(page, 'Next').click();
  await expect(modal(page).locator('.build-summary')).toContainText(`${FLAG}: Admin, Cy`);

  // A different block in step 1 updates the chips and the flags.
  for (let i = 0; i < 4; i++) await button(page, 'Back').click();
  await modal(page).getByLabel('Schedule block').selectOption({ index: 1 });
  await button(page, 'Next').click();
  await expect(chips('Bea')).toHaveCount(1);
  await expect(chips('Bea')).toContainText('Trip');
  await expect(chips('Cy')).toHaveCount(1);
  await expect(row('Cy')).not.toContainText(FLAG);
  await expect(chips('Admin')).toHaveCount(0);
  await expect(row('Admin')).not.toContainText(FLAG);
  for (let i = 0; i < 3; i++) await button(page, 'Next').click();
  await expect(modal(page).locator('.build-summary')).not.toContainText(FLAG);
});

// Step 2: each person's Required and Max for this schedule, from their usual
// values, with a "changed" marker and reset; Run keeps them on the schedule
// and leaves the roster alone.
test('step 2 edits Required and Max per person; the schedule keeps them, the roster does not change', async ({ page, request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const users = SEED.users.map((u) => (u.id === 'u-bea' ? { ...u, requiredShifts: 5, maxShiftsOverride: 8 } : u));
  const res = await request.post('/api/test/reset', { data: { ...SEED, users, settings: { ...SEED.settings, cadence } } });
  expect(res.ok()).toBeTruthy();

  await openModal(page);
  await button(page, 'Next').click();

  const required = (name: string) => modal(page).getByRole('spinbutton', { name: `Required for ${name}` });
  const max = (name: string) => modal(page).getByRole('spinbutton', { name: `Max for ${name}` });
  const row = (name: string) => modal(page).locator('.build-person', { has: page.getByRole('checkbox', { name, exact: true }) });

  // Pre-filled with the usual values (blank = none); nothing marked changed.
  await expect(required('Bea')).toHaveValue('5');
  await expect(max('Bea')).toHaveValue('8');
  await expect(required('Cy')).toHaveValue('');
  await expect(max('Cy')).toHaveValue('');
  await expect(modal(page).getByText(/changed \(usual/)).toHaveCount(0);

  // Changing a value marks it with the usual value; reset puts it back.
  await required('Bea').fill('2');
  await expect(row('Bea')).toContainText('changed (usual: 5)');
  await row('Bea').getByRole('button', { name: 'Reset Required for Bea' }).click();
  await expect(required('Bea')).toHaveValue('5');
  await expect(row('Bea')).not.toContainText('changed');

  // Blank Max is no maximum: clearing Bea's is a change from 8.
  await max('Bea').fill('');
  await expect(row('Bea')).toContainText('changed (usual: 8)');
  await max('Cy').fill('3');
  await expect(row('Cy')).toContainText('changed (usual: none)');

  // Not a whole number: Next is disabled with the reason.
  await required('Cy').fill('-1');
  await expect(button(page, 'Next')).toBeDisabled();
  await expect(modal(page).getByText('Required and Max must be whole numbers of 0 or more, or blank.')).toBeVisible();
  await required('Cy').fill('4');
  await expect(row('Cy')).toContainText('changed (usual: none)');

  // An unchecked row is muted as a whole (name, dot, away chips, fields) and
  // its fields are disabled.
  await check(page, 'Admin').uncheck();
  await expect(required('Admin')).toBeDisabled();
  await expect(max('Admin')).toBeDisabled();
  await expect(row('Admin')).toHaveCSS('opacity', '0.55');
  await expect(row('Bea')).toHaveCSS('opacity', '1');
  await check(page, 'Admin').check();
  await expect(required('Admin')).toBeEnabled();
  await expect(row('Admin')).toHaveCSS('opacity', '1');

  // The confirmation highlights the changed values.
  for (let i = 0; i < 3; i++) await button(page, 'Next').click();
  const changed = modal(page).locator('.build-summary .build-changed');
  await expect(changed).toHaveCount(3);
  await expect(changed.filter({ hasText: 'Bea' })).toContainText('Max none (usual: 8)');
  await expect(changed.filter({ hasText: 'Cy' }).filter({ hasText: 'Required' })).toContainText('Required 4 (usual: none)');
  await expect(changed.filter({ hasText: 'Cy' }).filter({ hasText: 'Max' })).toContainText('Max 3 (usual: none)');

  await button(page, 'Run').click();
  await expect(modal(page)).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);

  const state = await (await request.get('/api/state')).json();
  expect(state.schedules[0].personValues).toEqual({
    'u-admin': { requiredShifts: null, shiftMaximum: null },
    'u-bea': { requiredShifts: 5, shiftMaximum: null },
    'u-cy': { requiredShifts: 4, shiftMaximum: 3 },
  });
  // The roster's usual values are untouched.
  const bea = state.users.find((u) => u.id === 'u-bea');
  expect([bea.requiredShifts, bea.maxShiftsOverride]).toEqual([5, 8]);
  const cy = state.users.find((u) => u.id === 'u-cy');
  expect([cy.requiredShifts ?? null, cy.maxShiftsOverride ?? null]).toEqual([null, null]);
});

// Step 4 lists every seat of the block in a calendar; seats marked as
// contractor shifts are left alone by the generator and shown, labelled, on
// the Schedule tab to everyone.
test('step 4 marks and names contractor shifts; going back drops them with a notice; Run shows them on the Schedule tab', async ({ page, request }) => {
  const plus = (n: number) => {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  // The Day needs two people; the block's 4th day is a closed holiday.
  const res = await request.post('/api/test/reset', {
    data: {
      ...SEED,
      settings: { ...SEED.settings, cadence },
      shiftTypes: SEED.shiftTypes.map((s) => (s.id === 's-day' ? { ...s, staffRequired: 2 } : s)),
      holidays: [{ id: 'h-closed', name: 'Closure', workable: false, recurrence: { type: 'one-off', date: plus(3) } }],
    },
  });
  expect(res.ok()).toBeTruthy();

  const DAY = 'Day · 8am–4pm';
  const EVE = 'Evening · 4pm–10pm';
  const cell = (date: string) => modal(page).locator(`.cal-cell[data-date="${date}"]`);
  const mark = (date: string, seat: string) => cell(date).getByRole('button', { name: `Contractor: ${seat}` }).first().click();
  const names = (date: string, seat: string) => cell(date).getByRole('textbox', { name: `Contractor name: ${seat}` });
  const count = () => modal(page).getByTestId('contractor-count');
  const notice = () => modal(page).locator('.build-notice');
  const toStep4 = async () => { for (let i = 0; i < 3; i++) await button(page, 'Next').click(); };
  const toStep1 = async () => { for (let i = 0; i < 3; i++) await button(page, 'Back').click(); };

  await openModal(page);
  await toStep4();

  // One line per seat: two Day seats and one Evening; a closed holiday has none.
  await expect(cell(TODAY).getByRole('button', { name: `Contractor: ${DAY}` })).toHaveCount(2);
  await expect(cell(TODAY).getByRole('button', { name: `Contractor: ${EVE}` })).toHaveCount(1);
  await expect(cell(plus(3)).getByRole('button', { name: /Contractor/ })).toHaveCount(0);
  await expect(count()).toHaveText('0 contractor shifts');

  // Mark both Day seats today (one named) and today's Evening; release one.
  await mark(TODAY, DAY);
  await names(TODAY, DAY).fill('Dana');
  await mark(TODAY, DAY);
  await expect(names(TODAY, DAY).nth(1)).toHaveAttribute('placeholder', 'Contractor');
  await mark(TODAY, EVE);
  await expect(count()).toHaveText('3 contractor shifts');
  await expect(cell(TODAY).getByRole('button', { name: `Contractor: ${DAY}` })).toHaveCount(0);
  await cell(TODAY).getByRole('button', { name: `Release contractor shift: ${DAY}` }).nth(1).click();
  await expect(count()).toHaveText('2 contractor shifts');
  await expect(names(TODAY, DAY)).toHaveValue('Dana');
  await mark(TODAY, DAY);
  await expect(count()).toHaveText('3 contractor shifts');

  // Unchecking a shift type drops only its contractor shifts.
  await toStep1();
  await check(page, EVE).uncheck();
  await expect(notice()).toHaveText('1 contractor shift removed');
  await check(page, EVE).check();
  await toStep4();
  await expect(count()).toHaveText('2 contractor shifts');
  await expect(names(TODAY, DAY).first()).toHaveValue('Dana');

  // Picking a different block clears them all.
  await toStep1();
  await modal(page).getByLabel('Schedule block').selectOption({ index: 1 });
  await expect(notice()).toHaveText('2 contractor shifts removed');
  await modal(page).getByLabel('Schedule block').selectOption({ index: 0 });
  await expect(notice()).toHaveCount(0);
  await toStep4();
  await expect(count()).toHaveText('0 contractor shifts');

  // Mark again: a fully contracted Day (Dana and an unnamed contractor) and Eli on the next Evening.
  await mark(TODAY, DAY);
  await names(TODAY, DAY).fill('Dana');
  await mark(TODAY, DAY);
  await mark(plus(1), EVE);
  await names(plus(1), EVE).fill('Eli');

  // The confirmation lists them by date.
  await button(page, 'Next').click();
  const summary = modal(page).locator('.build-summary');
  await expect(summary).toContainText('Contractor shifts (3)');
  const listed = summary.locator('.contractor-list li');
  await expect(listed).toHaveCount(3);
  await expect(listed.nth(0)).toContainText('Day · Dana');
  await expect(listed.nth(1)).toContainText('Day · Contractor');
  await expect(listed.nth(2)).toContainText('Evening · Eli');

  await button(page, 'Run').click();
  await expect(modal(page)).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);

  // Saved as contractor shifts; the generator filled only the other seats.
  const { schedules } = await (await request.get('/api/state')).json();
  const [schedule] = schedules;
  expect(schedule.contractorShifts).toEqual([
    { date: TODAY, shiftTypeId: 's-day', label: 'Dana' },
    { date: TODAY, shiftTypeId: 's-day', label: null },
    { date: plus(1), shiftTypeId: 's-eve', label: 'Eli' },
  ]);
  const held = [...schedule.assignments, ...schedule.unfilled];
  expect(held.filter((s) => s.date === TODAY && s.shiftTypeId === 's-day')).toHaveLength(0);
  expect(held.filter((s) => s.date === plus(1) && s.shiftTypeId === 's-eve')).toHaveLength(0);

  // The Schedule tab labels them, for admins and employees alike (the month
  // shown is the block's first; tomorrow may fall in the next month).
  await page.locator('.tab', { hasText: 'Schedule' }).click();
  const chips = page.locator('.chip-contractor');
  await expect(chips.filter({ hasText: 'Dana · Day' })).toHaveCount(1);
  await expect(chips.filter({ hasText: 'Contractor · Day' })).toHaveCount(1);
  if (plus(1).slice(0, 7) === TODAY.slice(0, 7)) await expect(chips.filter({ hasText: 'Eli · Evening' })).toHaveCount(1);
  await page.locator('.user-switch select').selectOption('u-bea');
  await expect(page.locator('.user-switch select')).toHaveValue('u-bea');
  await page.locator('.tab', { hasText: 'Schedule' }).click();
  await expect(chips.filter({ hasText: 'Dana · Day' })).toHaveCount(1);
  await expect(chips.filter({ hasText: 'Contractor · Day' })).toHaveCount(1);
});

// The confirmation compares the counting seats left to fill (standby and
// contractor shifts excluded) with the included people's required shifts.
// Fewer seats: a ⚠ warning (Run stays enabled). More seats: a neutral status
// line saying how many will be left open for people to pick up. Equal: neither.
test('the confirmation warns when a block has fewer seats than required shifts and says how many will be left open when it has more', async ({ page, request }) => {
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  // 14 days × (Day + Evening) = 28 counting seats; the On-call standby seats don't count.
  const onCall = { ...SEED.shiftTypes[0], id: 's-oncall', name: 'On-call', startTime: '22:00', endTime: '23:00', standby: true };
  const usual = { 'u-admin': 6, 'u-bea': 12, 'u-cy': 12 };
  const res = await request.post('/api/test/reset', {
    data: {
      ...SEED,
      settings: { ...SEED.settings, cadence },
      shiftTypes: [...SEED.shiftTypes, onCall],
      users: SEED.users.map((u) => ({ ...u, requiredShifts: usual[u.id] })),
    },
  });
  expect(res.ok()).toBeTruthy();

  const warning = () => modal(page).getByTestId('capacity-warning');
  const openSeats = () => modal(page).getByTestId('capacity-open-seats');
  const summary = () => modal(page).locator('.build-summary');
  const next = async (n: number) => { for (let i = 0; i < n; i++) await button(page, 'Next').click(); };
  const back = async (n: number) => { for (let i = 0; i < n; i++) await button(page, 'Back').click(); };

  // 30 required shifts for 28 seats.
  await openModal(page);
  await next(4);
  await expect(warning()).toContainText('28 seats to fill');
  await expect(warning()).toContainText('30 required shifts');
  await expect(warning()).toContainText('⚠');
  await expect(openSeats()).toHaveCount(0);
  await expect(button(page, 'Run')).toBeEnabled();

  // Unchecked people don't count: without Admin, 24 required for 28 seats
  // leaves 4 open. Information, not a warning.
  await back(3);
  await check(page, 'Admin').uncheck();
  await next(3);
  await expect(summary()).toBeVisible();
  await expect(warning()).toHaveCount(0);
  await expect(openSeats()).toHaveText('28 seats, 24 required shifts: 4 will be left open for people to pick up.');
  await expect(openSeats()).not.toContainText('⚠');

  // Admin back in with Required 4: 28 required for 28 seats, neither line.
  await back(3);
  await check(page, 'Admin').check();
  await modal(page).getByRole('spinbutton', { name: 'Required for Admin' }).fill('4');
  await next(3);
  await expect(summary()).toBeVisible();
  await expect(warning()).toHaveCount(0);
  await expect(openSeats()).toHaveCount(0);

  // A contractor shift on Day takes a seat (27 < 28); one on the standby On-call changes nothing.
  await back(1);
  const cell = modal(page).locator(`.cal-cell[data-date="${TODAY}"]`);
  await cell.getByRole('button', { name: 'Contractor: Day · 8am–4pm' }).click();
  await cell.getByRole('button', { name: 'Contractor: On-call · 10pm–11pm' }).click();
  await next(1);
  await expect(warning()).toContainText('27 seats to fill');
  await expect(warning()).toContainText('28 required shifts');
  await expect(openSeats()).toHaveCount(0);

  // Run still builds the schedule.
  await button(page, 'Run').click();
  await expect(modal(page)).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);
  const { schedules } = await (await request.get('/api/state')).json();
  expect(schedules).toHaveLength(1);
});

// Rebuild (Admin → Generate Schedule → Upcoming schedules): the modal opens
// pre-filled from the schedule on its fixed block, lists what Run discards and
// waits for "I understand"; a change on the schedule meanwhile is refused as
// stale with the entries kept, and running again replaces the schedule.
test('Rebuild from the admin list: pre-filled, discards acknowledged, stale refused, then replaced', async ({ page, request }) => {
  const plus = (n: number) => {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  // Block 0 (started today) and block 1 (starts in two weeks). Block 1's
  // schedule includes Day and a since-deleted type, Admin and Bea (Cy is
  // left out), Bea with Required 3 / Max 4 for it, and three contractor
  // shifts, two of them on one one-seat Day; it has a trade and Bea's
  // extra-day election.
  const schedule = (id: string, start: number, extra = {}) => ({
    id, startDate: plus(start), endDate: plus(start + 13), createdAt: '2020-01-01T00:00:00Z',
    userIds: ['u-admin', 'u-bea'], assignments: [], unfilled: [], ...extra,
  });
  const upcoming = schedule('sch-up', 14, {
    version: 3,
    shiftTypeIds: ['s-day', 's-gone'],
    personValues: { 'u-admin': { requiredShifts: null, shiftMaximum: null }, 'u-bea': { requiredShifts: 3, shiftMaximum: 4 } },
    assignments: [{ userId: 'u-admin', date: plus(20), shiftTypeId: 's-day' }],
    contractorShifts: [
      { date: plus(15), shiftTypeId: 's-day', label: 'Dana' },
      { date: plus(16), shiftTypeId: 's-day', label: null },
      { date: plus(16), shiftTypeId: 's-day', label: 'Extra' },
    ],
    extraElections: { 'u-bea': { vacationByYear: {}, incentive: 1 } },
  });
  const trade = {
    id: 'tr-1', scheduleId: 'sch-up', type: 'open', status: 'cancelled', fromUserId: 'u-bea',
    offered: { date: plus(21), shiftTypeId: 's-day' }, toUserId: null, requested: null, responses: [],
    claimedBy: null, createdAt: '2020-01-01T00:00:00Z', resolvedAt: '2020-01-01T00:00:00Z',
  };
  const res = await request.post('/api/test/reset', {
    data: { ...SEED, settings: { ...SEED.settings, cadence }, schedules: [schedule('sch-now', 0), upcoming], trades: [trade] },
  });
  expect(res.ok()).toBeTruthy();

  // Only the schedule whose block hasn't started is listed.
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  const list = generateCard(page).locator('.rebuild-list li');
  await expect(list).toHaveCount(1);
  await list.getByRole('button', { name: 'Rebuild' }).click();
  const dialog = page.getByRole('dialog', { name: 'Rebuild schedule' });
  const next = () => dialog.getByRole('button', { name: 'Next', exact: true }).click();

  // Step 1: the block is fixed; the schedule's shift types, with what the
  // pre-fill dropped.
  await expect(dialog.locator('.build-notice')).toHaveText(
    '1 deleted shift type left out · 1 contractor shift removed (no seat left for them)'
  );
  await expect(dialog.getByRole('combobox')).toHaveCount(0);
  await expect(dialog.getByText('a rebuild keeps its block')).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: 'Day · 8am–4pm' })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Evening · 4pm–10pm' })).not.toBeChecked();
  await next();

  // Step 2: the schedule's people and its own Required/Max, marked as changed.
  await expect(dialog.getByRole('checkbox', { name: 'Admin', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Bea', exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: 'Cy', exact: true })).not.toBeChecked();
  await expect(dialog.getByRole('spinbutton', { name: 'Required for Bea' })).toHaveValue('3');
  await expect(dialog.getByRole('spinbutton', { name: 'Max for Bea' })).toHaveValue('4');
  await expect(dialog.getByText('changed (usual: none)')).toHaveCount(2);
  await dialog.getByRole('spinbutton', { name: 'Max for Bea' }).fill('5');
  await next();
  await next(); // Step 3: outside shifts.

  // Step 4: the contractor shifts that still have a seat.
  await expect(dialog.getByTestId('contractor-count')).toHaveText('2 contractor shifts');
  await next();

  // Confirmation: the discards, and Run waits for "I understand".
  const discards = dialog.getByTestId('rebuild-discards');
  await expect(discards).toContainText('1 trade, 1 extra-day election and 0 giveaway vacation charges');
  const run = dialog.getByRole('button', { name: 'Run', exact: true });
  await expect(run).toBeDisabled();
  await dialog.getByRole('checkbox', { name: 'I understand' }).check();
  await expect(run).toBeEnabled();

  // Meanwhile Admin offers a shift of theirs on the schedule: Run is refused
  // as stale, the modal says the schedule changed and what Run now discards,
  // and keeps everything entered (the notice stays while the admin reviews).
  const posted = await request.post('/api/trades', {
    data: { scheduleId: 'sch-up', type: 'open', offered: { date: plus(20), shiftTypeId: 's-day' } },
  });
  expect(posted.ok()).toBeTruthy();
  await run.click();
  await expect(dialog.getByRole('alert')).toHaveText('This schedule changed since you started rebuilding — review and run again');
  const staleNotice = dialog.getByTestId('rebuild-stale');
  await expect(staleNotice).toHaveText(
    'Someone changed this schedule while you were rebuilding. Run now discards 2 trades, 1 extra-day election and 0 giveaway vacation charges. ' +
    'Review your entries and the schedule, then run again.'
  );
  await expect(discards).toContainText('2 trades');
  await expect(dialog.getByRole('checkbox', { name: 'I understand' })).not.toBeChecked();
  for (let i = 0; i < 3; i++) await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(staleNotice).toBeVisible();
  await expect(dialog.getByRole('spinbutton', { name: 'Max for Bea' })).toHaveValue('5');
  for (let i = 0; i < 3; i++) await next();

  // Reviewed: run again, and the schedule is replaced.
  await dialog.getByRole('checkbox', { name: 'I understand' }).check();
  await run.click();
  await expect(dialog).toHaveCount(0);
  const { schedules, trades } = await (await request.get('/api/state')).json();
  expect(schedules).toHaveLength(2);
  const rebuilt = schedules.find((s) => s.id === 'sch-up');
  expect(rebuilt.startDate).toBe(plus(14));
  expect(rebuilt.version).toBe(5);
  expect(rebuilt.shiftTypeIds).toEqual(['s-day']);
  expect(rebuilt.userIds).toEqual(['u-admin', 'u-bea']);
  expect(rebuilt.personValues['u-bea']).toEqual({ requiredShifts: 3, shiftMaximum: 5 });
  expect(rebuilt.contractorShifts).toEqual([
    { date: plus(15), shiftTypeId: 's-day', label: 'Dana' },
    { date: plus(16), shiftTypeId: 's-day', label: null },
  ]);
  expect(rebuilt.extraElections).toEqual({});
  expect(trades.filter((t) => t.scheduleId === 'sch-up')).toEqual([]);
  expect(rebuilt.assignments.length + rebuilt.unfilled.length).toBe(12);
});

// Step 3, Outside shifts: a calendar of the block for one included person at
// a time, with the "Add type" dropdown limited to the outside shift types
// their roles allow. Recording is saved straight away (a cancelled build
// keeps it); the calendar shows every included person's outside shifts,
// whoever recorded them, hatched.
// Block 1 (in two weeks) is the one built: block 0 is already saved, with Bea
// on a Night that ends at 6am on block 1's first day.
const plusDays = (n: number) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
};
const OUTSIDE_TYPES = [
  { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'] },
  { id: 'ost-float', name: 'Float', startTime: '07:00', endTime: '15:00', allowedRoles: [] },
];
// `extra` overrides the seed; its schedules are added to the saved one.
async function resetWithOutsideShifts(request, extra: Record<string, unknown> = {}) {
  const { schedules: more = [], ...rest } = extra as { schedules?: unknown[] };
  const cadence = { anchorDate: TODAY, lengthUnit: 'weeks', lengthValue: 2 };
  const night = { ...SEED.shiftTypes[0], id: 's-night', name: 'Night', startTime: '22:00', endTime: '06:00', retired: true };
  const saved = {
    id: 'sch-now', startDate: TODAY, endDate: plusDays(13), createdAt: '2020-01-01T00:00:00Z',
    userIds: ['u-admin', 'u-bea', 'u-cy'], shiftTypeIds: ['s-night'],
    assignments: [{ userId: 'u-bea', date: plusDays(13), shiftTypeId: 's-night' }], unfilled: [],
  };
  const res = await request.post('/api/test/reset', {
    data: {
      ...SEED,
      settings: { ...SEED.settings, cadence },
      roles: [...SEED.roles, { id: 'role-er', name: 'ER' }],
      users: SEED.users.map((u) => (u.id === 'u-bea' ? { ...u, roles: [...u.roles, 'role-er'] } : u)),
      shiftTypes: [...SEED.shiftTypes, night],
      outsideShiftTypes: OUTSIDE_TYPES,
      ...rest,
      schedules: [saved, ...more],
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

test('step 3 records and removes outside shifts for included people, saved straight away', async ({ page, request }) => {
  // Cy recorded a Float on block 1's third day herself.
  await resetWithOutsideShifts(request, {
    outsideShifts: [{ id: 'os-cy', userId: 'u-cy', date: plusDays(16), outsideShiftTypeId: 'ost-float' }],
  });
  const person = () => modal(page).getByRole('combobox', { name: 'Person' });
  const addType = () => modal(page).getByRole('combobox', { name: 'Add type' });
  const cell = (date: string) => modal(page).locator(`.cal-cell[data-date="${date}"]`);
  const line = (name: string) => modal(page).locator('.outside-line', { hasText: name });
  const settled = () => expect(page.locator('body[data-saving]')).toHaveCount(0);

  await openModal(page);
  await expect(modal(page).getByLabel('Schedule block')).toHaveValue('1');
  await button(page, 'Next').click();
  await check(page, 'Admin').uncheck();
  await modal(page).getByRole('spinbutton', { name: 'Required for Bea' }).fill('3');
  await button(page, 'Next').click();

  // Only included people; Bea first. Cy's own outside shift shows, hatched.
  await expect(person().locator('option')).toHaveText(['Bea', 'Cy']);
  await expect(cell(plusDays(16)).locator('.chip-outside')).toHaveText(/Cy · Float/);
  const background = await cell(plusDays(16)).locator('.chip-outside').evaluate((el) => getComputedStyle(el).backgroundImage);
  expect(background).toContain('repeating-linear-gradient');
  await expect(line('Cy')).toContainText('1 outside shift');

  // Bea's roles allow both types; Cy's only Float, so switching to Cy resets
  // the selection, and it stays reset on switching back.
  await expect(addType().locator('option')).toHaveText(['ER night', 'Float']);
  await addType().selectOption({ label: 'ER night' });
  await person().selectOption({ label: 'Cy' });
  await expect(addType().locator('option')).toHaveText(['Float']);
  await expect(addType()).toHaveValue('ost-float');
  await person().selectOption({ label: 'Bea' });
  await expect(addType()).toHaveValue('ost-float');

  // Bea: an ER night on two dates; her count shows beside her Required.
  await addType().selectOption({ label: 'ER night' });
  await cell(plusDays(18)).click();
  await expect(cell(plusDays(18)).locator('.chip-outside')).toHaveText(/Bea · ER night/);
  await settled();
  await cell(plusDays(19)).click();
  await expect(cell(plusDays(19)).locator('.chip-outside')).toHaveText(/Bea · ER night/);
  await settled();
  await expect(line('Bea')).toContainText('2 outside shifts');
  await expect(line('Bea')).toContainText('Required 3');

  // A clash is refused inline: Bea's saved Night ends at 6am on the block's first day.
  await addType().selectOption({ label: 'Float' });
  await cell(plusDays(14)).click();
  await expect(modal(page).getByRole('alert')).toContainText("clashes with Bea's Night shift");
  await expect(cell(plusDays(14)).locator('.chip-outside')).toHaveCount(0);
  await expect(page.locator('.banner.error')).toHaveCount(0);

  // A click on a date with the person's outside shift removes it; Cy's date
  // is someone else's, so for Bea it records hers alongside.
  await cell(plusDays(19)).click();
  await expect(cell(plusDays(19)).locator('.chip-outside')).toHaveCount(0);
  await settled();
  await expect(modal(page).getByRole('alert')).toHaveCount(0);
  await cell(plusDays(16)).click();
  await expect(cell(plusDays(16)).locator('.chip-outside')).toHaveCount(2);
  await settled();

  // Cancelling the build keeps them: they were saved.
  await button(page, 'Cancel').click();
  const { outsideShifts } = await (await request.get('/api/state')).json();
  expect(outsideShifts.map((o) => [o.userId, o.date, o.outsideShiftTypeId]).sort()).toEqual([
    ['u-bea', plusDays(16), 'ost-float'],
    ['u-bea', plusDays(18), 'ost-er'],
    ['u-cy', plusDays(16), 'ost-float'],
  ]);
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  for (let i = 0; i < 2; i++) await button(page, 'Next').click();
  await expect(cell(plusDays(18)).locator('.chip-outside')).toHaveText(/Bea · ER night/);
});

test('step 3 flags people whose schedulable days fall below their required shifts, with a way back to People', async ({ page, request }) => {
  // Block 1 has 14 days with shifts; Bea has outside shifts on two of them.
  await resetWithOutsideShifts(request, {
    outsideShifts: [plusDays(20), plusDays(21)].map((date, i) => ({ id: `os-${i}`, userId: 'u-bea', date, outsideShiftTypeId: 'ost-er' })),
  });
  const required = () => modal(page).getByRole('spinbutton', { name: 'Required for Bea' });
  const line = (name: string) => modal(page).locator('.outside-line', { hasText: name });
  const flag = (name: string) => line(name).locator('.away-flag');

  await openModal(page);
  await button(page, 'Next').click();
  await required().fill('13');
  await button(page, 'Next').click();
  await expect(line('Bea')).toContainText('2 outside shifts');
  await expect(flag('Bea')).toHaveText('Only 12 schedulable days for 13 required shifts');
  await expect(flag('Cy')).toHaveCount(0);
  // The flag informs: Next stays enabled.
  await expect(button(page, 'Next')).toBeEnabled();

  await line('Bea').getByRole('button', { name: 'Back to People' }).click();
  await expect(required()).toHaveValue('13');
  await required().fill('12');
  await button(page, 'Next').click();
  await expect(line('Bea')).toContainText('Required 12');
  await expect(flag('Bea')).toHaveCount(0);
});

// In a Rebuild (#149), an outside shift that clashes only with the schedule
// being rebuilt is held: shown as pending, not saved. Cancel drops it and
// leaves the old schedule as it was; Run builds around it and saves it with
// the rebuilt schedule. One clashing with a different saved schedule is
// still refused.
test('a rebuild holds an outside shift that clashes only with it, drops it on cancel, saves it on Run', async ({ page, request }) => {
  const upcoming = {
    id: 'sch-up', startDate: plusDays(14), endDate: plusDays(27), createdAt: '2020-01-01T00:00:00Z', version: 1,
    userIds: ['u-admin', 'u-bea', 'u-cy'], shiftTypeIds: ['s-day'],
    assignments: [{ userId: 'u-bea', date: plusDays(18), shiftTypeId: 's-day' }], unfilled: [],
  };
  // Block 0's schedule (Bea's Night ending on block 1's first day) stays saved.
  await resetWithOutsideShifts(request, { schedules: [upcoming] });

  const dialog = page.getByRole('dialog', { name: 'Rebuild schedule' });
  const next = () => dialog.getByRole('button', { name: 'Next', exact: true }).click();
  const addType = () => dialog.getByRole('combobox', { name: 'Add type' });
  const cell = (date: string) => dialog.locator(`.cal-cell[data-date="${date}"]`);
  const settled = () => expect(page.locator('body[data-saving]')).toHaveCount(0);
  const saved = async () => (await (await request.get('/api/state')).json()).outsideShifts
    .map((o) => [o.userId, o.date, o.outsideShiftTypeId]);
  async function openRebuild() {
    await generateCard(page).locator('.rebuild-list li').getByRole('button', { name: 'Rebuild' }).click();
    await expect(dialog).toBeVisible();
    await next();
    await next();
    await expect(dialog.locator('.build-steps li[aria-current="step"]')).toHaveText('3. Outside shifts');
    await dialog.getByRole('combobox', { name: 'Person' }).selectOption({ label: 'Bea' });
  }

  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await openRebuild();

  // Bea works Day on the 18th in the schedule being rebuilt: an ER night that
  // day is held, shown as pending, and not saved.
  await addType().selectOption({ label: 'ER night' });
  await cell(plusDays(18)).click();
  await settled();
  await expect(cell(plusDays(18)).locator('.chip-outside')).toHaveText(/Bea · ER night · pending/);
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(dialog.locator('.outside-line', { hasText: 'Bea' })).toContainText('1 outside shift');
  expect(await saved()).toEqual([]);

  // A clash with a different saved schedule (block 0's Night) is still refused.
  await addType().selectOption({ label: 'Float' });
  await cell(plusDays(14)).click();
  await expect(dialog.getByRole('alert')).toContainText("clashes with Bea's Night shift");
  await expect(cell(plusDays(14)).locator('.chip-outside')).toHaveCount(0);

  // Cancel drops the held one; the old schedule is untouched.
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await saved()).toEqual([]);
  const after = (await (await request.get('/api/state')).json()).schedules.find((s) => s.id === 'sch-up');
  expect([after.version, after.assignments]).toEqual([1, upcoming.assignments]);
  await openRebuild();
  await expect(cell(plusDays(18)).locator('.chip-outside')).toHaveCount(0);

  // Held again, then Run: the rebuilt schedule plans around it and saves it.
  await addType().selectOption({ label: 'ER night' });
  await cell(plusDays(18)).click();
  await settled();
  await expect(cell(plusDays(18)).locator('.chip-outside')).toHaveText(/pending/);
  await next();
  await next();
  await dialog.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await saved()).toEqual([['u-bea', plusDays(18), 'ost-er']]);
  const rebuilt = (await (await request.get('/api/state')).json()).schedules.find((s) => s.id === 'sch-up');
  expect(rebuilt.version).toBe(2);
  // Not on the ER night's day, nor the morning after it ends at 7am.
  expect(rebuilt.assignments.filter((a) => a.userId === 'u-bea' && [plusDays(18), plusDays(19)].includes(a.date))).toEqual([]);
});
