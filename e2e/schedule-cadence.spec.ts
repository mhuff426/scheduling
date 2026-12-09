import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

// These tests run against an ISOLATED, seeded data file (not the real dev
// datastore — see playwright.config.cjs DATA_FILE/E2E_TESTING). The beforeEach
// below resets the DB to e2e/seed.json before every test, so each case starts
// from the same known state: users + shift types, and crucially NO cadence.
// That determinism is what fixes the old flake — the happy path can always
// anchor "today" (first-time setup), and the empty-state case always applies.
//
// App context (no auth): the first roster user is an admin (seed "Admin").
// The top bar has a .user-switch select; tabs are .tab buttons; server errors
// surface in .banner.error. The Admin tab renders an "⚙️ Settings" card with
// the cadence form and an "✨ Generate Schedule" card, whose Build schedule
// button opens the build-schedule modal.

const SEED = JSON.parse(readFileSync(new URL('./seed.json', import.meta.url), 'utf8'));

test.beforeEach(async ({ request }) => {
  // Re-seed the isolated DB so this test doesn't inherit cadence/schedules a
  // previously-run spec persisted.
  const res = await request.post('/api/test/reset', { data: SEED });
  expect(res.ok()).toBeTruthy();
});

// ----- date helpers (local YYYY-MM-DD, mirrors shared/blocks.js) -----
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayYmd = () => ymd(new Date());

// ----- locators -----
const settingsCard = (page) => page.locator('.card', { has: page.getByRole('heading', { name: /Settings/ }) });
const generateCard = (page) => page.locator('.card', { has: page.getByRole('heading', { name: /Generate Schedule/ }) });

async function gotoAdmin(page) {
  await page.goto('/');
  // First user is the admin; the Admin tab is only rendered for admins.
  await expect(page.locator('.user-switch select')).toBeVisible();
  await page.locator('.tab', { hasText: 'Admin' }).click();
  await expect(page.getByRole('heading', { name: /Settings/ })).toBeVisible();
}

// The cadence form inputs, scoped to the Settings card.
function cadenceInputs(page) {
  const card = settingsCard(page);
  return {
    card,
    length: card.locator('label', { hasText: 'Length' }).locator('input'),
    unit: card.locator('label', { hasText: 'Unit' }).locator('select'),
    anchor: card.locator('label', { hasText: 'Anchor start date' }).locator('input'),
    save: card.getByRole('button', { name: 'Save cadence' }),
  };
}

async function setTwoWeekCadence(page) {
  const c = cadenceInputs(page);
  await c.length.fill('2');
  await c.unit.selectOption('weeks');
  await c.anchor.fill(todayYmd());
  await expect(c.save).toBeEnabled();
  await c.save.click();
  // Persisted: the "Currently: ..." summary appears.
  await expect(settingsCard(page).getByText(/Currently: every 2 weeks/)).toBeVisible();
}

// The build-schedule modal and its block picker.
const buildModal = (page) => page.getByRole('dialog', { name: 'Build schedule' });
const blockSelect = (page) => buildModal(page).locator('label', { hasText: 'Schedule block' }).locator('select');

// Opens the modal and runs it through every step with its defaults.
async function buildWithDefaults(page) {
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  const modal = buildModal(page);
  await modal.getByRole('button', { name: 'Next' }).click();
  await modal.getByRole('button', { name: 'Next' }).click();
  await modal.getByRole('button', { name: 'Next' }).click();
  await modal.getByRole('button', { name: 'Run' }).click();
  await expect(modal).toHaveCount(0);
}

test('happy path: set a cadence then build a block', async ({ page }) => {
  await gotoAdmin(page);
  await setTwoWeekCadence(page);

  // The modal's block picker offers the selectable window (5 blocks) and
  // starts on the current one.
  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  await expect(blockSelect(page).locator('option')).toHaveCount(5);
  const firstValue = await blockSelect(page).locator('option').first().getAttribute('value');
  await expect(blockSelect(page)).toHaveValue(firstValue!);
  await buildModal(page).getByRole('button', { name: 'Cancel' }).click();

  await buildWithDefaults(page);

  // Success: no error banner, and the "N schedules created" footer appears.
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(generateCard(page).getByText(/1 schedule created so far/)).toBeVisible();
});

test('a built block is disabled in the picker: already built — use Rebuild', async ({ page }) => {
  await gotoAdmin(page);
  await setTwoWeekCadence(page);
  await buildWithDefaults(page);

  await generateCard(page).getByRole('button', { name: 'Build schedule' }).click();
  const first = blockSelect(page).locator('option').first();
  await expect(first).toContainText('already built — use Rebuild');
  // toBeDisabled() is unreliable on <option> elements; assert the DOM
  // `disabled` property directly, which is dependable for HTMLOptionElement.
  await expect(first).toHaveJSProperty('disabled', true);
  // The draft starts on the next block that isn't built.
  const second = await blockSelect(page).locator('option').nth(1).getAttribute('value');
  await expect(blockSelect(page)).toHaveValue(second!);
});

// The cadence change rule's cases are unit tests (server/cadence.test.ts);
// this checks the refusal reaches the wire. The default `request` fixture is
// auto-authenticated as the seed admin under E2E_TESTING.
test('refused: changing the cadence to start today is a 400 and keeps the old one', async ({ request }) => {
  const first = { anchorDate: todayYmd(), lengthUnit: 'weeks', lengthValue: 2 };
  expect((await request.put('/api/settings', { data: { cadence: first } })).ok()).toBeTruthy();

  const res = await request.put('/api/settings', {
    data: { cadence: { anchorDate: todayYmd(), lengthUnit: 'weeks', lengthValue: 3 } },
  });
  expect(res.status()).toBe(400);
  expect((await res.json()).error).toBe('A new schedule start date must be in the future.');

  const { settings } = await (await request.get('/api/state')).json();
  expect(settings.cadence).toEqual(first);
});

// Empty-state coverage. The beforeEach reset guarantees no cadence is set, so
// the generate card shows its "set a cadence first" prompt.
test('empty state when no cadence is configured', async ({ page }) => {
  await gotoAdmin(page);
  await expect(settingsCard(page).getByText(/Currently: every/)).toHaveCount(0);

  await expect(
    generateCard(page).getByText('Set a schedule cadence in Settings first.')
  ).toBeVisible();
});
