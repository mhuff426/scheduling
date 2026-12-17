import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

// Admin tab layout: a single column of collapsible sections that always fit
// the viewport. Each section is a .card whose <h2> holds a toggle button
// (aria-expanded) and whose body is hidden when collapsed. "Expand all" /
// "Collapse all" sit above the sections. Every admin table sits in a
// .table-scroll wrapper that scrolls sideways inside its section, with its
// first column pinned; the page itself never scrolls sideways.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

const SECTIONS = ['Shift Types', 'Outside shift types', 'Roster', 'Roles', 'Settings', 'Generate Schedule', 'Away time', 'Holidays'];

test.beforeEach(async ({ request }) => {
  // A long holiday name and an away-time row so every table is present.
  const res = await request.post('/api/test/reset', {
    data: {
      ...SEED,
      users: SEED.users.map((u: any, i: number) =>
        i === 1 ? { ...u, name: 'Morgan (Manager)', email: 'morgan.manager@shiftly.local' } : u),
      holidays: [{ id: 'h-long', name: 'Founders and Community Appreciation Day', workable: true, recurrence: { type: 'yearly', month: 7, day: 4 } }],
      awayTime: [{ id: 'a-1', userId: SEED.users[0].id, start: '2026-08-01', end: '2026-08-05', label: 'Conference', memo: 'Paid by the company' }],
    },
  });
  expect(res.ok()).toBeTruthy();
});

async function gotoAdmin(page: Page) {
  await page.goto('/');
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(page.getByRole('heading', { name: /Holidays/ })).toBeVisible();
}

const toggle = (page: Page, title: string) =>
  page.getByRole('heading', { name: new RegExp(title) }).getByRole('button');
const section = (page: Page, title: string) =>
  page.locator('.card', { has: page.getByRole('heading', { name: new RegExp(title) }) });
const body = (page: Page, title: string) => section(page, title).locator('.section-body');

test('each section collapses to its header and expands again', async ({ page }) => {
  await gotoAdmin(page);
  for (const title of SECTIONS) {
    const t = toggle(page, title);
    await expect(t).toHaveAttribute('aria-expanded', 'true');
    await expect(body(page, title)).toBeVisible();

    await t.click();
    await expect(t).toHaveAttribute('aria-expanded', 'false');
    await expect(body(page, title)).toBeHidden();
    // Only the header is left: the heading stays visible.
    await expect(t).toBeVisible();

    await t.click();
    await expect(t).toHaveAttribute('aria-expanded', 'true');
    await expect(body(page, title)).toBeVisible();
  }
});

test('collapsing a section keeps a half-filled add form', async ({ page }) => {
  await gotoAdmin(page);
  const name = section(page, 'Roles').locator('label', { hasText: 'New role' }).locator('input');
  await name.fill('Supervisor');
  await toggle(page, 'Roles').click();
  await toggle(page, 'Roles').click();
  await expect(name).toHaveValue('Supervisor');
});

test('"Collapse all" and "Expand all" act on every section', async ({ page }) => {
  await gotoAdmin(page);
  await page.getByRole('button', { name: 'Collapse all' }).click();
  for (const title of SECTIONS) {
    await expect(toggle(page, title)).toHaveAttribute('aria-expanded', 'false');
    await expect(body(page, title)).toBeHidden();
  }
  await page.getByRole('button', { name: 'Expand all' }).click();
  for (const title of SECTIONS) {
    await expect(toggle(page, title)).toHaveAttribute('aria-expanded', 'true');
    await expect(body(page, title)).toBeVisible();
  }
});

test('sections start expanded again after leaving the Admin tab', async ({ page }) => {
  await gotoAdmin(page);
  await toggle(page, 'Roster').click();
  await toggle(page, 'Holidays').click();
  await expect(body(page, 'Roster')).toBeHidden();

  await page.locator('.tab', { hasText: 'Schedule' }).click();
  await page.locator('.tab', { hasText: 'Admin' }).click();

  for (const title of SECTIONS) {
    await expect(toggle(page, title)).toHaveAttribute('aria-expanded', 'true');
  }
});

for (const width of [375, 768, 1280]) {
  test(`at ${width}px no section is wider than the screen and the page never scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoAdmin(page);

    const overflow = await page.evaluate(() => {
      const doc = document.documentElement;
      const vw = doc.clientWidth;
      const tooWide = [...document.querySelectorAll('.card')]
        .map((c) => ({ id: c.getAttribute('data-section'), right: c.getBoundingClientRect().right }))
        .filter((c) => c.right > vw + 0.5);
      return { pageScroll: doc.scrollWidth - vw, tooWide };
    });
    expect(overflow.pageScroll).toBeLessThanOrEqual(0);
    expect(overflow.tooWide).toEqual([]);
  });
}

test('the first column stays pinned while a table scrolls sideways', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await gotoAdmin(page);

  for (const title of ['Shift Types', 'Roster', 'Away time', 'Holidays']) {
    const scroller = section(page, title).locator('.table-scroll');
    const firstCell = scroller.locator('tbody tr').first().locator('td').first();

    // The table really is wider than its section at phone width.
    const scrollable = await scroller.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(scrollable, `${title} table should scroll at 375px`).toBe(true);

    const before = await firstCell.boundingBox();
    await scroller.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    await expect.poll(() => scroller.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    const after = await firstCell.boundingBox();

    expect(after!.x).toBeCloseTo(before!.x, 0);
    // Still at the scroller's left edge, not scrolled out of it.
    const box = await scroller.boundingBox();
    expect(after!.x).toBeCloseTo(box!.x, 0);
  }
});

// Half-screen widths: the table has room to squeeze, and the employee column
// must not be squeezed into a sliver with words broken letter by letter.
for (const width of [640, 700, 960]) {
  test(`at ${width}px the Roster employee column stays readable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await gotoAdmin(page);
    const row = section(page, 'Roster').locator('.table-scroll tbody tr', { hasText: 'Morgan' });
    const cell = row.locator('td').first();

    const box = await cell.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(180);

    // The email, the Pending badge and the Resend invite button each sit on
    // one line (a broken word would make them several lines tall).
    const oneLine = async (loc: ReturnType<Page['locator']>) => {
      const { height, lineHeight } = await loc.evaluate((el) => {
        const cs = getComputedStyle(el);
        const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
        return { height: el.getBoundingClientRect().height, lineHeight: lh };
      });
      expect(height).toBeLessThan(lineHeight * 1.9 + 12);
    };
    await oneLine(cell.getByText('morgan.manager@shiftly.local'));
    await oneLine(cell.locator('.badge-pending'));
    await oneLine(cell.getByRole('button', { name: 'Resend invite' }));
  });
}

test('the pinned column takes at most about 40% of a phone screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 900 });
  await gotoAdmin(page);
  for (const title of ['Roster', 'Holidays']) {
    const firstCell = section(page, title).locator('.table-scroll tbody tr').first().locator('td').first();
    const box = await firstCell.boundingBox();
    expect(box!.width, `${title} pinned column width`).toBeLessThanOrEqual(375 * 0.4 + 1);
  }
});
