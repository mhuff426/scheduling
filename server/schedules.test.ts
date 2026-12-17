// Smoke test: tsx server/schedules.test.ts
import assert from 'assert';
import { buildSchedule, deleteSchedule, reassignShift, rebuildSchedule } from './schedules.js';
import { summarizeSchedule } from './scheduler.js';
import { editPerson } from './people.js';
import { normalizeDb } from './db.js';
import { extraDays, shortfall, yearBalance } from '../shared/settlement.js';
import { runCommand, type CommandContext, type Mutate, type Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { Assignment, Db, Schedule, SeatHolder, ShiftType, User } from '../shared/types.js';

// Commands run as of TODAY. Two-week blocks anchored on 2050-01-01, so block 0
// is 2050-01-01..2050-01-14 and holds TODAY.
const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };

const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', ...extra,
});
const admin = mkUser('admin', 'Ada', { roles: ['role-admin'] });

function mkDb(extra: Partial<Db> = {}): Db {
  return {
    users: [admin, mkUser('a', 'Ann'), mkUser('b', 'Ben')],
    roles: [],
    shiftTypes: [day],
    settings: { maxVacationPerDay: 2, cadence },
    timeOff: [],
    schedules: [],
    trades: [],
    notifications: [],
    awayTime: [],
    holidays: [],
    meta: { rotationCursor: 0 },
    ...extra,
  };
}

const as = (db: Db, uid: string, today = TODAY): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const reasonOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : o.refusal.reason);
const refusalOf =(o: Outcome<unknown>) => (o.ok ? 'ok' : `${o.refusal.reason}: ${o.refusal.message}`);

// A person as the modal sends them: with their usual values.
const usual = (db: Db, userId: string) => ({ userId, ...usualValues(db.users.find((u) => u.id === userId)!) });

// The Build input with every shift type and everyone included, as the modal
// starts out; `extra` overrides any part of it.
type BuildInput = Parameters<typeof buildSchedule>[2];
const fullBuild = (db: Db, extra: Partial<BuildInput> = {}): BuildInput => ({
  blockIndex: 0,
  shiftTypeIds: db.shiftTypes.map((s) => s.id),
  people: db.users.map((u) => usual(db, u.id)),
  ...extra,
});

// ---- build: happy path ----
{
  const db = mkDb({ users: [admin, mkUser('a', 'Ann', { requiredShifts: 7 }), mkUser('b', 'Ben', { requiredShifts: 7 })] });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db)));
  assert.strictEqual(schedule.startDate, '2050-01-01');
  assert.strictEqual(schedule.endDate, '2050-01-14');
  assert.deepStrictEqual(schedule.userIds, ['admin', 'a', 'b']);
  assert.deepStrictEqual(schedule.shiftTypeIds, ['day']);
  assert.deepStrictEqual(db.schedules, [schedule], 'saved');
  assert.strictEqual(schedule.assignments.length + schedule.unfilled.length, 14, 'one Day slot per day');
  assert.notStrictEqual(db.meta.rotationCursor, 0, 'rotation cursor moved forward');
}

// ---- build: non-admin forbidden ----
{
  const db = mkDb();
  assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'a'), fullBuild(db))), 'forbidden: Admin access required.');
  assert.deepStrictEqual(db.schedules, []);
}

// ---- build: each refusal, in the order they're checked ----
{
  const build = (db: Db, extra: Partial<BuildInput>, today = TODAY) =>
    refusalOf(buildSchedule(db, as(db, 'admin', today), fullBuild(db, extra)));

  let db = mkDb({ settings: { maxVacationPerDay: 2, cadence: null } });
  assert.strictEqual(build(db, {}), 'invalid: Configure a schedule cadence in Settings first.');
  db = mkDb({ shiftTypes: [] });
  assert.strictEqual(build(db, {}), 'invalid: Configure at least one shift type first.');
  db = mkDb();
  for (const blockIndex of [undefined, -1, 1.5, 'x'])
    assert.strictEqual(build(db, { blockIndex }), 'invalid: Pick a schedule block.', `blockIndex ${blockIndex}`);
  for (const shiftTypeIds of [undefined, [], 'day'])
    assert.strictEqual(build(db, { shiftTypeIds }), 'invalid: Include at least one shift type.', `shiftTypeIds ${shiftTypeIds}`);
  assert.strictEqual(build(db, { shiftTypeIds: ['day', 'gone'] }), 'invalid: A shift type in this schedule no longer exists.');
  for (const people of [undefined, [], 'a'])
    assert.strictEqual(build(db, { people }), 'invalid: Include at least one person in the block.', `people ${people}`);
  assert.strictEqual(build(db, { people: [usual(db, 'a'), { userId: 'ghost', requiredShifts: null, shiftMaximum: null }] }), 'invalid: A person in this schedule no longer exists.');
  assert.strictEqual(build(db, { people: [usual(db, 'a'), 'b'] }), 'invalid: A person in this schedule no longer exists.');
  assert.deepStrictEqual(db.schedules, [], 'nothing built');
}

// ---- build: refuses a required shifts or shift maximum that isn't a whole number ≥ 0 (or none) ----
{
  const db = mkDb();
  const bad = 'invalid: Required shifts and shift maximum must be whole numbers of 0 or more, or blank.';
  for (const v of [-1, 1.5, 'x', '2', true, {}]) {
    assert.strictEqual(
      refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people: [{ userId: 'a', requiredShifts: v, shiftMaximum: null }] }))),
      bad, `required ${JSON.stringify(v)}`
    );
    assert.strictEqual(
      refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people: [{ userId: 'a', requiredShifts: null, shiftMaximum: v }] }))),
      bad, `max ${JSON.stringify(v)}`
    );
  }
  assert.deepStrictEqual(db.schedules, [], 'nothing built');
  for (const v of [0, 3, null])
    assert.strictEqual(
      refusalOf(buildSchedule(structuredClone(db), as(db, 'admin'), fullBuild(db, { people: [{ userId: 'a', requiredShifts: v, shiftMaximum: v }] }))),
      'ok', `value ${v}`
    );
}

// ---- build: refuses a person sent without a required shifts or shift
// maximum (none is null, never left out) ----
{
  const db = mkDb();
  const missing = "invalid: Give each person's required shifts and shift maximum for this schedule (null for none).";
  for (const person of [{ userId: 'a' }, { userId: 'a', requiredShifts: 2 }, { userId: 'a', shiftMaximum: null }])
    assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people: [person] }))),
      missing, JSON.stringify(person));
  assert.deepStrictEqual(db.schedules, [], 'nothing built');
}

// ---- build: the schedule keeps each included person's required shifts and
// shift maximum ----
{
  const db = mkDb({ users: [admin, mkUser('a', 'Ann', { requiredShifts: 4, maxShiftsOverride: 6 }), mkUser('b', 'Ben', { requiredShifts: 2 })] });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [{ userId: 'a', requiredShifts: 1, shiftMaximum: null }, usual(db, 'b')],
  })));
  assert.deepStrictEqual(schedule.personValues, {
    a: { requiredShifts: 1, shiftMaximum: null },
    b: { requiredShifts: 2, shiftMaximum: null },
  });
  assert.strictEqual(db.users[1].requiredShifts, 4, "Ann's usual values are left alone");
  assert.strictEqual(db.users[1].maxShiftsOverride, 6);
}

// ---- build: a shift maximum of 0 means no maximum, as in the roster ----
{
  const db = mkDb();
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [{ userId: 'a', requiredShifts: 14, shiftMaximum: 0 }],
  })));
  assert.deepStrictEqual(schedule.personValues, { a: { requiredShifts: 14, shiftMaximum: null } });
  assert.strictEqual(schedule.assignments.filter((x) => x.userId === 'a').length, 14, 'Ann works every Day');
}

// ---- build: the generator uses the schedule's values, not the person's usual ones ----
// Ann usually owes 14 and Ben usually owes nothing; this schedule asks 4 of
// Ann and 10 of Ben.
{
  const db = mkDb({ users: [admin, mkUser('a', 'Ann', { requiredShifts: 14 }), mkUser('b', 'Ben')] });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [{ userId: 'a', requiredShifts: 4, shiftMaximum: null }, { userId: 'b', requiredShifts: 10, shiftMaximum: null }],
  })));
  const held = (uid: string) => schedule.assignments.filter((x) => x.userId === uid).length;
  assert.strictEqual(held('a'), 4, 'Ann stops at this schedule\'s requirement');
  assert.strictEqual(held('b'), 10, 'Ben gets this schedule\'s requirement');
  assert.ok(!schedule.warnings!.some((w) => w.includes('required shifts')), 'no one is short');
}

// ---- the selectable window is the current block and the next 4 ----
{
  const outside = 'invalid: That block is outside the selectable window.';
  // As of 2050-01-15, block 1 (2050-01-15..28) is current: blocks 1..5 are offered.
  const late = '2050-01-15';
  const build = (blockIndex: number) => {
    const db = mkDb();
    return refusalOf(buildSchedule(db, as(db, 'admin', late), fullBuild(db, { blockIndex })));
  };
  assert.strictEqual(build(0), outside, 'a block that has ended');
  assert.strictEqual(build(1), 'ok', 'the current block');
  assert.strictEqual(build(5), 'ok', 'the fifth block offered');
  assert.strictEqual(build(6), outside, 'one past the window');
  // On a block's last day it is still current.
  const db = mkDb();
  assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'admin', '2050-01-14'), fullBuild(db))), 'ok');
}

// ---- build: a block that already has a schedule ----
{
  const db = mkDb();
  value(buildSchedule(db, as(db, 'admin'), fullBuild(db)));
  const cursor = db.meta.rotationCursor;
  assert.strictEqual(
    refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db))),
    'invalid: A schedule for this block already exists — use Rebuild to redo it.'
  );
  assert.strictEqual(db.schedules.length, 1);
  assert.strictEqual(db.meta.rotationCursor, cursor, 'cursor untouched');
  assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { blockIndex: 1 }))), 'ok', 'the next block is free');
}

// ---- build: only the included people are scheduled ----
{
  const db = mkDb();
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people: [usual(db, 'a'), usual(db, 'a')] })));
  assert.deepStrictEqual(schedule.userIds, ['a'], 'a person listed twice is included once');
  assert.ok(schedule.assignments.every((x) => x.userId === 'a'));
}

// ---- build: a left-out shift type has no shifts in the schedule ----
// Nobody may work the Night (it's role-gated to a role no one has), so a
// built Night would be all open shifts with warnings.
{
  const nightOnly: ShiftType = {
    id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null,
    staffRequired: 1, standby: false, color: '#888888', allowedRoles: ['role-nurse'],
  };
  const db = mkDb({ shiftTypes: [day, nightOnly] });
  const both = structuredClone(db);
  const withNight = value(buildSchedule(both, as(both, 'admin'), fullBuild(both)));
  assert.ok(withNight.unfilled.some((s) => s.shiftTypeId === 'night'), 'built with the Night, it is open');
  assert.ok(withNight.warnings!.some((w) => w.startsWith('Open shift: Night')));

  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { shiftTypeIds: ['day'] })));
  assert.deepStrictEqual(schedule.shiftTypeIds, ['day']);
  assert.ok(!schedule.assignments.some((a) => a.shiftTypeId === 'night'), 'no Night assignments');
  assert.ok(!schedule.unfilled.some((s) => s.shiftTypeId === 'night'), 'no open Nights');
  assert.ok(!schedule.warnings!.some((w) => w.includes('Night')), 'no Night warnings');
  assert.strictEqual(schedule.assignments.length + schedule.unfilled.length, 14, 'one Day slot per day');
}

// ---- build: schedulable days count only included shift types ----
// Ann needs 3 shifts; only a weekly Saturday shift is included (Sat 2050-01-01
// and 08), and a must-off day on the 8th leaves her 1 schedulable day. Her
// vacation charge for the 8th is explained from the included Saturdays alone:
// counting the left-out daily Night would give 13 schedulable days.
{
  const sat: ShiftType = { ...day, id: 'sat', name: 'Saturday', frequency: 'weekly', dayOfWeek: 6 };
  const nightDaily: ShiftType = { ...day, id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00' };
  const db = mkDb({
    users: [admin, mkUser('a', 'Ann', { requiredShifts: 3 })],
    shiftTypes: [sat, nightDaily],
    timeOff: [{ id: 't1', userId: 'a', date: '2050-01-08', type: 'vacation' }],
  });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    shiftTypeIds: ['sat'], people: [usual(db, 'a')],
  })));
  assert.deepStrictEqual(schedule.assignments.map((a) => a.date), ['2050-01-01']);
  assert.ok(
    schedule.warnings!.includes('Ann charged 1 vacation day: 1 unavoidable (only 1 schedulable day for 3 required).'),
    schedule.warnings!.join('\n')
  );
}

// ---- build, reassign: schedulable days leave out days whose every seat is a
// contractor shift, as the generator counts them ----
// Ann needs all 14 Days; a must-off day on the 9th and contractors on the 2nd,
// 5th and 6th leave her 10 days she could work. Her charge is explained from
// those 10 (counting the contracted days would say 13), and stays so after a
// reassign re-summarizes the schedule.
{
  const db = mkDb({
    users: [admin, mkUser('a', 'Ann', { requiredShifts: 14 })],
    timeOff: [{ id: 't1', userId: 'a', date: '2050-01-09', type: 'vacation' }],
  });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [usual(db, 'a')],
    contractorShifts: ['2050-01-02', '2050-01-05', '2050-01-06'].map((date) => ({ date, shiftTypeId: 'day', label: null })),
  })));
  const explained = 'Ann charged 1 vacation day: 1 unavoidable (only 10 schedulable days for 14 required).';
  assert.ok(schedule.warnings!.includes(explained), schedule.warnings!.join('\n'));
  // Releasing one contractor shift to open gives her that day back.
  value(reassignShift(db, as(db, 'admin'), {
    id: schedule.id, date: '2050-01-06', shiftTypeId: 'day', from: { kind: 'contractor' }, to: { kind: 'open' },
  }));
  assert.ok(schedule.warnings!.includes('Ann charged 1 vacation day: 1 unavoidable (only 11 schedulable days for 14 required).'),
    schedule.warnings!.join('\n'));
}

// ---- build: contractor shifts are neither assigned nor unfilled ----
// A fully contracted Day gets no employee; a two-seat Evening with one seat
// contracted gets one employee. The same seat may be contracted twice.
{
  const eve: ShiftType = { ...day, id: 'eve', name: 'Evening', startTime: '16:00', endTime: '23:00', staffRequired: 2 };
  const db = mkDb({ shiftTypes: [day, eve] });
  const contractorShifts = [
    { date: '2050-01-02', shiftTypeId: 'day', label: 'Dana' },
    { date: '2050-01-03', shiftTypeId: 'day' },
    { date: '2050-01-04', shiftTypeId: 'eve', label: '  ' },
    { date: '2050-01-05', shiftTypeId: 'eve', label: 'Eli' },
    { date: '2050-01-05', shiftTypeId: 'eve', label: 'Eli' },
  ];
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { contractorShifts })));
  assert.deepStrictEqual(schedule.contractorShifts, [
    { date: '2050-01-02', shiftTypeId: 'day', label: 'Dana' },
    { date: '2050-01-03', shiftTypeId: 'day', label: null },
    { date: '2050-01-04', shiftTypeId: 'eve', label: null },
    { date: '2050-01-05', shiftTypeId: 'eve', label: 'Eli' },
    { date: '2050-01-05', shiftTypeId: 'eve', label: 'Eli' },
  ], 'kept, blank labels as none');
  const seatsHeld = (date: string, shiftTypeId: string) =>
    [...schedule.assignments, ...schedule.unfilled].filter((s) => s.date === date && s.shiftTypeId === shiftTypeId).length;
  assert.strictEqual(seatsHeld('2050-01-02', 'day'), 0, 'fully contracted Day: no employee, not open');
  assert.strictEqual(seatsHeld('2050-01-03', 'day'), 0);
  assert.strictEqual(seatsHeld('2050-01-04', 'eve'), 1, 'one Evening seat left to fill');
  assert.strictEqual(seatsHeld('2050-01-05', 'eve'), 0, 'both Evening seats contracted');
  assert.strictEqual(seatsHeld('2050-01-06', 'day'), 1, 'an uncontracted day is untouched');
  assert.strictEqual(schedule.assignments.length + schedule.unfilled.length, 14 * 3 - 5, 'every other seat is assigned or open');

  const plain = value(buildSchedule(mkDb(), as(mkDb(), 'admin'), fullBuild(mkDb())));
  assert.deepStrictEqual(plain.contractorShifts, [], 'none given: none');
}

// ---- build: contractor shifts never count or settle ----
// Ann owes 10 shifts and Ben 2. Contractors hold three Days; nobody is
// credited with them, no open-shift warning names them, and dropping them
// from the schedule changes no one's counts, shortfall, extra days or year
// balance.
{
  const db = mkDb({
    users: [admin, mkUser('a', 'Ann', { requiredShifts: 10 }), mkUser('b', 'Ben', { requiredShifts: 2 })],
    timeOff: [{ id: 't1', userId: 'a', date: '2050-01-09', type: 'vacation' }],
  });
  const contracted = ['2050-01-02', '2050-01-05', '2050-01-09'];
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [usual(db, 'a'), usual(db, 'b')],
    contractorShifts: contracted.map((date) => ({ date, shiftTypeId: 'day', label: 'Dana' })),
  })));
  const held = (uid: string) => schedule.assignments.filter((x) => x.userId === uid).length;
  assert.strictEqual(schedule.counts!.a, held('a'), "Ann's count is her assignments");
  assert.strictEqual(schedule.counts!.b, held('b'));
  assert.strictEqual(held('a') + held('b') + schedule.unfilled.length, 11, 'the 11 uncontracted Days');
  assert.ok(!schedule.warnings!.some((w) => w.startsWith('Open shift') && contracted.some((d) => w.includes(d))),
    schedule.warnings!.join('\n'));

  const without = { ...structuredClone(schedule), contractorShifts: [] };
  const dbWithout = { ...db, schedules: [without] };
  assert.deepStrictEqual(summarizeSchedule(dbWithout, without), summarizeSchedule(db, schedule));
  for (const u of db.users) {
    assert.strictEqual(shortfall(db, schedule, u), shortfall(dbWithout, without, u), `${u.name} shortfall`);
    assert.strictEqual(extraDays(db, schedule, u), extraDays(dbWithout, without, u), `${u.name} extra days`);
    assert.deepStrictEqual(yearBalance(db, u, 2050), yearBalance(dbWithout, u, 2050), `${u.name} year balance`);
  }
}

// ---- build: refused contractor shifts ----
// Block 0 is 2050-01-01..14; New Year's Day is a closed holiday, and the
// Saturday shift only runs on Saturdays (the 1st and 8th).
{
  const sat: ShiftType = { ...day, id: 'sat', name: 'Saturday', frequency: 'weekly', dayOfWeek: 6 };
  const eve: ShiftType = { ...day, id: 'eve', name: 'Evening', startTime: '16:00', endTime: '23:00' };
  const db = mkDb({
    shiftTypes: [day, sat, eve],
    holidays: [{ id: 'h1', name: "New Year's Day", recurrence: { type: 'yearly', month: 1, day: 1 }, workable: false }],
  });
  const build = (contractorShifts: unknown) =>
    refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { shiftTypeIds: ['day', 'sat'], contractorShifts })));
  const c = (date: string, shiftTypeId: string, label?: unknown) => ({ date, shiftTypeId, label });

  assert.strictEqual(build([c('2050-01-02', 'eve')]),
    'invalid: A contractor shift on 2050-01-02 is on a shift type this schedule leaves out.');
  assert.strictEqual(build([c('2050-01-02', 'gone')]),
    'invalid: A contractor shift on 2050-01-02 is on a shift type this schedule leaves out.');
  assert.strictEqual(build([c('2050-01-15', 'day')]), 'invalid: A contractor shift on 2050-01-15 is outside the block.');
  assert.strictEqual(build([c('2049-12-31', 'day')]), 'invalid: A contractor shift on 2049-12-31 is outside the block.');
  assert.strictEqual(build([c('2050-01-01', 'day')]), 'invalid: A contractor shift on 2050-01-01 falls on a closed holiday.');
  assert.strictEqual(build([c('2050-01-02', 'day'), c('2050-01-02', 'day')]),
    'invalid: Day on 2050-01-02 has more contractor shifts than seats (1).');
  assert.strictEqual(build([c('2050-01-03', 'sat')]),
    'invalid: Saturday on 2050-01-03 has more contractor shifts than seats (0).', 'a day the shift does not run');
  assert.strictEqual(build('x'), 'invalid: Contractor shifts must be a list.');
  assert.strictEqual(build([{ date: '2050-01-02' }]), 'invalid: A contractor shift needs a date and a shift type.');
  assert.strictEqual(build([c('2050-01-02', 'day', 7)]), "invalid: A contractor's name must be text.");
  assert.strictEqual(build([c('2050-01-02', 'day', 'x'.repeat(81))]),
    "invalid: A contractor's name can be at most 80 characters.");
  assert.deepStrictEqual(db.schedules, [], 'nothing built');
  assert.strictEqual(build([c('2050-01-08', 'sat', 'x'.repeat(80))]), 'ok');
}

// ---- build: the generator schedules around outside shifts ----
// Ann needs all 14 Days and is the only person. She works ER nights (19:00 to
// 07:00) on 2049-12-31 (the night before the block), the 5th and the 10th,
// and has a must-off day on the 2nd. A Day needs the date to itself and 8
// hours of rest either side, so she can't work the 1st (the night ends at
// 07:00), 5th, 6th, 10th or 11th: she gets the 8 Days left, and the rest stay
// open. Outside shifts never count
// toward her required shifts and are never charged: her one vacation day is
// for the must-off day. Her 11 schedulable days leave out the outside-shift
// days and the must-off day.
{
  const db = mkDb({
    users: [admin, mkUser('a', 'Ann', { requiredShifts: 14 })],
    timeOff: [{ id: 't1', userId: 'a', date: '2050-01-02', type: 'vacation' }],
    outsideShiftTypes: [{ id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }],
    outsideShifts: ['2049-12-31', '2050-01-05', '2050-01-10'].map((date, i) => ({ id: `os-${i}`, userId: 'a', date, outsideShiftTypeId: 'ost-er' })),
  });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people: [usual(db, 'a')] })));
  assert.deepStrictEqual(
    schedule.assignments.map((a) => a.date).sort(),
    ['2050-01-03', '2050-01-04', '2050-01-07', '2050-01-08', '2050-01-09', '2050-01-12', '2050-01-13', '2050-01-14']
  );
  assert.strictEqual(schedule.unfilled.length, 6);
  assert.deepStrictEqual(schedule.vacationCharges, [{ userId: 'a', date: '2050-01-02', cause: 'shortfall' }]);
  assert.ok(schedule.warnings!.includes('Ann has 8 of 14 required shifts, 1 covered by vacation day — 5 short.'), schedule.warnings!.join('\n'));
  assert.ok(
    schedule.warnings!.includes('Ann charged 1 vacation day: 1 unavoidable (only 11 schedulable days for 14 required).'),
    schedule.warnings!.join('\n')
  );
}

// ---- reassign ----
// Bea holds a Day on the 5th and a Night on the 9th; a Day on the 12th and a
// Night on the 10th are open.
const night: ShiftType = { id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const A = (userId: string, date: string, shiftTypeId: string): Assignment => ({ userId, date, shiftTypeId });
const dayShift = { date: '2099-01-12', shiftTypeId: 'day' };
const nightShift = { date: '2099-01-10', shiftTypeId: 'night' };

// Bea's `maxShiftsOverride` is the schedule's shift maximum for her (her
// usual value when it was built).
function reassignDb(bea: Record<string, unknown> = {}, extra: Partial<Db> = {}): Db {
  const users = [admin, mkUser('bea', 'Bea', bea), mkUser('cy', 'Cy')];
  const schedule: Schedule = {
    id: 'sch1', startDate: '2099-01-01', endDate: '2099-01-31',
    createdAt: '2099-01-01T00:00:00Z', version: 1, userIds: ['admin', 'bea', 'cy'],
    personValues: Object.fromEntries(users.map((u) => [u.id, usualValues(u)])),
    assignments: [A('bea', '2099-01-05', 'day'), A('bea', '2099-01-09', 'night')],
    unfilled: [dayShift, nightShift], counts: {}, warnings: [],
  };
  return mkDb({
    users,
    shiftTypes: [day, night],
    schedules: [schedule],
    ...extra,
  });
}
type ReassignInput = Parameters<typeof reassignShift>[2];
// Who holds a seat: a person, a contractor, or no one (open).
const OPEN: SeatHolder = { kind: 'open' };
const person = (userId: string): SeatHolder => ({ kind: 'person', userId });
const contractor = (label: string | null = null): SeatHolder => ({ kind: 'contractor', label });
const reassign = (db: Db, input: Partial<ReassignInput>, uid = 'admin') =>
  reassignShift(db, as(db, uid), { id: 'sch1', from: OPEN, to: person('bea'), ...dayShift, ...input });

// Filling an open shift moves it to the assignments and re-summarizes.
{
  const db = reassignDb();
  const schedule = value(reassign(db, {}));
  assert.ok(schedule.assignments.some((x) => x.userId === 'bea' && x.date === '2099-01-12' && x.shiftTypeId === 'day'));
  assert.deepStrictEqual(schedule.unfilled, [nightShift]);
  assert.strictEqual(schedule.counts!.bea, 3, 'counts re-summarized');
}

const warningsOf = (o: Outcome<unknown>) => (o.ok ? undefined : o.refusal.warnings);
const atMax = 'Bea is already at their maximum of 2 shifts for this schedule.';
const pastNights = 'Bea would exceed their 1-night limit on consecutive overnight shifts.';
const mustOffMsg = "2099-01-12 is one of Bea's must-off days.";
const vacation = (id: string, date: string) => ({ id, userId: 'bea', date, type: 'vacation' as const });

// The shift maximum warns, and the reassign goes through once confirmed.
{
  const db = reassignDb({ maxShiftsOverride: 2 });
  const refused = reassign(db, {});
  assert.strictEqual(refusalOf(refused), `unconfirmed: ${atMax}`);
  assert.deepStrictEqual(warningsOf(refused), [{ kind: 'shift maximum', message: atMax }]);
  const schedule = value(reassign(db, { confirmedWarnings: [atMax] }));
  assert.ok(schedule.assignments.some((x) => x.userId === 'bea' && x.date === '2099-01-12'));
}

// An outside shift is a hard rule: the reassign is refused outright, with no
// warning to confirm past, even alongside a confirmed limit. Bea works an ER
// night on the 11th (to 07:00 on the 12th) and an ER evening on the 10th.
{
  const db = reassignDb({ maxShiftsOverride: 2 }, {
    outsideShiftTypes: [
      { id: 'ost-night', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] },
      { id: 'ost-eve', name: 'ER Evening', startTime: '15:00', endTime: '20:00', allowedRoles: [] },
    ],
    outsideShifts: [
      { id: 'os-1', userId: 'bea', date: '2099-01-11', outsideShiftTypeId: 'ost-night' },
      { id: 'os-2', userId: 'bea', date: '2099-01-10', outsideShiftTypeId: 'ost-eve' },
    ],
  });
  const rest = 'Bea would have less than 8 hours of rest around that shift.';
  const sameDay = 'Bea already works a shift that day.';
  for (const confirmedWarnings of [[], [atMax, rest, sameDay]]) {
    const r = reassign(db, { confirmedWarnings });
    assert.strictEqual(refusalOf(r), `invalid: ${rest}`);
    assert.strictEqual(warningsOf(r), undefined, 'nothing to confirm');
    assert.strictEqual(refusalOf(reassign(db, { ...nightShift, confirmedWarnings })), `invalid: ${sameDay}`);
  }
  assert.ok(!db.schedules[0].assignments.some((x) => x.date === '2099-01-10' || x.date === '2099-01-12'), 'nothing reassigned');
}

// The shift maximum is the schedule's, not Bea's usual one.
{
  const usualOnly = reassignDb({ maxShiftsOverride: 2 });
  usualOnly.schedules[0].personValues = { bea: { requiredShifts: null, shiftMaximum: null } };
  value(reassign(usualOnly, {}));
  const scheduleOnly = reassignDb();
  scheduleOnly.schedules[0].personValues = { bea: { requiredShifts: null, shiftMaximum: 2 } };
  assert.strictEqual(refusalOf(reassign(scheduleOnly, {})), `unconfirmed: ${atMax}`);
}

// ---- changing someone's usual values after a build leaves that schedule's
// settlement unchanged when it is next re-settled ----
{
  const db = mkDb({ users: [admin, mkUser('a', 'Ann', { requiredShifts: 5 }), mkUser('b', 'Ben')] });
  const schedule = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, {
    people: [{ userId: 'a', requiredShifts: 5, shiftMaximum: 5 }, { userId: 'b', requiredShifts: 9, shiftMaximum: null }],
  })));
  const ann = db.users[1];
  ann.requiredShifts = 14;
  ann.maxShiftsOverride = 1;
  // Hand one of Ben's shifts to Ann, then back: a re-settle each time.
  const bens = schedule.assignments.find((x) => x.userId === 'b')!;
  const move = (from: string, to: string) => reassignShift(db, as(db, 'admin'), {
    id: schedule.id, date: bens.date, shiftTypeId: 'day', from: person(from), to: person(to),
  });
  const atFive = 'Ann is already at their maximum of 5 shifts for this schedule.';
  assert.strictEqual(refusalOf(move('b', 'a')), `unconfirmed: ${atFive}`, "the schedule's maximum, not her new usual 1");
  value(reassignShift(db, as(db, 'admin'), { id: schedule.id, date: bens.date, shiftTypeId: 'day', from: person('b'), to: person('a'), confirmedWarnings: [atFive] }));
  value(move('a', 'b'));
  assert.ok(!schedule.warnings!.some((w) => w.startsWith('Ann has')), 'still owes 5, not her new usual 14');
  assert.deepStrictEqual(schedule.personValues!.a, { requiredShifts: 5, shiftMaximum: 5 });
}

// The consecutive-night limit warns, and goes through once confirmed.
{
  const db = reassignDb({ maxConsecutiveNights: 1 });
  assert.deepStrictEqual(warningsOf(reassign(db, nightShift)), [{ kind: 'consecutive-night limit', message: pastNights }]);
  value(reassign(db, { ...nightShift, confirmedWarnings: [pastNights] }));
}

// Past both limits lists both; confirming only one is refused with both again.
{
  const db = reassignDb({ maxConsecutiveNights: 1, maxShiftsOverride: 2 });
  const both = [
    { kind: 'consecutive-night limit', message: pastNights },
    { kind: 'shift maximum', message: atMax },
  ];
  assert.deepStrictEqual(warningsOf(reassign(db, nightShift)), both);
  assert.deepStrictEqual(warningsOf(reassign(db, { ...nightShift, confirmedWarnings: [atMax] })), both);
  value(reassign(db, { ...nightShift, confirmedWarnings: [pastNights, atMax] }));
}

// Confirming a warning of the same kind but a different message doesn't count.
{
  const db = reassignDb({ maxShiftsOverride: 2 });
  const stale = 'Bea is already at their maximum of 3 shifts for this schedule.';
  const refused = reassign(db, { confirmedWarnings: ['shift maximum', stale] });
  assert.deepStrictEqual(warningsOf(refused), [{ kind: 'shift maximum', message: atMax }]);
}

// A hard rule blocks even with the warnings confirmed.
{
  const db = reassignDb({ maxShiftsOverride: 2 }, {
    awayTime: [{ id: 'aw1', userId: 'bea', start: '2099-01-12', end: '2099-01-12' }] as Db['awayTime'],
  });
  assert.strictEqual(refusalOf(reassign(db, { confirmedWarnings: [atMax] })), 'invalid: Bea is on away time that day.');
}

// One shift a day blocks.
{
  const db = reassignDb();
  db.schedules[0].unfilled.push({ date: '2099-01-05', shiftTypeId: 'night' });
  const r = reassign(db, { date: '2099-01-05', shiftTypeId: 'night', from: OPEN });
  assert.strictEqual(reasonOf(r), 'invalid', 'already working that day');
}

// An affordable must-off day blocks, confirmed or not.
{
  const db = reassignDb({}, { timeOff: [vacation('t1', '2099-01-12')] });
  assert.strictEqual(refusalOf(reassign(db, { confirmedWarnings: [mustOffMsg] })), `invalid: ${mustOffMsg}`);
}

// An unaffordable must-off day (two against a balance of one) warns, then goes through.
{
  const db = reassignDb({ vacationDays: 1 }, { timeOff: [vacation('t1', '2099-01-12'), vacation('t2', '2099-01-13')] });
  const refused = reassign(db, {});
  assert.strictEqual(refusalOf(refused), `unconfirmed: ${mustOffMsg}`);
  assert.deepStrictEqual(warningsOf(refused), [{ kind: 'must-off day', message: mustOffMsg }]);
  const schedule = value(reassign(db, { confirmedWarnings: [mustOffMsg] }));
  assert.deepStrictEqual(schedule.unfilled, [nightShift]);
}

// Handing a shift to someone else, and unassigning it back to open.
{
  const db = reassignDb();
  const handed = value(reassign(db, { date: '2099-01-05', shiftTypeId: 'day', from: person('bea'), to: person('cy') }));
  assert.ok(handed.assignments.some((x) => x.userId === 'cy' && x.date === '2099-01-05'));
  assert.strictEqual(handed.counts!.cy, 1);
  const opened = value(reassign(db, { date: '2099-01-05', shiftTypeId: 'day', from: person('cy'), to: OPEN }));
  assert.ok(!opened.assignments.some((x) => x.date === '2099-01-05'));
  assert.ok(opened.unfilled.some((x) => x.date === '2099-01-05' && x.shiftTypeId === 'day'));
}

// Lookups that fail.
{
  const db = reassignDb();
  assert.strictEqual(refusalOf(reassign(db, { id: 'nope' })), 'not_found: Schedule not found.');
  assert.strictEqual(refusalOf(reassign(db, { shiftTypeId: 'gone' })), 'invalid: Shift type no longer exists.');
  assert.strictEqual(refusalOf(reassign(db, { to: person('ghost') })), 'not_found: Employee not found.');
  assert.strictEqual(refusalOf(reassign(db, { to: OPEN })), 'invalid: Pick who takes the open shift.');
  assert.strictEqual(refusalOf(reassign(db, { date: '2099-01-20' })), 'not_found: Open shift not found.');
  assert.strictEqual(refusalOf(reassign(db, { from: person('cy') })), 'not_found: Assignment not found.');
  assert.strictEqual(db.schedules[0].version, 1, 'a refused reassign leaves the version');
}

// Every reassign bumps the schedule's version, contractor moves included (a
// Rebuild pre-filled before it is then refused as stale).
{
  const db = reassignDb();
  const version = () => db.schedules[0].version;
  value(reassign(db, {}));
  assert.strictEqual(version(), 2, 'open → person');
  value(reassign(db, { from: person('bea'), to: person('cy') }));
  assert.strictEqual(version(), 3, 'person → person');
  value(reassign(db, { from: person('cy'), to: OPEN }));
  assert.strictEqual(version(), 4, 'person → open');
  value(reassign(db, { from: OPEN, to: contractor('Dana') }));
  assert.strictEqual(version(), 5, 'open → contractor');
  value(reassign(db, { from: contractor('Dana'), to: person('cy') }));
  assert.strictEqual(version(), 6, 'contractor → person');
  value(reassign(db, { from: person('cy'), to: contractor() }));
  assert.strictEqual(version(), 7, 'person → contractor');
  value(reassign(db, { from: contractor(), to: OPEN }));
  assert.strictEqual(version(), 8, 'contractor → open');
}

// A shift type the schedule leaves out can't be reassigned onto.
{
  const db = reassignDb();
  db.schedules[0].shiftTypeIds = ['day'];
  assert.strictEqual(
    refusalOf(reassign(db, { ...nightShift, to: person('cy') })),
    "invalid: That shift type isn't included in this schedule."
  );
  value(reassign(db, { to: person('cy') }));
}

// ---- reassign: re-settles the schedule (ADR 0004) ----
const shortfallOn = (date: string, userId = 'bea') => ({ userId, date, cause: 'shortfall' as const });
const chargesOf = (s: Schedule, userId = 'bea') => (s.vacationCharges ?? []).filter((c) => c.userId === userId);

// Reassigned onto a charged must-off day, Bea loses that charge; still short,
// it moves to her next unworked must-off day.
{
  // Two must-off days against a balance of one: both unaffordable. She owes 4,
  // works 2, and the one day she can afford is charged on the 12th.
  const db = reassignDb({ requiredShifts: 4, vacationDays: 1 }, {
    timeOff: [vacation('t1', '2099-01-12'), vacation('t2', '2099-01-13')],
  });
  db.schedules[0].vacationCharges = [shortfallOn('2099-01-12')];
  const schedule = value(reassign(db, { confirmedWarnings: [mustOffMsg] }));
  assert.deepStrictEqual(chargesOf(schedule), [shortfallOn('2099-01-13')]);
}

// With no unworked must-off day left, the charge she loses becomes uncovered
// shortfall, and the warnings say so.
{
  // She already works the 13th (unaffordable, so the admin could put her
  // there). Owing 5 with 3 worked, her one affordable day is charged on the 12th.
  const db = reassignDb({ requiredShifts: 5, vacationDays: 1 }, {
    timeOff: [vacation('t1', '2099-01-12'), vacation('t2', '2099-01-13')],
  });
  db.schedules[0].assignments.push(A('bea', '2099-01-13', 'day'));
  db.schedules[0].vacationCharges = [shortfallOn('2099-01-12')];
  const schedule = value(reassign(db, { confirmedWarnings: [mustOffMsg] }));
  assert.deepStrictEqual(chargesOf(schedule), []);
  assert.ok(schedule.warnings!.includes('Bea has 4 of 5 required shifts — 1 short.'), schedule.warnings!.join('\n'));
}

// Losing a seat below her required shifts charges Bea on her earliest unworked
// must-off day, whether the seat goes to someone else, open or a contractor.
for (const to of [person('cy'), OPEN, contractor('Dana')]) {
  const db = reassignDb({ requiredShifts: 2 }, {
    timeOff: [vacation('t1', '2099-01-14'), vacation('t2', '2099-01-20')],
  });
  const schedule = value(reassign(db, { date: '2099-01-05', from: person('bea'), to }));
  assert.deepStrictEqual(chargesOf(schedule), [shortfallOn('2099-01-14')], to.kind);
  const shown = schedule.warnings!.join('\n');
  assert.ok(!shown.includes('Bea has'), `the charge covers her shortfall: ${shown}`);
  assert.ok(shown.includes('Bea charged 1 vacation day'), shown);
}

// The whole schedule re-settles, not just the two people on the seat: a saved
// charge a fresh settle wouldn't give is dropped, and a missing one added.
{
  const db = reassignDb({}, { timeOff: [{ ...vacation('t1', '2099-01-14'), userId: 'cy' }] });
  db.users.find((u) => u.id === 'cy')!.requiredShifts = 1;
  db.schedules[0].personValues!.cy = { requiredShifts: 1, shiftMaximum: null };
  db.schedules[0].vacationCharges = [shortfallOn('2099-01-20')]; // Bea isn't short
  const schedule = value(reassign(db, { ...nightShift, to: contractor('Dana') }));
  assert.deepStrictEqual(schedule.vacationCharges, [shortfallOn('2099-01-14', 'cy')]);
}

// Giveaway and legacy charges are untouched, and count toward required shifts
// first.
{
  const db = reassignDb({ requiredShifts: 3 }, {
    timeOff: [vacation('t1', '2099-01-14'), vacation('t2', '2099-01-20')],
  });
  const giveaway = { userId: 'bea', date: '2099-01-07', cause: 'giveaway' as const };
  const legacy = { userId: 'bea', date: '2099-01-01', cause: 'legacy' as const };
  db.schedules[0].vacationCharges = [giveaway, legacy];
  // Owing 3, she works 2 and holds 2 fixed charges: not short. Losing a seat
  // leaves her 1 + 2, still not short.
  let schedule = value(reassign(db, { date: '2099-01-05', from: person('bea'), to: OPEN }));
  assert.deepStrictEqual(chargesOf(schedule), [giveaway, legacy]);
  // Losing the other leaves her 0 + 2: one shortfall charge, after the fixed ones.
  schedule = value(reassign(db, { ...{ date: '2099-01-09', shiftTypeId: 'night' }, from: person('bea'), to: OPEN }));
  assert.deepStrictEqual(chargesOf(schedule), [giveaway, legacy, shortfallOn('2099-01-14')]);
}

// Left with fewer extra days than she elected, Bea's election is trimmed in
// the giveaway order: incentive days first, then vacation.
{
  const db = reassignDb({ requiredShifts: 0 });
  db.schedules[0].personValues!.bea = { requiredShifts: 0, shiftMaximum: null };
  db.schedules[0].extraElections = { bea: { incentive: 1, vacationByYear: { 2099: 1 } } };
  let schedule = value(reassign(db, { date: '2099-01-05', from: person('bea'), to: person('cy') }));
  assert.deepStrictEqual(schedule.extraElections!.bea, { incentive: 0, vacationByYear: { 2099: 1 } });
  schedule = value(reassign(db, { ...{ date: '2099-01-09', shiftTypeId: 'night' }, from: person('bea'), to: OPEN }));
  assert.deepStrictEqual(schedule.extraElections!.bea, { incentive: 0, vacationByYear: {} });
}

// ---- reassign: an overdrawn year warns the admin (ADR 0004) ----
// Bea owes nothing and elected both her extra days as 2099 vacation. She has
// no allowance of her own, and `spent` days of 2099 are charged on another
// schedule.
function electedDb(spent: number): Db {
  const db = reassignDb({ requiredShifts: 0, vacationDays: 0 });
  db.schedules[0].personValues!.bea = { requiredShifts: 0, shiftMaximum: null };
  db.schedules[0].extraElections = { bea: { incentive: 0, vacationByYear: { 2099: 2 } } };
  db.schedules.unshift({
    id: 'sch0', startDate: '2099-03-01', endDate: '2099-03-31', createdAt: '2099-01-01T00:00:00Z', version: 1, userIds: ['bea'],
    assignments: [], unfilled: [], counts: {}, warnings: [],
    vacationCharges: Array.from({ length: spent }, (_, i) => shortfallOn(`2099-03-0${i + 1}`)),
  });
  return db;
}
const overdrawn = (name: string, year: number) => ({
  kind: 'overdrawn year',
  message: `This would overdraw ${name}'s ${year} vacation year: it takes back elected vacation days already used.`,
});
const sch1 = (db: Db) => db.schedules.find((s) => s.id === 'sch1')!;

// Taking a seat from Bea trims an elected day she has already spent: the
// warning names her (the one giving the seat up) and the year, and once
// confirmed the move goes through and the election is trimmed.
for (const to of [person('cy'), OPEN, contractor('Dana')]) {
  const db = electedDb(2);
  const move = { date: '2099-01-05', from: person('bea'), to };
  const refused = reassign(db, move);
  assert.strictEqual(reasonOf(refused), 'unconfirmed', to.kind);
  assert.deepStrictEqual(warningsOf(refused), [overdrawn('Bea', 2099)], to.kind);
  assert.deepStrictEqual(sch1(db).extraElections!.bea, { incentive: 0, vacationByYear: { 2099: 2 } }, 'nothing changed');
  const schedule = value(reassign(db, { ...move, confirmedWarnings: [overdrawn('Bea', 2099).message] }));
  assert.deepStrictEqual(schedule.extraElections!.bea, { incentive: 0, vacationByYear: { 2099: 1 } }, to.kind);
}

// With the trimmed day unspent, the same move overdraws nobody: no warning.
{
  const db = electedDb(1);
  const schedule = value(reassign(db, { date: '2099-01-05', from: person('bea'), to: person('cy') }));
  assert.deepStrictEqual(schedule.extraElections!.bea, { incentive: 0, vacationByYear: { 2099: 1 } });
}

// Nothing re-settles on load: a schedule whose saved charges and elections
// differ from a fresh settle keeps them until its next reassign.
{
  const db = reassignDb({ requiredShifts: 0 });
  db.schedules[0].personValues!.bea = { requiredShifts: 0, shiftMaximum: null };
  const stale = {
    vacationCharges: [shortfallOn('2099-01-20')], // Bea isn't short
    extraElections: { bea: { incentive: 5, vacationByYear: { 2099: 3 } } }, // more than her 2 extra days
  };
  Object.assign(db.schedules[0], structuredClone(stale));
  const loaded = normalizeDb(structuredClone(db));
  assert.deepStrictEqual(loaded.schedules[0].vacationCharges, stale.vacationCharges);
  assert.deepStrictEqual(loaded.schedules[0].extraElections, stale.extraElections);
  const schedule = value(reassign(loaded, { ...nightShift, to: contractor() }));
  assert.deepStrictEqual(schedule.vacationCharges, []);
  assert.deepStrictEqual(schedule.extraElections!.bea, { incentive: 0, vacationByYear: { 2099: 2 } });
}

// ---- reassign: people whose settlement changed are told ----
const notesFor = (db: Db, uid: string) => db.notifications.filter((n) => n.userId === uid);
const settlementNote = (changes: string) =>
  `Your settlement on the 2099-01-01 → 2099-01-31 schedule changed after an admin reassigned a shift: ${changes}.`;

// Losing a seat charges Bea: she gets one notification naming the schedule
// and the charge's date, with no trade. Cy, whose settlement didn't change,
// and the admin get none.
{
  const db = reassignDb({ requiredShifts: 2 }, {
    timeOff: [vacation('t1', '2099-01-14'), vacation('t2', '2099-01-20')],
  });
  value(reassign(db, { date: '2099-01-05', from: person('bea'), to: person('cy') }));
  const [note, ...more] = notesFor(db, 'bea');
  assert.deepStrictEqual(more, []);
  assert.strictEqual(note.message, settlementNote('vacation charged on 2099-01-14'));
  assert.strictEqual(note.tradeId, undefined);
  assert.strictEqual(note.read, false);
  assert.deepStrictEqual(notesFor(db, 'cy'), []);
  assert.deepStrictEqual(notesFor(db, 'admin'), []);
}

// Bystanders are told too: filling an open seat with a contractor touches
// neither Bea nor Cy, but the re-settle drops Bea's stale charge and charges
// Cy, who is a shift short.
{
  const db = reassignDb({}, { timeOff: [{ ...vacation('t1', '2099-01-14'), userId: 'cy' }] });
  db.users.find((u) => u.id === 'cy')!.requiredShifts = 1;
  db.schedules[0].personValues!.cy = { requiredShifts: 1, shiftMaximum: null };
  db.schedules[0].vacationCharges = [shortfallOn('2099-01-20'), shortfallOn('2099-01-25')]; // Bea isn't short
  value(reassign(db, { ...nightShift, to: contractor('Dana') }));
  assert.deepStrictEqual(notesFor(db, 'bea').map((n) => n.message),
    [settlementNote('no longer charged on 2099-01-20 and 2099-01-25')]);
  assert.deepStrictEqual(notesFor(db, 'cy').map((n) => n.message), [settlementNote('vacation charged on 2099-01-14')]);
  assert.deepStrictEqual(notesFor(db, 'admin'), []);
}

// A trimmed election shows before and after, in words.
{
  const db = reassignDb({ requiredShifts: 0 });
  db.schedules[0].personValues!.bea = { requiredShifts: 0, shiftMaximum: null };
  db.schedules[0].extraElections = { bea: { incentive: 1, vacationByYear: { 2099: 1 } } };
  value(reassign(db, { date: '2099-01-05', from: person('bea'), to: person('cy') }));
  value(reassign(db, { ...{ date: '2099-01-09', shiftTypeId: 'night' }, from: person('bea'), to: OPEN }));
  assert.deepStrictEqual(notesFor(db, 'bea').map((n) => n.message), [
    settlementNote('extra-day election trimmed from 1 day as incentive pay and 1 vacation day in 2099 to 1 vacation day in 2099'),
    settlementNote('extra-day election trimmed from 1 vacation day in 2099 to nothing'),
  ]);
}

// An admin-confirmed overdrawn year: Bea is told her election was trimmed and
// that it overdraws her year.
{
  const db = electedDb(2);
  value(reassign(db, { date: '2099-01-05', from: person('bea'), to: OPEN, confirmedWarnings: [overdrawn('Bea', 2099).message] }));
  assert.deepStrictEqual(notesFor(db, 'bea').map((n) => n.message), [settlementNote(
    'extra-day election trimmed from 2 vacation days in 2099 to 1 vacation day in 2099; this overdraws your 2099 vacation year'
  )]);
}

// An admin who is on the schedule isn't told about their own reassign, even
// when it changes their own settlement.
{
  const db = reassignDb({}, { timeOff: [{ ...vacation('t1', '2099-01-14'), userId: 'admin' }] });
  db.users[0] = { ...admin, requiredShifts: 1 };
  db.schedules[0].personValues!.admin = { requiredShifts: 1, shiftMaximum: null };
  db.schedules[0].assignments.push(A('admin', '2099-01-20', 'day'));
  const schedule = value(reassign(db, { date: '2099-01-20', from: person('admin'), to: OPEN }));
  assert.deepStrictEqual(chargesOf(schedule, 'admin'), [shortfallOn('2099-01-14', 'admin')]);
  assert.deepStrictEqual(db.notifications, []);
}

// ---- reassign: contractor shifts ----
// Every seat is exactly one of: an assignment, a contractor shift, or open.
const seatsOn = (s: Schedule, date: string, shiftTypeId: string) => ({
  people: s.assignments.filter((x) => x.date === date && x.shiftTypeId === shiftTypeId).map((x) => x.userId),
  contractors: (s.contractorShifts ?? []).filter((x) => x.date === date && x.shiftTypeId === shiftTypeId).map((x) => x.label),
  open: s.unfilled.filter((x) => x.date === date && x.shiftTypeId === shiftTypeId).length,
});
const openWarningOn = (s: Schedule, date: string) => s.warnings!.some((w) => w.startsWith('Open shift') && w.includes(date));

// An open seat → a contractor shift, named or not.
{
  const db = reassignDb();
  const named = value(reassign(db, { to: contractor('  Dana ') }));
  assert.deepStrictEqual(seatsOn(named, '2099-01-12', 'day'), { people: [], contractors: ['Dana'], open: 0 });
  assert.ok(!openWarningOn(named, '2099-01-12'), 'no longer reported open');
  assert.strictEqual(named.counts!.bea, 2, 'no one is credited with it');
  const unnamed = value(reassign(db, { ...nightShift, to: { kind: 'contractor' } }));
  assert.deepStrictEqual(seatsOn(unnamed, '2099-01-10', 'night'), { people: [], contractors: [null], open: 0 });
}

// An employee's seat → a contractor shift; the employee is re-settled.
{
  const db = reassignDb({ requiredShifts: 2 });
  assert.ok(!db.schedules[0].warnings!.length);
  const schedule = value(reassign(db, { date: '2099-01-05', from: person('bea'), to: contractor('Dana') }));
  assert.deepStrictEqual(seatsOn(schedule, '2099-01-05', 'day'), { people: [], contractors: ['Dana'], open: 0 });
  assert.strictEqual(schedule.counts!.bea, 1);
  assert.ok(schedule.warnings!.includes('Bea has 1 of 2 required shifts — 1 short.'), schedule.warnings!.join('\n'));
}

// A contractor shift → open; with two on the seat, the named one is released.
{
  const db = reassignDb();
  db.schedules[0].contractorShifts = [
    { date: '2099-01-15', shiftTypeId: 'day', label: 'Dana' },
    { date: '2099-01-15', shiftTypeId: 'day', label: 'Eli' },
  ];
  const schedule = value(reassign(db, { date: '2099-01-15', from: contractor('Eli'), to: OPEN }));
  assert.deepStrictEqual(seatsOn(schedule, '2099-01-15', 'day'), { people: [], contractors: ['Dana'], open: 1 });
  assert.ok(openWarningOn(schedule, '2099-01-15'), 'now reported open');
  assert.strictEqual(
    refusalOf(reassign(db, { date: '2099-01-15', from: contractor('Eli'), to: OPEN })),
    'not_found: Contractor shift not found.'
  );
}

// A contractor shift → an employee, checked with the admin reassign policy.
{
  const unnamed = { date: '2099-01-15', shiftTypeId: 'day', label: null };
  const withContractor = (bea: Record<string, unknown> = {}, extra: Partial<Db> = {}) => {
    const db = reassignDb(bea, extra);
    db.schedules[0].contractorShifts = [{ ...unnamed }];
    return db;
  };
  const toBea = { date: '2099-01-15', from: contractor(), to: person('bea') };

  const db = withContractor();
  const schedule = value(reassign(db, toBea));
  assert.deepStrictEqual(seatsOn(schedule, '2099-01-15', 'day'), { people: ['bea'], contractors: [], open: 0 });
  assert.strictEqual(schedule.counts!.bea, 3);

  const atMaxDb = withContractor({ maxShiftsOverride: 2 });
  assert.strictEqual(refusalOf(reassign(atMaxDb, toBea)), `unconfirmed: ${atMax}`, 'warnings asked for');
  assert.deepStrictEqual(atMaxDb.schedules[0].contractorShifts, [unnamed], 'unchanged until confirmed');
  value(reassign(atMaxDb, { ...toBea, confirmedWarnings: [atMax] }));
  assert.deepStrictEqual(seatsOn(atMaxDb.schedules[0], '2099-01-15', 'day').people, ['bea']);

  const away = withContractor({}, {
    awayTime: [{ id: 'aw1', userId: 'bea', start: '2099-01-15', end: '2099-01-15' }] as Db['awayTime'],
  });
  assert.strictEqual(refusalOf(reassign(away, toBea)), 'invalid: Bea is on away time that day.', 'hard rules block');
}

// No contractor shift moves on a shift type the schedule leaves out.
{
  const db = reassignDb();
  db.schedules[0].shiftTypeIds = ['day'];
  db.schedules[0].contractorShifts = [{ date: '2099-01-10', shiftTypeId: 'night', label: null }];
  const leftOut = "invalid: That shift type isn't included in this schedule.";
  assert.strictEqual(refusalOf(reassign(db, { ...nightShift, to: contractor('Dana') })), leftOut, 'open → contractor');
  assert.strictEqual(refusalOf(reassign(db, { ...nightShift, from: contractor(), to: OPEN })), leftOut, 'contractor → open');
  assert.strictEqual(refusalOf(reassign(db, { ...nightShift, from: contractor(), to: person('cy') })), leftOut, 'contractor → person');
}

// Holders that don't make sense.
{
  const db = reassignDb();
  assert.strictEqual(refusalOf(reassign(db, { from: { kind: 'robot' } as any })), 'invalid: Pick who holds the shift and who takes it.');
  assert.strictEqual(refusalOf(reassign(db, { to: undefined as any })), 'invalid: Pick who holds the shift and who takes it.');
  assert.strictEqual(refusalOf(reassign(db, { to: contractor('x'.repeat(81)) })), "invalid: A contractor's name can be at most 80 characters.");
  assert.strictEqual(refusalOf(reassign(db, { to: { kind: 'contractor', label: 7 } as any })), "invalid: A contractor's name must be text.");
  assert.strictEqual(refusalOf(reassign(db, { from: contractor(), to: OPEN })), 'not_found: Contractor shift not found.');
  assert.deepStrictEqual(db.schedules[0].unfilled, [dayShift, nightShift], 'nothing moved');
}

// Non-admin forbidden.
{
  const db = reassignDb();
  assert.strictEqual(refusalOf(reassign(db, {}, 'cy')), 'forbidden: Admin access required.');
  assert.deepStrictEqual(db.schedules[0].unfilled, [dayShift, nightShift]);
}

// ---- delete ----
{
  const db = reassignDb();
  assert.strictEqual(refusalOf(deleteSchedule(db, as(db, 'cy'), { id: 'sch1' })), 'forbidden: Admin access required.');
  assert.strictEqual(refusalOf(deleteSchedule(db, as(db, 'admin'), { id: 'nope' })), 'not_found: Schedule not found.');
  assert.strictEqual(db.schedules.length, 1);
  value(deleteSchedule(db, as(db, 'admin'), { id: 'sch1' }));
  assert.deepStrictEqual(db.schedules, []);
}

// ---- rebuild ----
// Block 1 (2050-01-15..28) hasn't started as of TODAY; block 0 (2050-01-01..14) has.
type RebuildInput = Parameters<typeof rebuildSchedule>[2];
const fullRebuild = (db: Db, schedule: Schedule, extra: Partial<RebuildInput> = {}): RebuildInput => ({
  id: schedule.id,
  expectedVersion: schedule.version,
  acknowledgedDiscards: false,
  shiftTypeIds: db.shiftTypes.map((s) => s.id),
  people: db.users.map((u) => usual(db, u.id)),
  ...extra,
});
const built = (db: Db, blockIndex = 1) => value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { blockIndex })));

// Refused: not an admin, no such schedule, a block that has started.
{
  const db = mkDb();
  const upcoming = built(db);
  const started = built(db, 0);
  const before = structuredClone(db);
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'a'), fullRebuild(db, upcoming))), 'forbidden: Admin access required.');
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming, { id: 'nope' }))),
    'not_found: Schedule not found.');
  const startedMsg = "invalid: This schedule's block has started — it can't be rebuilt.";
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, started))), startedMsg);
  // A block starting today has started; one starting tomorrow hasn't.
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin', '2050-01-15'), fullRebuild(db, upcoming))), startedMsg);
  assert.strictEqual(refusalOf(rebuildSchedule(structuredClone(db), as(db, 'admin', '2050-01-14'), fullRebuild(db, upcoming))), 'ok');
  assert.deepStrictEqual(db, before, 'nothing changed');
}

// Refused, as Build is: no cadence, no shift types, and a block that isn't in
// the selectable window (beyond it, or no longer a block since the cadence
// changed).
{
  const db = mkDb();
  const upcoming = built(db);
  const rebuild = (d: Db, schedule = upcoming) =>
    refusalOf(rebuildSchedule(d, as(d, 'admin'), fullRebuild(d, schedule)));
  assert.strictEqual(rebuild(mkDb({ settings: { maxVacationPerDay: 2, cadence: null }, schedules: [upcoming] })),
    'invalid: Configure a schedule cadence in Settings first.');
  assert.strictEqual(rebuild(mkDb({ shiftTypes: [], schedules: [upcoming] })), 'invalid: Configure at least one shift type first.');
  const outside = 'invalid: That block is outside the selectable window.';
  // Block 5 (2050-03-12..25) is one past the window of blocks 0-4.
  const beyond = { ...upcoming, id: 'beyond', startDate: '2050-03-12', endDate: '2050-03-25' };
  assert.strictEqual(rebuild(mkDb({ schedules: [beyond] }), beyond), outside);
  const shifted = mkDb({ settings: { maxVacationPerDay: 2, cadence: { ...cadence, anchorDate: '2050-01-02' } }, schedules: [upcoming] });
  assert.strictEqual(rebuild(shifted), outside);
  // Block 4 (2050-02-26..03-11) is the window's last.
  const last = { ...upcoming, id: 'last', startDate: '2050-02-26', endDate: '2050-03-11' };
  assert.strictEqual(rebuild(mkDb({ schedules: [last] }), last), 'ok');
}

// Refused: a version other than the schedule's (it changed since the modal
// pre-filled), and anything Build refuses.
{
  const db = mkDb();
  const upcoming = built(db);
  assert.strictEqual(upcoming.version, 1, 'a new build starts at version 1');
  const before = structuredClone(db);
  const rebuild = (extra: Partial<RebuildInput>) => refusalOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming, extra)));
  assert.strictEqual(rebuild({ expectedVersion: 2 }), 'stale: This schedule changed since you started rebuilding — review and run again');
  assert.strictEqual(rebuild({ expectedVersion: '2' }), 'stale: This schedule changed since you started rebuilding — review and run again');
  // As for every versioned command (staleness.ts), no expectedVersion skips the check.
  assert.strictEqual(refusalOf(rebuildSchedule(structuredClone(db), as(db, 'admin'), fullRebuild(db, upcoming, { expectedVersion: undefined }))), 'ok');
  assert.strictEqual(rebuild({ shiftTypeIds: [] }), 'invalid: Include at least one shift type.');
  assert.strictEqual(rebuild({ shiftTypeIds: ['gone'] }), 'invalid: A shift type in this schedule no longer exists.');
  assert.strictEqual(rebuild({ people: [] }), 'invalid: Include at least one person in the block.');
  assert.strictEqual(rebuild({ people: [{ userId: 'ghost', requiredShifts: null, shiftMaximum: null }] }), 'invalid: A person in this schedule no longer exists.');
  assert.strictEqual(rebuild({ people: [{ userId: 'a', requiredShifts: -1, shiftMaximum: null }] }),
    'invalid: Required shifts and shift maximum must be whole numbers of 0 or more, or blank.');
  assert.strictEqual(rebuild({ contractorShifts: [{ date: '2050-01-02', shiftTypeId: 'day' }] }),
    'invalid: A contractor shift on 2050-01-02 is outside the block.', "the schedule's own block");
  assert.strictEqual(rebuild({ contractorShifts: [{ date: '2050-01-16', shiftTypeId: 'day' }, { date: '2050-01-16', shiftTypeId: 'day' }] }),
    'invalid: Day on 2050-01-16 has more contractor shifts than seats (1).');
  assert.deepStrictEqual(db, before, 'nothing changed');
}

// A schedule with trades, an extra-day election and a giveaway charge: a
// rebuild discards them, so it needs the admin's acknowledgement.
function withHistory(db: Db, schedule: Schedule) {
  const trade = (id: string, scheduleId: string) => ({
    id, scheduleId, type: 'open' as const, status: 'open' as const, fromUserId: 'a', offered: { date: '2050-01-20', shiftTypeId: 'day' },
    toUserId: null, requested: null, responses: [], claimedBy: null, createdAt: '2050-01-02T00:00:00Z', resolvedAt: null,
  });
  db.trades.push(trade('t1', schedule.id), trade('t2', schedule.id), trade('t-other', 'elsewhere'));
  schedule.extraElections = { a: { vacationByYear: { 2050: 1 }, incentive: 0 }, b: { vacationByYear: {}, incentive: 0 } };
  schedule.vacationCharges = [
    { userId: 'b', date: '2050-01-21', cause: 'giveaway' },
    { userId: 'b', date: '2050-01-22', cause: 'shortfall' },
  ];
}

// Refused without the acknowledgement when anything would be discarded.
{
  const db = mkDb();
  const upcoming = built(db);
  withHistory(db, upcoming);
  const before = structuredClone(db);
  // Refused as invalid (not `unconfirmed`, which carries eligibility
  // warnings and their wire code): the modal shows the message.
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming))),
    'invalid: This rebuild discards trades, extra-day elections or giveaway charges — tick "I understand" to run it.');
  assert.deepStrictEqual(db, before, 'nothing changed');
  // With nothing to discard, no acknowledgement is needed.
  const clean = mkDb();
  const plain = built(clean);
  value(rebuildSchedule(clean, as(clean, 'admin'), fullRebuild(clean, plain)));
}

// Success: the block's schedule is replaced, its trades, elections and
// charges are gone, and the new schedule reflects the new inputs.
{
  const nightOnly: ShiftType = { ...day, id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00' };
  const db = mkDb({ shiftTypes: [day, nightOnly] });
  const other = built(db, 2);
  const upcoming = built(db);
  withHistory(db, upcoming);
  const schedule = value(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming, {
    acknowledgedDiscards: true,
    shiftTypeIds: ['night'],
    people: [{ userId: 'b', requiredShifts: 3, shiftMaximum: 5 }],
    contractorShifts: [{ date: '2050-01-16', shiftTypeId: 'night', label: 'Dana' }],
  })));
  assert.strictEqual(db.schedules.length, 2, 'replaced, not added');
  assert.strictEqual(db.schedules.find((s) => s.startDate === '2050-01-15'), schedule, "the block's schedule is the new one");
  assert.strictEqual(schedule.id, upcoming.id, 'it keeps the id');
  assert.strictEqual(schedule.endDate, '2050-01-28', 'the same block');
  assert.strictEqual(schedule.version, 2, 'one version on, so a modal opened before it is stale');
  assert.deepStrictEqual(db.trades.map((t) => t.id), ['t-other'], "its trades are gone; others' stay");
  assert.deepStrictEqual(schedule.extraElections, {}, 'elections gone');
  assert.ok(!schedule.vacationCharges!.some((c) => c.cause === 'giveaway'), 'giveaway charge gone');
  assert.deepStrictEqual(schedule.shiftTypeIds, ['night']);
  assert.deepStrictEqual(schedule.userIds, ['b']);
  assert.deepStrictEqual(schedule.personValues, { b: { requiredShifts: 3, shiftMaximum: 5 } });
  assert.deepStrictEqual(schedule.contractorShifts, [{ date: '2050-01-16', shiftTypeId: 'night', label: 'Dana' }]);
  assert.ok(schedule.assignments.every((x) => x.userId === 'b' && x.shiftTypeId === 'night'));
  assert.strictEqual(schedule.assignments.filter((x) => x.userId === 'b').length, 3, "Ben stops at the new requirement, whatever the maximum");
  assert.strictEqual(schedule.assignments.length + schedule.unfilled.length, 13, 'every Night but the contracted one');
  assert.deepStrictEqual(db.schedules.find((s) => s.id === other.id), other, 'other schedules untouched');
  // A second rebuild from the old version is stale.
  assert.strictEqual(reasonOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming))), 'stale');
}

// The old schedule doesn't shape the new one: its extra-day election (a
// vacation day elected into 2050) is gone before the generator works out
// what Ann can afford, so the rebuild matches building the block afresh.
{
  const db = mkDb({
    users: [admin, mkUser('a', 'Ann', { requiredShifts: 14, vacationDays: 0 }), mkUser('b', 'Ben')],
    timeOff: [{ id: 't1', userId: 'a', date: '2050-01-20', type: 'vacation' }],
  });
  const upcoming = built(db);
  upcoming.extraElections = { a: { vacationByYear: { 2050: 1 }, incentive: 0 } };
  const fresh = mkDb({ users: db.users, timeOff: db.timeOff });
  const freshBuild = built(fresh);
  db.meta.rotationCursor = 0;
  const rebuilt = value(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming, { acknowledgedDiscards: true })));
  const annOn = (s: Schedule) => s.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
  assert.deepStrictEqual(annOn(rebuilt), annOn(freshBuild));
  // Had the old election still counted, her balance of 1 would keep her off the 20th.
  assert.ok(annOn(rebuilt).includes('2050-01-20'), 'with no balance, her must-off day gives way');
}

// ---- through the route adapter: the confirmation contract's wire body, and a
// refusal leaves the data unchanged ----
{
  const store = (db: Db) => {
    const s = { db };
    const mutate: Mutate = async (fn) => {
      const draft = structuredClone(s.db);
      const result = await fn(draft);
      s.db = draft;
      return result;
    };
    return { s, mutate };
  };
  const db = reassignDb({ maxShiftsOverride: 2 });
  const before = structuredClone(db);
  const { s, mutate } = store(db);
  const input = { id: 'sch1', from: OPEN, to: person('bea'), ...dayShift };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) => reassignShift(d, ctx, input));
  assert.deepStrictEqual(res, {
    status: 409,
    body: { error: atMax, code: 'eligibility_warnings', warnings: [{ kind: 'shift maximum', message: atMax }] },
  });
  assert.deepStrictEqual(s.db, before, 'unchanged');

  // A stale Rebuild comes back with the wire code the modal reads to keep
  // its entries; nothing is saved.
  const fresh = mkDb();
  const upcoming = built(fresh);
  const { s: s2, mutate: mutate2 } = store(fresh);
  const kept = structuredClone(fresh);
  const stale = await runCommand(mutate2, 'admin', TODAY, (d, ctx) =>
    rebuildSchedule(d, ctx, fullRebuild(d, upcoming, { expectedVersion: 0 })));
  assert.deepStrictEqual(stale, {
    status: 409,
    body: { error: 'This schedule changed since you started rebuilding — review and run again', code: 'version_conflict' },
  });
  assert.deepStrictEqual(s2.db, kept, 'unchanged');
}

// ---- overnight targets: a change to someone's overnight preference only affects schedules built afterwards (#110)
{
  // Ann asks for 90% overnight, Ben has No preference; a Day and a Night
  // every day (a 50% roster overnight share).
  const db = mkDb({ users: [admin, mkUser('a', 'Ann', { overnightPreference: 90, requiredShifts: 14 }), mkUser('b', 'Ben', { requiredShifts: 14 })], shiftTypes: [day, night] });
  const people = [usual(db, 'a'), usual(db, 'b')];
  const first = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { people })));
  const annTarget = first.overnightShares!.a.target;
  assert.ok(annTarget > first.overnightShares!.b.target, 'the build stores each person\'s overnight target');
  const held = (uid: string) => first.assignments.filter((x) => x.userId === uid);
  assert.deepStrictEqual(first.overnightShares!.a,
    { overnight: held('a').filter((x) => x.shiftTypeId === 'night').length, counting: held('a').length,
      share: held('a').filter((x) => x.shiftTypeId === 'night').length / held('a').length, target: annTarget },
    'and her overnight share of the counting shifts she holds');
  assert.ok(!('admin' in first.overnightShares!), 'only included people');

  // Ann now asks for 10%. Reassigning one of her shifts re-summarizes the
  // schedule, against the target it was built with.
  value(editPerson(db, as(db, 'a'), { id: 'a', overnightPreference: 10 }));
  const mine = held('a')[0];
  value(reassignShift(db, as(db, 'admin'), {
    id: first.id, date: mine.date, shiftTypeId: mine.shiftTypeId, from: { kind: 'person', userId: 'a' }, to: { kind: 'open' },
  }));
  assert.strictEqual(first.overnightShares!.a.target, annTarget, 'the built schedule keeps its target');
  assert.strictEqual(first.overnightShares!.a.counting, held('a').length, 'its share follows the reassign');

  // The next schedule built uses her new preference.
  const second = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { blockIndex: 1, people })));
  assert.ok(second.overnightShares!.a.target < second.overnightShares!.b.target, 'a later build uses the new preference');
}

// ---- retired shift types (ADR 0009) ----
// A Build or Rebuild naming a retired type is refused; with only retired
// types left there's nothing to build.
{
  const retiredNight: ShiftType = { ...night, retired: true };
  const db = mkDb({ shiftTypes: [day, retiredNight] });
  const upcoming = value(buildSchedule(db, as(db, 'admin'), fullBuild(db, { blockIndex: 1, shiftTypeIds: ['day'] })));
  const before = structuredClone(db);
  const refused = "invalid: Night is retired, so it can't be in a new schedule.";
  assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'admin'), fullBuild(db, { shiftTypeIds: ['day', 'night'] }))), refused);
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), fullRebuild(db, upcoming, { shiftTypeIds: ['day', 'night'] }))), refused);
  assert.deepStrictEqual(db, before, 'nothing changed');

  const onlyRetired = mkDb({ shiftTypes: [retiredNight] });
  assert.strictEqual(refusalOf(buildSchedule(onlyRetired, as(onlyRetired, 'admin'), fullBuild(onlyRetired, { shiftTypeIds: ['night'] }))),
    'invalid: Configure at least one shift type first.');
}

// A saved schedule holding a retired type keeps working: its shifts can
// still be filled, reassigned and opened, and they still count.
{
  const db = reassignDb({}, { shiftTypes: [day, { ...night, retired: true }] });
  const filled = value(reassign(db, { ...nightShift, to: person('cy') }));
  assert.ok(filled.assignments.some((x) => x.userId === 'cy' && x.date === '2099-01-10' && x.shiftTypeId === 'night'));
  assert.strictEqual(filled.counts!.cy, 1, 'a retired type still counts');
  value(reassign(db, { date: '2099-01-09', shiftTypeId: 'night', from: person('bea'), to: person('cy') }));
  assert.strictEqual(db.schedules[0].counts!.cy, 2);
  value(reassign(db, { date: '2099-01-09', shiftTypeId: 'night', from: person('cy'), to: contractor('Dana') }));
  assert.strictEqual(db.schedules[0].counts!.cy, 1);
}

console.log('All schedule tests passed.');
