import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Schedule colour mode (#136): the Month and Week views colour chips by shift
// type (the default) or by employee, remembered in this browser. The legend
// follows the mode. Runs against the isolated, seeded e2e database (reset
// before each test); the page is signed in as the admin (u-admin), whose own
// chips carry the `mine` highlight.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

const DAY = '#2dcfe1';     // cyan
const EVENING = '#dcdc5b'; // citron
const NIGHT = '#a9a1f2';   // periwinkle
const GREY = 'rgb(203, 213, 225)'; // the neutral "former employee" grey

const shiftTypes = [
  { ...SEED.shiftTypes.find((s) => s.id === 's-day'), color: DAY },
  { ...SEED.shiftTypes.find((s) => s.id === 's-eve'), color: EVENING },
  // Not included in the schedule below, so the legend leaves it out.
  { id: 's-night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, allowedRoles: [], color: NIGHT },
];

// 2099-01-02 is a Friday, in the schedule's first week.
const D = '2099-01-02';
const A = (userId: string, shiftTypeId: string) => ({ userId, date: D, shiftTypeId });
const schedule = {
  id: 'sch-2099',
  createdAt: '2099-01-01T00:00:00.000Z',
  startDate: '2099-01-01',
  endDate: '2099-01-31',
  userIds: ['u-admin', 'u-bea', 'u-cy'],
  shiftTypeIds: ['s-day', 's-eve', 's-gone'],
  assignments: [
    A('u-admin', 's-day'), A('u-bea', 's-day'), A('u-cy', 's-eve'),
    // A shift type deleted since the schedule was built.
    A('u-cy', 's-gone'),
  ],
  contractorShifts: [{ date: D, shiftTypeId: 's-eve', label: 'Acme' }],
  unfilled: [{ date: D, shiftTypeId: 's-day' }],
  counts: {},
  warnings: [],
};

test.beforeEach(async ({ request }) => {
  const res = await request.post('/api/test/reset', { data: { ...SEED, shiftTypes, schedules: [schedule] } });
  expect(res.ok()).toBeTruthy();
});

const rgb = (hex: string) => {
  const n = (i: number) => parseInt(hex.slice(i, i + 2), 16);
  return `rgb(${n(1)}, ${n(3)}, ${n(5)})`;
};

const cell = (page) =>
  page.locator('.cal-cell').filter({ has: page.locator('.cal-day', { hasText: /^2$/ }) });
const chip = (page, text: string) => cell(page).locator('.chip', { hasText: text });
const block = (page, text: string) => page.locator('.week-block', { hasText: text });
const colourBy = (page) => page.getByRole('group', { name: 'Colour by' });
const legend = (page) => page.locator('.legend');

// A person's colour as the server stores it.
async function colourOf(page, userId: string): Promise<string> {
  const state = await (await page.request.get('/api/state')).json();
  return state.users.find((u) => u.id === userId).color;
}

async function openSchedule(page) {
  await page.goto('/');
  await expect(page.locator('.cal-grid')).toBeVisible();
}

test('with nothing stored the schedule opens in shift-type mode, chips in their shift type colour', async ({ page }) => {
  await openSchedule(page);
  await expect(colourBy(page).getByRole('button', { name: 'Shift type' })).toHaveAttribute('aria-pressed', 'true');

  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb(DAY));
  await expect(chip(page, 'Admin · Day')).toHaveCSS('background-color', rgb(DAY));
  await expect(chip(page, 'Cy · Evening')).toHaveCSS('background-color', rgb(EVENING));
  // Labels are unchanged, and my own shift is still highlighted.
  await expect(chip(page, 'Admin · Day')).toHaveClass(/\bmine\b/);
});

test('switching to employee mode colours by person, survives a reload, and applies to Month and Week', async ({ page }) => {
  await openSchedule(page);
  const bea = await colourOf(page, 'u-bea');
  expect(bea).not.toBe(DAY);

  await colourBy(page).getByRole('button', { name: 'Employee' }).click();
  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb(bea));
  await expect(chip(page, 'Admin · Day')).toHaveClass(/\bmine\b/);

  await page.reload();
  await expect(page.locator('.cal-grid')).toBeVisible();
  await expect(colourBy(page).getByRole('button', { name: 'Employee' })).toHaveAttribute('aria-pressed', 'true');
  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb(bea));

  // The Week view follows the same choice…
  await page.getByRole('button', { name: /Week/ }).click();
  await expect(block(page, 'Bea · Day')).toHaveCSS('background-color', rgb(bea));
  // …and switching there switches the Month view too.
  await colourBy(page).getByRole('button', { name: 'Shift type' }).click();
  await expect(block(page, 'Bea · Day')).toHaveCSS('background-color', rgb(DAY));
  await page.getByRole('button', { name: /Month/ }).click();
  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb(DAY));

  // My Shifts has no toggle.
  await page.getByRole('button', { name: /My Shifts/ }).click();
  await expect(colourBy(page)).toHaveCount(0);
});

test('in shift-type mode the legend lists the included shift types, and clicking one filters to it', async ({ page }) => {
  await openSchedule(page);

  const items = legend(page).locator('.legend-btn');
  await expect(items).toHaveText(['Day', 'Evening']);
  await expect(items.filter({ hasText: 'Day' }).locator('.dot')).toHaveCSS('background-color', rgb(DAY));

  await items.filter({ hasText: 'Evening' }).click();
  await expect(cell(page).locator('.chip')).toHaveText(['Acme · Evening', 'Cy · Evening']);
  // The dropdown stays, and shows the same filter.
  await expect(page.locator('select', { has: page.locator('option', { hasText: 'All shift types' }) })).toHaveValue('s-eve');

  // Clicking it again shows every shift type.
  await items.filter({ hasText: 'Evening' }).click();
  await expect(chip(page, 'Bea · Day')).toBeVisible();

  // Employee mode's legend lists people, as before.
  await colourBy(page).getByRole('button', { name: 'Employee' }).click();
  await expect(legend(page).locator('.legend-btn')).toHaveText(['Admin', 'Bea', 'Cy']);
});

test('My Shifts keeps the employee legend whatever mode is stored, and leaves the stored mode alone', async ({ page }) => {
  // Default (shift-type) mode is stored for Month/Week…
  await openSchedule(page);
  await expect(colourBy(page).getByRole('button', { name: 'Shift type' })).toHaveAttribute('aria-pressed', 'true');
  const bea = await colourOf(page, 'u-bea');

  // …but My Shifts, which colours by person, shows the people legend as before #136.
  await page.getByRole('button', { name: /My Shifts/ }).click();
  const items = legend(page).locator('.legend-btn');
  await expect(items).toHaveText(['Admin', 'Bea', 'Cy']);
  await expect(items.filter({ hasText: 'Bea' }).locator('.dot')).toHaveCSS('background-color', rgb(bea));
  await expect(legend(page)).toContainText('click a name to filter');

  // Back in Month the stored shift-type mode still applies.
  await page.getByRole('button', { name: /Month/ }).click();
  await expect(legend(page).locator('.legend-btn')).toHaveText(['Day', 'Evening']);
});

test('an employee filter stays on across a mode switch, with Clear filter visible', async ({ page }) => {
  await openSchedule(page);
  await colourBy(page).getByRole('button', { name: 'Employee' }).click();
  await legend(page).locator('.legend-btn', { hasText: 'Bea' }).click();
  await expect(cell(page).locator('.chip')).toHaveText(['Bea · Day']);

  await colourBy(page).getByRole('button', { name: 'Shift type' }).click();
  await expect(cell(page).locator('.chip')).toHaveText(['Bea · Day']);
  const clear = legend(page).getByRole('button', { name: /Clear filter/ });
  await expect(clear).toBeVisible();

  await clear.click();
  await expect(chip(page, 'Cy · Evening')).toBeVisible();
  await expect(clear).toHaveCount(0);
});

test('contractor shifts take their shift type colour and stay marked; open shifts are unchanged', async ({ page }) => {
  await openSchedule(page);
  const contractor = chip(page, 'Acme · Evening');
  await expect(contractor).toHaveCSS('background-color', rgb(EVENING));
  await expect(contractor).toHaveClass(/\bchip-contractor\b/);
  await expect(contractor).toHaveCSS('border-top-style', 'solid');

  const open = cell(page).locator('.chip-open', { hasText: 'OPEN · Day' });
  const openBgInShiftTypeMode = await open.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(openBgInShiftTypeMode).not.toBe(rgb(DAY));
  await expect(open).toHaveCSS('border-top-style', 'dashed');

  await colourBy(page).getByRole('button', { name: 'Employee' }).click();
  await expect(open).toHaveCSS('background-color', openBgInShiftTypeMode);
  // In employee mode a contractor chip is in the contractor styling, as before.
  await expect(contractor).not.toHaveCSS('background-color', rgb(EVENING));
  await expect(contractor).toHaveClass(/\bchip-contractor\b/);

  // The Week view marks them the same way.
  await colourBy(page).getByRole('button', { name: 'Shift type' }).click();
  await page.getByRole('button', { name: /Week/ }).click();
  await expect(block(page, 'Acme · Evening')).toHaveCSS('background-color', rgb(EVENING));
  await expect(block(page, 'Acme · Evening')).toHaveClass(/\bcontractor\b/);
});

test('a chip for a deleted shift type renders grey', async ({ page }) => {
  await openSchedule(page);
  const gone = cell(page).locator('.chip', { hasText: /^Cy · (?!Evening)/ });
  await expect(gone).toHaveCount(1);
  await expect(gone).toHaveCSS('background-color', GREY);
});

test('an admin changes a shift type swatch and the schedule chips change colour', async ({ page }) => {
  await openSchedule(page);
  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb(DAY));

  await page.locator('.tab', { hasText: 'Admin' }).click();
  const card = page.locator('.card', { has: page.getByRole('heading', { name: /Shift Types/ }) });
  await card.locator('tbody tr', { has: page.getByRole('cell', { name: 'Day', exact: true }) })
    .getByRole('button', { name: 'Edit' }).click();
  await card.getByRole('radiogroup', { name: 'Colour' }).getByRole('radio', { name: '#1dc984' }).click();
  await card.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.locator('.banner.error')).toHaveCount(0);

  await page.locator('.tab', { hasText: 'Schedule' }).click();
  await expect(chip(page, 'Bea · Day')).toHaveCSS('background-color', rgb('#1dc984'));
  await expect(chip(page, 'Admin · Day')).toHaveCSS('background-color', rgb('#1dc984'));
});
