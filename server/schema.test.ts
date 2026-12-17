// Smoke test: tsx server/schema.test.ts
// Covers the row translation the MySQL per-day-vacation-years migration
// (migrateToVacationYears) writes, and the weight-to-standby mapping the
// shift-type migration (migrateWeightToStandby) uses, without needing a database.
import assert from 'assert';
import {
  dropShiftMaximum, includedShiftTypeRows, legacySettlementRows, personColorRows, shiftTypeColorRows, schedulePersonValueRows, scheduleVersionFromRow,
  standbyFromWeight,
} from './schema.js';
import { extraDays, personOnSchedule, shortfall, vacationYearOf } from '../shared/settlement.js';
import { PALETTE } from '../shared/palette.js';
import type { Pool } from 'mysql2/promise';
import type { PersonValues, User } from '../shared/types.js';

// ---- per-day vacation years migration: no year balance changes for a New-Year-spanning schedule
{
  const schedules = [
    { id: 'sch-ny', start_date: '2026-12-28' }, // spans New Year: 28 Dec 2026 - 10 Jan 2027
    { id: 'sch-jan', start_date: '2027-01-11' },
  ];
  // Old rows, as MySQL returns them (DOUBLE columns).
  const chargeRows = [
    { schedule_id: 'sch-ny', user_id: 'a', days: 2 },
    { schedule_id: 'sch-ny', user_id: 'b', days: 1 },
    { schedule_id: 'sch-jan', user_id: 'a', days: 1 },
  ];
  const electionRows = [
    { schedule_id: 'sch-ny', user_id: 'a', vacation: 3, incentive: 1 },
    { schedule_id: 'sch-ny', user_id: 'b', vacation: 0, incentive: 2 },
  ];
  const { charges, vacation } = legacySettlementRows(schedules, chargeRows, electionRows);
  assert.deepStrictEqual(charges, [
    ['sch-ny', 'a', '2026-12-28', 'legacy', 0],
    ['sch-ny', 'a', '2026-12-28', 'legacy', 1],
    ['sch-ny', 'b', '2026-12-28', 'legacy', 2],
    ['sch-jan', 'a', '2027-01-11', 'legacy', 0],
  ], "legacy charges dated on each schedule's start date");
  assert.deepStrictEqual(vacation, [['sch-ny', 'a', 2026, 3]], "elected vacation goes to the start date's year");

  // Year balances from the new rows, allowance 10. Under the old rule (every
  // count in its schedule's start year), worked by hand:
  // a 2026: 10 + 3 - 2 = 11; a 2027: 10 - 1 = 9; b 2026: 10 - 1 = 9; b 2027: 10.
  const balance = (userId: string, year: number) =>
    10 +
    vacation.filter(([, u, y]) => u === userId && y === year).reduce((t, [, , , d]) => t + Number(d), 0) -
    charges.filter(([, u, date]) => u === userId && vacationYearOf(String(date)) === year).length;
  assert.deepStrictEqual([balance('a', 2026), balance('a', 2027), balance('b', 2026), balance('b', 2027)], [11, 9, 9, 10]);

  // A fractional old count fails the migration, naming the schedule and person.
  assert.throws(
    () => legacySettlementRows(schedules, [{ schedule_id: 'sch-ny', user_id: 'a', days: 0.5 }], []),
    /sch-ny.*\ba\b/
  );
}

// ---- weight-to-standby migration: only weight exactly 0 becomes standby
{
  assert.strictEqual(standbyFromWeight(0), true, 'weight 0 = standby');
  assert.strictEqual(standbyFromWeight(null), false, 'blank (automatic) weight = counting');
  assert.strictEqual(standbyFromWeight(1), false, 'weight 1 = counting');
  assert.strictEqual(standbyFromWeight(2.5), false, 'any other positive weight = counting');
}

// ---- included shift types migration: existing schedules include every shift
// type that exists at migration, in definition order; schedules that already
// have included shift types are left alone (so a rerun adds nothing)
{
  const schedules = [{ id: 'sch-old' }, { id: 'sch-new' }, { id: 'sch-older' }];
  const shiftTypes = [{ id: 'day' }, { id: 'night' }, { id: 'standby' }]; // ordered by position
  const existing = [{ schedule_id: 'sch-new' }];
  assert.deepStrictEqual(includedShiftTypeRows(schedules, existing, shiftTypes), [
    ['sch-old', 'day', 0], ['sch-old', 'night', 1], ['sch-old', 'standby', 2],
    ['sch-older', 'day', 0], ['sch-older', 'night', 1], ['sch-older', 'standby', 2],
  ]);
  assert.deepStrictEqual(
    includedShiftTypeRows(schedules, [{ schedule_id: 'sch-old' }, { schedule_id: 'sch-new' }, { schedule_id: 'sch-older' }], shiftTypes),
    [],
    'nothing left to migrate'
  );
  assert.deepStrictEqual(includedShiftTypeRows([], [], shiftTypes), [], 'no schedules');
}

// ---- per-schedule required shifts migration: each included person gets
// their required shifts as they stand at migration, so every schedule
// settles exactly as before ----
{
  const scheduleUsers = [
    { schedule_id: 'sch1', user_id: 'ann' }, { schedule_id: 'sch1', user_id: 'ben' },
    { schedule_id: 'sch2', user_id: 'ann' }, { schedule_id: 'sch2', user_id: 'gone' },
  ];
  const users = [
    { id: 'ann', required_shifts: 4 },
    { id: 'ben', required_shifts: 0 },
    { id: 'cy', required_shifts: 9 },
  ];
  // [required shifts, schedule, person] — UPDATE parameter order.
  const rows = schedulePersonValueRows(scheduleUsers, users);
  assert.deepStrictEqual(rows, [
    [4, 'sch1', 'ann'], [0, 'sch1', 'ben'],
    [4, 'sch2', 'ann'], [null, 'sch2', 'gone'],
  ]);

  // Settles identically: a schedule with the migrated values settles each
  // person as their own (pre-migration) values did.
  const personValues: Record<string, PersonValues> = {};
  for (const [requiredShifts, sid, uid] of rows) if (sid === 'sch1') personValues[uid] = { requiredShifts };
  const shiftTypes = [{ id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily' as const, dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' }];
  const schedule = {
    personValues,
    assignments: [{ userId: 'ann', date: '2099-01-01', shiftTypeId: 'day' }, { userId: 'ben', date: '2099-01-02', shiftTypeId: 'day' }],
    vacationCharges: [{ userId: 'ann', date: '2099-01-03', cause: 'shortfall' as const }],
  };
  for (const u of users.slice(0, 2)) {
    const person: User = { id: u.id, name: u.id, roles: [], vacationDays: 10, color: '#888', requiredShifts: u.required_shifts };
    const before = { shortfall: shortfall({ shiftTypes }, schedule, person), extra: extraDays({ shiftTypes }, schedule, person) };
    const onSchedule = personOnSchedule(schedule, person);
    assert.deepStrictEqual(
      { shortfall: shortfall({ shiftTypes }, schedule, onSchedule), extra: extraDays({ shiftTypes }, schedule, onSchedule) },
      before, u.id
    );
  }
  assert.deepStrictEqual(schedulePersonValueRows([], users), [], 'no schedules');
}

// ---- the shift maximum is gone (#157): the person's usual maximum and each
// schedule's per-person maximum are dropped from the database, and a second
// run (every later boot) finds nothing left to drop ----
await (async () => {
  // A database's columns, as information_schema and ALTER TABLE see them.
  const columns = new Set([
    'users.required_shifts', 'users.max_shifts_override', 'users.max_consecutive_nights',
    'schedule_users.required_shifts', 'schedule_users.max_shifts',
  ]);
  const pool = {
    async query(sql: string, params: string[] = []) {
      if (sql.includes('information_schema.COLUMNS')) return [columns.has(`${params[0]}.${params[1]}`) ? [{ 1: 1 }] : []];
      const drop = /^ALTER TABLE `(\w+)` DROP COLUMN `(\w+)`$/.exec(sql);
      if (!drop) throw new Error(`unexpected query: ${sql}`);
      if (!columns.delete(`${drop[1]}.${drop[2]}`)) throw new Error(`Can't DROP '${drop[2]}'; check that column/key exists`);
      return [{}];
    },
  } as unknown as Pool;
  await dropShiftMaximum(pool);
  assert.deepStrictEqual([...columns], ['users.required_shifts', 'users.max_consecutive_nights', 'schedule_users.required_shifts']);
  await dropShiftMaximum(pool);
  assert.deepStrictEqual([...columns], ['users.required_shifts', 'users.max_consecutive_nights', 'schedule_users.required_shifts'], 'idempotent');
})();

// ---- schedule versions (#86): a schedule row from before the version column
// (or with the column's default) is at the initial version, 1; a stored
// version is kept
{
  assert.strictEqual(scheduleVersionFromRow({}), 1, 'no column yet');
  assert.strictEqual(scheduleVersionFromRow({ version: null }), 1);
  assert.strictEqual(scheduleVersionFromRow({ version: 1 }), 1);
  assert.strictEqual(scheduleVersionFromRow({ version: 7 }), 7);
}

// ---- person re-colour migration (#133): every existing person moves onto
// the new palette in list order, through the pick rule, so no two share a
// colour up to 15; it runs once, and a second run has nothing left to migrate
{
  // Ordered by position, with old wheel-order pastels, some shared.
  const users = Array.from({ length: 17 }, (_, i) => ({ id: `u${i + 1}`, color: i % 2 ? '#fca5a5' : '#93c5fd' }));
  // [colour, person] — UPDATE parameter order.
  const rows = personColorRows(users, false);
  assert.deepStrictEqual(rows.map(([, id]) => id), users.map((u) => u.id), 'list order');
  assert.deepStrictEqual(rows.slice(0, 15).map(([c]) => c), [...PALETTE], 'no repeats up to 15');
  assert.deepStrictEqual(rows.slice(15).map(([c]) => c), [PALETTE[0], PALETTE[1]], 'then the least used, in palette order');
  assert.deepStrictEqual(personColorRows(users, true), [], 'nothing left to migrate once it has run');
  assert.deepStrictEqual(personColorRows([], false), [], 'no people');
}

// ---- shift type colour back-fill (#135): every shift type without a colour
// gets one, in definition order, through the pick rule against the colours
// already present; it runs once, and a second run has nothing left to migrate
{
  // Ordered by position; none has a colour yet (the new column's default).
  const shiftTypes = Array.from({ length: 16 }, (_, i) => ({ id: `s${i + 1}`, color: '' }));
  // [colour, shift type] — UPDATE parameter order.
  const rows = shiftTypeColorRows(shiftTypes, false);
  assert.deepStrictEqual(rows.map(([, id]) => id), shiftTypes.map((s) => s.id), 'definition order');
  assert.deepStrictEqual(rows.slice(0, 15).map(([c]) => c), [...PALETTE], 'no repeats up to 15');
  assert.deepStrictEqual(rows[15], [PALETTE[0], 's16'], 'then the least used, in palette order');
  assert.deepStrictEqual(shiftTypeColorRows(shiftTypes, true), [], 'nothing left to migrate once it has run');
  assert.deepStrictEqual(shiftTypeColorRows([], false), [], 'no shift types');
}
{
  // Some already have a colour: those keep it, and the rest pick around them.
  const shiftTypes = [
    { id: 'a', color: '' },
    { id: 'b', color: PALETTE[0] },
    { id: 'c', color: '' },
    { id: 'd', color: PALETTE[2] },
    { id: 'e', color: '' },
  ];
  assert.deepStrictEqual(shiftTypeColorRows(shiftTypes, false), [
    [PALETTE[1], 'a'],
    [PALETTE[3], 'c'],
    [PALETTE[4], 'e'],
  ], 'only the uncoloured ones, avoiding colours already present');
}

console.log('All schema tests passed.');
