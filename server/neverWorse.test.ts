// The never-worse comparison of a version with its generator draft (#122):
// tsx server/neverWorse.test.ts
import assert from 'assert';
import { compareWithDraft, versionMetrics } from './neverWorse.js';
import type { DraftVersion } from './draftMoves.js';
import type { Assignment, Db, ShiftType, TimeOff, User } from '../shared/types.js';

const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string): User => ({ id, name, roles: ['role-employee'], vacationDays: 10, color: '#888' });
const D1 = '2050-01-01', D2 = '2050-01-02', D3 = '2050-01-03', D4 = '2050-01-04';
const at = (date: string, userId: string): Assignment => ({ date, shiftTypeId: 'day', userId });
const mustOff = (userId: string, date: string): TimeOff => ({ id: `${userId}${date}`, userId, date, type: 'vacation' });

function mkDb(timeOff: TimeOff[] = []): Db {
  return {
    users: [mkUser('a', 'Ann'), mkUser('b', 'Ben')], roles: [], shiftTypes: [day],
    settings: { maxVacationPerDay: 2 }, timeOff, schedules: [], trades: [], notifications: [],
    awayTime: [], holidays: [], meta: { rotationCursor: 0 },
  };
}

// A four-day draft for Ann and Ben, each owing `required` shifts.
function mkDraft(assignments: Assignment[], required: number | null, extra: Partial<DraftVersion> = {}): DraftVersion {
  const values = { requiredShifts: required, shiftMaximum: null };
  return {
    startDate: D1, endDate: D4, userIds: ['a', 'b'], shiftTypeIds: ['day'], personValues: { a: values, b: values },
    assignments, unfilled: [], contractorShifts: [], vacationCharges: [], extraElections: {}, ...extra,
  };
}
const byId = (u: Pick<User, 'id'>) => `person ${u.id}`;

// ---- all three limits kept ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'a'), at(D4, 'b')], 2);
  const version = mkDraft([at(D1, 'b'), at(D2, 'a'), at(D3, 'a'), at(D4, 'b')], 2);
  assert.deepStrictEqual(compareWithDraft({ db, generatorDraft: draft }, version), { ok: true, broken: [] });
}

// ---- an added open shift ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'a'), at(D2, 'b')], null, { unfilled: [{ date: D3, shiftTypeId: 'day' }] });
  const version = mkDraft([at(D1, 'a')], null, { unfilled: [{ date: D3, shiftTypeId: 'day' }, { date: D2, shiftTypeId: 'day' }] });
  assert.deepStrictEqual(compareWithDraft({ db, generatorDraft: draft }, version), {
    ok: false,
    broken: [{ limit: 'open shift', date: D2, shiftTypeId: 'day', message: `It adds an open shift: Day on ${D2}.` }],
  });
}

// ---- someone's uncovered shortfall rises (no must-off days to charge) ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'a'), at(D2, 'a'), at(D3, 'b'), at(D4, 'b')], 2);
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b'), at(D4, 'b')], 2);
  assert.deepStrictEqual(compareWithDraft({ db, generatorDraft: draft, name: byId }, version), {
    ok: false,
    broken: [{ limit: 'uncovered shortfall', userId: 'a', before: 0, after: 1,
      message: "It raises person a's uncovered shortfall from 0 to 1." }],
  });
}

// ---- the team's total vacation charges rise ----
// Ann's shortfall is covered by a must-off day, so it's charged, not uncovered.
{
  const db = mkDb([mustOff('a', D3), mustOff('a', D4)]);
  const draft = mkDraft([at(D1, 'a'), at(D2, 'a'), at(D3, 'b'), at(D4, 'b')], 2);
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b'), at(D4, 'b')], 2);
  assert.deepStrictEqual(compareWithDraft({ db, generatorDraft: draft }, version), {
    ok: false,
    broken: [{ limit: 'vacation charges', before: 0, after: 1,
      message: "It raises the team's total vacation charges from 0 to 1." }],
  });
}

// ---- charges moving between people, total unchanged ----
{
  const db = mkDb([mustOff('a', D3), mustOff('b', D1)]);
  // Draft: Ben is one short, charged on his must-off day. Version: Ann is.
  const draft = mkDraft([at(D1, 'a'), at(D2, 'a'), at(D3, 'b')], 2, { unfilled: [{ date: D4, shiftTypeId: 'day' }] });
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b')], 2, { unfilled: [{ date: D4, shiftTypeId: 'day' }] });
  assert.deepStrictEqual(compareWithDraft({ db, generatorDraft: draft }, version), { ok: true, broken: [] });
}

// ---- each side's figures for the preview ----
{
  // Ann owes 2 and holds 1 with no must-off day to charge: uncovered 1. One open shift.
  const db = mkDb();
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b')], 2, { unfilled: [{ date: D4, shiftTypeId: 'day' }] });
  const m = versionMetrics({ db }, version);
  assert.deepStrictEqual([m.openShifts, m.vacationCharges, m.uncoveredShortfall], [1, 0, 1]);
}

const D5 = '2050-01-05', D6 = '2050-01-06';
const prefer = (userId: string, date: string): TimeOff => ({ id: `p${userId}${date}`, userId, date, type: 'preferred' });

// ---- preferred-off days honoured, by claim strength ----
{
  // Ann asks for all six days off; Ben for none, so the outlier cap
  // (Ben's 0 + 4 × 1) keeps Ann's first four at full claim and demotes the
  // last two. Ben has no vacation balance, so his must-off day is
  // unaffordable: the strongest claim. Ann works D1 (full) and D5 (demoted);
  // Ben works his must-off day.
  const db = mkDb([D1, D2, D3, D4, D5, D6].map((d) => prefer('a', d)).concat(mustOff('b', D3)));
  db.users[1].vacationDays = 0;
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b'), at(D4, 'b'), at(D5, 'a'), at(D6, 'b')], null, { endDate: D6 });
  assert.deepStrictEqual(versionMetrics({ db }, version).preferredOffHonoured, {
    full: { honoured: 3, of: 4 },
    demoted: { honoured: 1, of: 2 },
    unaffordableMustOff: { honoured: 0, of: 1 },
  });
}

const night: ShiftType = { ...day, id: 'night', name: 'Night', startTime: '20:00', endTime: '08:00' };
const on = (date: string, shiftTypeId: string, userId: string): Assignment => ({ date, shiftTypeId, userId });

// ---- total distance from overnight targets ----
{
  // A day and a night seat each day: half the seats are overnight. Ann wants
  // only nights, Ben none, so their targets are 100% and 0%. Each works two
  // nights of four shifts: Ann 2 short of 4 overnights, Ben 2 over 0.
  const db = mkDb();
  db.shiftTypes = [day, night];
  db.users[0].overnightPreference = 100;
  db.users[1].overnightPreference = 0;
  const version = mkDraft([
    on(D1, 'night', 'a'), on(D1, 'day', 'b'), on(D2, 'night', 'a'), on(D2, 'day', 'b'),
    on(D3, 'day', 'a'), on(D3, 'night', 'b'), on(D4, 'day', 'a'), on(D4, 'night', 'b'),
  ], null, { shiftTypeIds: ['day', 'night'] });
  assert.strictEqual(versionMetrics({ db }, version).overnightTargetDistance, 4);
  // All nights to Ann: both on target.
  const onTarget = mkDraft([D1, D2, D3, D4].flatMap((d) => [on(d, 'night', 'a'), on(d, 'day', 'b')]), null, { shiftTypeIds: ['day', 'night'] });
  assert.strictEqual(versionMetrics({ db }, onTarget).overnightTargetDistance, 0);
}

// ---- shift-type switches within runs ----
{
  // Ann works Day, Day, Night, Day on consecutive days: two switches. Ben
  // works Night, then (after a day off) Day: a new stretch, no switch.
  const db = mkDb();
  db.shiftTypes = [day, night];
  const version = mkDraft([
    on(D1, 'day', 'a'), on(D2, 'day', 'a'), on(D3, 'night', 'a'), on(D4, 'day', 'a'),
    on(D1, 'night', 'b'), on(D3, 'day', 'b'),
  ], null, { shiftTypeIds: ['day', 'night'] });
  assert.strictEqual(versionMetrics({ db }, version).runSwitches, 2);
}

// ---- holiday spread ----
{
  // Workable holidays on Feb 10, Mar 2 and Mar 3. Ben worked Feb 10 in the
  // earlier (February) block; Ann works both March holidays in this one.
  // Tally this calendar year: Ann 2, Ben 1.
  const db = mkDb();
  db.holidays = ['2050-02-10', '2050-03-02', '2050-03-03'].map((date, i) =>
    ({ id: `h${i}`, name: 'Holiday', workable: true, recurrence: { type: 'one-off' as const, date } }));
  db.schedules = [{
    id: 'feb', version: 1, createdAt: '', startDate: '2050-02-01', endDate: '2050-02-28', userIds: ['a', 'b'],
    shiftTypeIds: ['day'], assignments: [at('2050-02-10', 'b')], unfilled: [], vacationCharges: [],
  }];
  const version = mkDraft([at('2050-03-01', 'b'), at('2050-03-02', 'a'), at('2050-03-03', 'a'), at('2050-03-04', 'b')], null,
    { startDate: '2050-03-01', endDate: '2050-03-04' });
  assert.deepStrictEqual(versionMetrics({ db }, version).holidaySpread, { fewest: 1, most: 2 });
}

console.log('neverWorse tests passed');
