// Smoke test: tsx server/scheduler.test.ts
import assert from 'assert';
import { addDaysLocal } from '../shared/blocks.js';
import { buildSlots } from '../shared/slots.js';
import {
  generateSchedule, chargeModel,
  computeCaps, preferenceStandings, DEMOTED_CLAIM,
  isGrouped, runBounds,
  recoveryNeed,
  heavyAskers, HEAVY_ASKER_STDDEV, summarizeSchedule,
  rosterFigures,
} from './scheduler.js';
import { isOvernight, restOk, withinConsecutiveNightLimit } from './eligibility.js';
import { hasRequiredRole } from '../shared/roles.js';
import { isAway, isBeforeStart } from '../shared/dayFacts.js';
import { settleSchedule, yearBalance } from '../shared/settlement.js';
import { scheduleCapacity, seatsLeftOpen } from '../shared/capacity.js';
import type { Assignment, Db, ScheduleDraft, ShiftType, TimeOff, User, VacationCharge } from '../shared/types.js';

// Vacation days charged per person, from a schedule's dated charges.
const chargedBy = (s: { vacationCharges?: VacationCharge[] }) => {
  const out: Record<string, number> = {};
  for (const c of s.vacationCharges || []) out[c.userId] = (out[c.userId] || 0) + 1;
  return out;
};
const chargesOf = (userId: string, n: number, date: string): VacationCharge[] =>
  Array.from({ length: n }, () => ({ userId, date, cause: 'shortfall' as const }));

const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', ...extra,
});
const mkDb = (users: User[], shiftTypes: ShiftType[], timeOff: TimeOff[] = []): Db => ({
  users, roles: [], shiftTypes, timeOff,
  settings: { maxVacationPerDay: 2 },
  schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
  meta: { rotationCursor: 0 },
});

// Migration helper: the old global `minShifts: N` meant "every included user
// has floor N". Per-user `requiredShifts` is now the floor (and the target),
// so applying N to every user without an explicit requiredShifts reproduces
// the old global behavior. Users that already set requiredShifts keep theirs.
const allMin = (db: Db, n: number): Db => {
  db.users.forEach((u) => { if (u.requiredShifts === undefined) u.requiredShifts = n; });
  return db;
};

const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const eve: ShiftType = { id: 'eve', name: 'Evening', startTime: '16:00', endTime: '00:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const night: ShiftType = { id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const inv: ShiftType = { id: 'inv', name: 'Inventory', startTime: '18:00', endTime: '22:00', frequency: 'weekly', dayOfWeek: 1, staffRequired: 2, standby: false, color: '#888888' };

// ---- slot expansion: 2026-06-01 is a Monday -> 7 daily + 2 weekly = 9
assert.strictEqual(buildSlots([day, inv], '2026-06-01', '2026-06-07').length, 9);

// ---- overnight detection
assert.ok(isOvernight(night), 'night 22-06 is overnight');
assert.ok(!isOvernight(eve), 'evening ending exactly at midnight is not overnight');
assert.ok(!isOvernight(day), 'day shift is not overnight');

// ---- rest rule primitives
const shiftById = { day, eve, night };
assert.ok(
  !restOk([{ date: '2026-06-01', shiftTypeId: 'night' }] as Assignment[], shiftById, '2026-06-02', day),
  'day shift 2h after a night shift ends must be blocked'
);
assert.ok(
  restOk([{ date: '2026-06-01', shiftTypeId: 'eve' }] as Assignment[], shiftById, '2026-06-02', day),
  'evening ends midnight; 8am start is exactly 8h rest — allowed'
);

// ---- hard constraints + basic fairness
{
  const db = mkDb(
    [mkUser('a', 'Alice'), mkUser('b', 'Bob'), mkUser('c', 'Cara')],
    [day, inv],
    [
      { id: 't1', userId: 'a', date: '2026-06-01', type: 'vacation' },
      { id: 't2', userId: 'b', date: '2026-06-03', type: 'preferred' },
    ]
  );
  allMin(db, 2); // every user has a floor of 2 (old global minShifts: 2)
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.ok(!r.assignments.some((x) => x.userId === 'a' && x.date === '2026-06-01'), 'vacation scheduled over');
  const seen = new Set();
  for (const x of r.assignments) {
    const k = `${x.userId}|${x.date}`;
    assert.ok(!seen.has(k), `double-booked: ${k}`);
    seen.add(k);
  }
  assert.ok(!r.assignments.some((x) => x.userId === 'b' && x.date === '2026-06-03'), 'preferred-off used despite coverage');
  // Alice's vacation day reduces her minimum from 2 to 1.
  assert.ok(r.counts['a'] >= 1 && r.counts['b'] >= 2 && r.counts['c'] >= 2, `minimums: ${JSON.stringify(r.counts)}`);
}

// ---- rest rule end-to-end: night worker can't take next morning's day shift
{
  const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [night, day]), 2);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-02' });
  for (const a of r.assignments.filter((x) => x.shiftTypeId === 'day')) {
    const prevNight = r.assignments.find(
      (x) => x.shiftTypeId === 'night' && x.userId === a.userId &&
        new Date(x.date + 'T00:00:00').getTime() === new Date(a.date + 'T00:00:00').getTime() - 86400000
    );
    assert.ok(!prevNight, `${a.userId} works day shift on ${a.date} right after a night shift`);
  }
  // With per-day slot ordering the scheduler finds the fully-covered split
  // (one person keeps nights, the other keeps days) — nothing goes open and
  // the rest rule still holds (asserted above).
  assert.strictEqual(r.unfilled.length, 0, `expected full coverage, got ${r.unfilled.length} open`);
}

// ---- vacation reduces personal minimum (explicit warning check)
{
  const db = mkDb(
    [mkUser('a', 'A'), mkUser('b', 'B')],
    [day],
    [{ id: 't1', userId: 'a', date: '2026-06-01', type: 'vacation' }]
  );
  allMin(db, 3); // both A and B have a floor of 3 (old global minShifts: 3)
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  // A's min is 2 (3 - 1 vacation day) and only 3 slots exist; A working 2 of 3 is satisfiable.
  assert.ok(!r.warnings.some((w) => w.startsWith('A has')), `A should meet reduced min: ${JSON.stringify(r.warnings)}`);
  assert.ok(r.warnings.some((w) => w.startsWith('B has')), 'B cannot reach 3 with only 1 slot left — expect warning');
}

// ---- a higher required floor draws the extras (merged: required is the target)
{
  // Old "desired shifts get priority" test. desiredShifts was merged into
  // requiredShifts, so A is now REQUIRED 4 — still reaches 4, just because it
  // is now A's floor/target rather than a soft want. B and C have floor 1.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 4 }), mkUser('b', 'B'), mkUser('c', 'C')],
    [day]
  );
  allMin(db, 1); // B and C floor 1 (old global minShifts: 1); A keeps its 4
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-06' });
  assert.strictEqual(r.counts['a'], 4, `A required 4, got ${r.counts['a']}`);
  assert.strictEqual(r.counts['b'] + r.counts['c'], 2);
}

// ---- overnight shifts distributed evenly
{
  const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [night]), 4);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
  assert.strictEqual(r.counts['a'], 2, 'overnights uneven');
  assert.strictEqual(r.counts['b'], 2, 'overnights uneven');
}

// ---- rotation cursor advances and is returned
{
  const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]), 2);
  db.meta.rotationCursor = 1;
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  assert.strictEqual(typeof r.nextRotationCursor, 'number');
  assert.strictEqual(r.nextRotationCursor, (1 + 3) % 2);
}

// ---- forced preference override still covered + warned
{
  const db = mkDb(
    [mkUser('a', 'A'), mkUser('b', 'B')],
    [day],
    [
      { id: 't1', userId: 'a', date: '2026-06-01', type: 'vacation' },
      { id: 't2', userId: 'b', date: '2026-06-01', type: 'preferred' },
    ]
  );
  allMin(db, 1);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-02' });
  assert.ok(r.assignments.some((x) => x.userId === 'b' && x.date === '2026-06-01'), 'preferred-off worker should cover when alone');
  assert.ok(r.warnings.some((w) => w.includes('despite preferring')), 'missing override warning');
}

// ---- per-block roster: excluded people get no shifts and no warnings
{
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')], [day]);
  allMin(db, 2); // a, b (and the excluded c) all have a floor of 2
  const r = generateSchedule(db, {
    startDate: '2026-06-01', endDate: '2026-06-04', userIds: ['a', 'b'],
  });
  assert.strictEqual(r.counts['c'] || 0, 0, 'excluded user was scheduled');
  assert.ok(!r.warnings.some((w) => w.startsWith('C ')), 'excluded user should not trigger minimum warnings');
  assert.strictEqual(r.counts['a'] + r.counts['b'], 4, 'included users cover all slots');
}

// ===== preference anti-gaming =====

const D = (n: number) => `2026-07-${String(n).padStart(2, '0')}`; // July 2026 dates
const pref = (uid: string, n: number): TimeOff => ({ id: `p-${uid}-${n}`, userId: uid, date: D(n), type: 'preferred' });
const JULY = { startDate: '2026-07-01', endDate: '2026-07-14', userIds: null };

// ---- roster figures: each person's asks against everyone else's mean and SD
{
  // a asks 5, b asks 1, c asks 3; d is left out of the block. For a the others
  // are [1, 3]: mean 2, SD 1. For b, [5, 3]: mean 4, SD 1. For c, [5, 1]:
  // mean 3, SD 2. d's asks count for nobody.
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 5; n++) timeOff.push(pref('a', n));
  timeOff.push(pref('b', 1));
  for (let n = 1; n <= 3; n++) timeOff.push(pref('c', n));
  for (let n = 1; n <= 9; n++) timeOff.push(pref('d', n));
  const db = mkDb(users, [day], timeOff);
  const figures = rosterFigures(db, { ...JULY, userIds: ['a', 'b', 'c'] });
  assert.deepStrictEqual(figures, [
    { user: users[0], asks: 5, mean: 2, sd: 1 },
    { user: users[1], asks: 1, mean: 4, sd: 1 },
    { user: users[2], asks: 3, mean: 3, sd: 2 },
  ]);
}

// ---- roster figures: the SD is floored at 1 day, and one person has no roster
{
  // Everyone asks 2, so the others' SD is 0; it reads as 1 so a quiet roster
  // doesn't make a 1-day difference look huge. Alone, a has no one to compare
  // against, so there are no figures.
  const users = [...'abc'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users) for (let n = 1; n <= 2; n++) timeOff.push(pref(u.id, n));
  const db = mkDb(users, [day], timeOff);
  assert.deepStrictEqual(
    rosterFigures(db, JULY).map((f) => [f.user.id, f.asks, f.mean, f.sd]),
    [['a', 2, 2, 1], ['b', 2, 2, 1], ['c', 2, 2, 1]]
  );
  assert.deepStrictEqual(rosterFigures(db, { ...JULY, userIds: ['a'] }), []);
}

// ---- cap threshold: everyone asks 2, one asks 3 -> untouched (SD floor of 1 day)
{
  const users = [...'abcdefgh'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users) for (let n = 1; n <= 2; n++) timeOff.push(pref(u.id, n));
  timeOff.push(pref('h', 3)); // H asks one more than everyone
  const db = mkDb(users, [day], timeOff);
  const { caps } = computeCaps(db, JULY);
  assert.deepStrictEqual(caps, {}, 'one extra day must not trigger the cap');
}

// ---- cap threshold: 9 asks vs roster norm ~2 -> capped, requested-order kept
{
  const users = [...'abcdefgh'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users.slice(0, 7)) for (let n = 1; n <= 2; n++) timeOff.push(pref(u.id, n));
  for (let n = 1; n <= 9; n++) timeOff.push(pref('h', n)); // requested in order: days 1..9
  const db = mkDb(users, [day], timeOff);
  const { caps, warnings } = computeCaps(db, JULY);
  assert.ok(caps.h !== undefined, '9 asks against norm 2 must be capped');
  assert.ok(caps.h >= 5 && caps.h <= 6, `cap ≈ floor(1.71 + 4) — got ${caps.h}`);
  assert.ok(warnings.some((w) => w.includes('H asked for 9 preferred days')), 'missing cap warning');
}

// ---- demoted days: still avoided when coverage is free, but lose to any normal preference
{
  // A asks 8 of 10 days (cap 6 -> days 7,8 demoted); B asks days 7,8 normally.
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 8; n++) timeOff.push(pref('a', n));
  timeOff.push(pref('b', 7), pref('b', 8));
  const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day], timeOff), 10);
  const r = generateSchedule(db, { startDate: '2026-07-01', endDate: '2026-07-10' });
  for (const d of [D(7), D(8)]) {
    const a = r.assignments.find((x) => x.date === d);
    assert.strictEqual(a!.userId, 'a', `demoted claim (A) must lose to normal preference (B) on ${d}`);
  }
  // Days 9-10: neither prefers; both available; loads decide — no assertion needed.
  // Days 1-6: A's full-strength preference vs B free -> B works all of them.
  for (let n = 1; n <= 6; n++) {
    const a = r.assignments.find((x) => x.date === D(n));
    assert.strictEqual(a!.userId, 'b', `A's protected preferred day ${D(n)} should go to B`);
  }
}

// ---- standing trajectories
{
  const mkBlock = (i: number, asks: Record<string, number>, med: number) => ({
    id: `s${i}`, createdAt: `2026-0${i}-01T00:00:00Z`,
    startDate: `2026-0${i}-01`, endDate: `2026-0${i}-14`,
    preferenceStats: { asks, median: med },
  });
  const users = [mkUser('a', 'A')];
  // chronic doubler: ratio 2 (signal 0.5) for 3 blocks -> 1.0 -> .85 -> .745 -> .6715
  let db = { users, schedules: [1, 2, 3].map((i) => mkBlock(i, { a: 4 }, 2)) };
  assert.ok(Math.abs(preferenceStandings(db).a - 0.6715) < 1e-9, `chronic: ${preferenceStandings(db).a}`);
  // one spike then two normal blocks -> .85 -> .895 -> .9265
  db = { users, schedules: [mkBlock(1, { a: 4 }, 2), mkBlock(2, { a: 2 }, 2), mkBlock(3, { a: 2 }, 2)] };
  assert.ok(Math.abs(preferenceStandings(db).a - 0.9265) < 1e-9, `spike: ${preferenceStandings(db).a}`);
  // never asks -> climbs to the 1.25 ceiling
  db = { users, schedules: [1, 2, 3].map((i) => mkBlock(i, { a: 0 }, 2)) };
  assert.strictEqual(preferenceStandings(db).a, 1.25, 'saint should hit the ceiling');
  // median floor: roster median 0, asking 2 is neutral
  db = { users, schedules: [mkBlock(1, { a: 2 }, 0)] };
  assert.strictEqual(preferenceStandings(db).a, 1.0, 'asking 2 on a quiet roster must be neutral');
  // self-healing: deleting history restores neutrality
  db = { users, schedules: [] };
  assert.strictEqual(preferenceStandings(db).a, 1.0);
}

// ---- standing changes who wins a contested day
{
  // Both A and B prefer day 1 off; A has low standing from history, B neutral.
  const history = [1, 2, 3].map((i) => ({
    id: `s${i}`, createdAt: `2026-0${i}-01T00:00:00Z`,
    startDate: `2026-0${i}-01`, endDate: `2026-0${i}-14`,
    preferenceStats: { asks: { a: 6, b: 2 }, median: 2 },
  }));
  const db = mkDb(
    [mkUser('a', 'A'), mkUser('b', 'B')],
    [day],
    [pref('a', 1), pref('b', 1)]
  );
  db.schedules = history as unknown as typeof db.schedules;
  allMin(db, 1); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-07-01', endDate: '2026-07-01' });
  assert.strictEqual(r.assignments[0].userId, 'a', 'lower standing must be overridden first');
}

// ---- only earlier blocks shape standing
{
  // Both prefer 1 July off. In an earlier block (June) B asked twice the norm;
  // in later blocks (Aug-Oct, built first) A asked three times it. Only June
  // counts, so B has the lower standing and works the day. (Counting the later
  // blocks would sink A to the floor instead.)
  const stats = (id: string, startDate: string, endDate: string, asks: Record<string, number>) => ({
    id, createdAt: '2026-05-01T00:00:00Z', startDate, endDate, preferenceStats: { asks, median: 2 },
  });
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day], [pref('a', 1), pref('b', 1)]);
  db.schedules = [
    stats('s-aug', '2026-08-01', '2026-08-14', { a: 6, b: 2 }),
    stats('s-sep', '2026-09-01', '2026-09-14', { a: 6, b: 2 }),
    stats('s-oct', '2026-10-01', '2026-10-14', { a: 6, b: 2 }),
    stats('s-jun', '2026-06-01', '2026-06-14', { a: 2, b: 4 }),
  ] as unknown as typeof db.schedules;
  allMin(db, 1); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-07-01', endDate: '2026-07-01' });
  assert.strictEqual(r.assignments[0].userId, 'b', "later blocks' asks must not count toward this block's standing");
}

// ---- a later block's vacation charges still reduce the balance an earlier block sees
{
  // A balance belongs to the vacation year, not to earlier blocks. A has 1 day
  // for 2026, already charged by February (built first), so January's
  // must-off day is unaffordable: A, alone, is scheduled over it.
  const mkRun = (februaryCharged: boolean) => {
    const db = mkDb([mkUser('a', 'A', { vacationDays: 1, requiredShifts: 7 })], [day], [
      { id: 'm1', userId: 'a', date: '2026-01-07', type: 'vacation' },
    ]);
    if (februaryCharged) db.schedules.push({
      id: 's-feb', startDate: '2026-02-01', endDate: '2026-02-14', createdAt: '', userIds: ['a'],
      assignments: [], unfilled: [], counts: {}, warnings: [],
      vacationCharges: [{ userId: 'a', date: '2026-02-03', cause: 'shortfall' }],
    } as any);
    return generateSchedule(db, { startDate: '2026-01-05', endDate: '2026-01-11' });
  };
  const worksThe7th = (r: ReturnType<typeof generateSchedule>) => r.assignments.some((x) => x.date === '2026-01-07');
  assert.ok(!worksThe7th(mkRun(false)), 'with balance left, the must-off day holds');
  assert.ok(worksThe7th(mkRun(true)), "February's charge leaves January's must-off day unaffordable");
}

// ---- standing is ordered by block date, so a Rebuild isn't the newest block
{
  // January was rebuilt last (newest createdAt), but it is still the oldest
  // block: spike first, then two normal blocks -> .85 -> .895 -> .9265.
  // (Ordered by createdAt it would be normal, normal, spike -> .85.)
  const block = (id: string, startDate: string, createdAt: string, a: number) => ({
    id, createdAt, startDate, endDate: startDate.replace(/-01$/, '-14'), preferenceStats: { asks: { a }, median: 2 },
  });
  const db = {
    users: [mkUser('a', 'A')],
    schedules: [
      block('s-feb', '2026-02-01', '2026-01-20T00:00:00Z', 2),
      block('s-mar', '2026-03-01', '2026-02-20T00:00:00Z', 2),
      block('s-jan', '2026-01-01', '2026-03-20T00:00:00Z', 4), // rebuilt last
    ],
  };
  const a = preferenceStandings(db).a;
  assert.ok(Math.abs(a - 0.9265) < 1e-9, `standing follows block date, not build time: ${a}`);
}

// ---- generation snapshots raw asks for future standing
{
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day], [pref('a', 1), pref('a', 2)]);
  const r = generateSchedule(db, { startDate: '2026-07-01', endDate: '2026-07-07' });
  assert.deepStrictEqual(r.preferenceStats.asks, { a: 2, b: 0 });
  assert.strictEqual(r.preferenceStats.median, 1);
}

// ===== shift runs =====

// helper: walk a single shift type's assignments in date order, return run lengths
function runLengths(assignments: Assignment[], shiftTypeId: string) {
  const days = assignments
    .filter((a) => a.shiftTypeId === shiftTypeId)
    .sort((a, b) => a.date.localeCompare(b.date));
  const runs: number[] = [];
  let curUser: string | null = null, len = 0, prevDate: string | null = null;
  for (const a of days) {
    const consecutive = prevDate && new Date(a.date).getTime() - new Date(prevDate).getTime() === 86400000;
    if (a.userId === curUser && consecutive) len++;
    else { if (len) runs.push(len); curUser = a.userId; len = 1; }
    prevDate = a.date;
  }
  if (len) runs.push(len);
  return runs;
}

// ---- grouping config detection
assert.ok(!isGrouped({ minRun: 1, maxRun: null }), 'no run config = not grouped');
assert.ok(isGrouped({ minRun: 5, maxRun: 7 }), 'range = grouped');
assert.ok(isGrouped({ minRun: 1, maxRun: 4 }), 'max only = grouped');
assert.deepStrictEqual(runBounds({ minRun: 3, maxRun: 4 }), { min: 3, max: 4 });
assert.deepStrictEqual(runBounds({ minRun: 5, maxRun: null }), { min: 5, max: Infinity });

// ---- runs form and cap at maxRun, then rotate to a fresh person
{
  const chemo: ShiftType = { id: 'chemo', name: 'Chemo', startTime: '09:00', endTime: '17:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 3, maxRun: 4 };
  const users = [mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')];
  const db = mkDb(users, [chemo]);
  allMin(db, 8); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-08' });
  const runs = runLengths(r.assignments, 'chemo');
  assert.ok(Math.max(...runs) <= 4, `no run may exceed maxRun 4; got ${runs}`);
  assert.ok(runs.some((x) => x >= 3), `at least one run should reach minRun 3; got ${runs}`);
  // first four days are one person (run climbs to the cap before switching)
  const first4 = r.assignments.filter((a) => a.date <= '2026-08-04').map((a) => a.userId);
  assert.strictEqual(new Set(first4).size, 1, `first run should be one person; got ${first4}`);
  // 8 days, cap 4 -> at least two people share the type
  assert.ok(new Set(r.assignments.map((a) => a.userId)).size >= 2, 'work must rotate off the first person');
}

// ---- wide rotation: a long block spreads a grouped type across many people
{
  const chemo: ShiftType = { id: 'chemo', name: 'Chemo', startTime: '09:00', endTime: '17:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 5, maxRun: 7 };
  const users = [...'abcdef'].map((c) => mkUser(c, c.toUpperCase()));
  const db = mkDb(users, [chemo]);
  allMin(db, 21); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-21' });
  const distinct = new Set(r.assignments.map((a) => a.userId)).size;
  assert.ok(distinct >= 3, `21 days of runs ≤7 should touch ≥3 people, not monopolize; got ${distinct}`);
  assert.ok(Math.max(...runLengths(r.assignments, 'chemo')) <= 7, 'runs must respect maxRun 7');
}

// ---- personal night cap (cross-type) via the exported helper
{
  const n1 = { id: 'n1', name: 'N1', startTime: '22:00', endTime: '06:00' } as ShiftType;
  const n2 = { id: 'n2', name: 'N2', startTime: '20:00', endTime: '04:00' } as ShiftType;
  const dayShift = { id: 'd', name: 'D', startTime: '08:00', endTime: '16:00' } as ShiftType;
  const shiftById = { n1, n2, d: dayShift };
  const u = mkUser('a', 'A', { maxConsecutiveNights: 2 });
  const heldByDate = new Map(([
    { date: '2026-08-01', shiftTypeId: 'n1' },
    { date: '2026-08-02', shiftTypeId: 'n1' },
  ] as Assignment[]).map((a) => [a.date, a]));
  const held = { on: (d: string) => heldByDate.get(d) };
  assert.ok(!withinConsecutiveNightLimit(u, held, shiftById, '2026-08-03', n2), 'a different overnight type still counts toward the consecutive-night limit');
  assert.ok(!withinConsecutiveNightLimit(u, held, shiftById, '2026-08-03', n1), 'the same overnight type reaches the consecutive-night limit');
  assert.ok(withinConsecutiveNightLimit(u, held, shiftById, '2026-08-03', dayShift), 'a day shift never counts toward the consecutive-night limit');
  assert.ok(withinConsecutiveNightLimit(u, held, shiftById, '2026-08-04', n2), 'a gap day resets the streak');
  assert.ok(withinConsecutiveNightLimit(mkUser('b', 'B'), held, shiftById, '2026-08-03', n1), 'no consecutive-night limit set = always ok');
}

// ---- night cap end to end: one capped worker leaves a slot open rather than over-work
{
  const night: ShiftType = { id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A', { maxConsecutiveNights: 2 })], [night]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-04' });
  // A works nights 1 and 2, must rest night 3 (would be the 3rd in a row), works night 4.
  assert.ok(!r.assignments.some((a) => a.date === '2026-08-03'), 'the 3rd consecutive night must not be assigned');
  assert.strictEqual(r.unfilled.filter((s) => s.date === '2026-08-03').length, 1, 'night 3 should be open');
}

// ===== no one gets more than their required shifts (ADR 0012) =====

// ---- more counting seats than required shifts: everyone ends at exactly
// their required shifts and the rest of the seats are open shifts
{
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 3 }), mkUser('b', 'B', { requiredShifts: 3 })], [day]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-10' });
  assert.deepStrictEqual(r.counts, { a: 3, b: 3 }, 'each at exactly their required shifts');
  assert.strictEqual(r.unfilled.length, 4, 'the other 4 seats are open shifts');
  assert.ok(!r.warnings.some((w) => w.includes('required shifts')), `no one is short: ${JSON.stringify(r.warnings)}`);
}

// ---- the same with nights, runs, must-off days and a late starter: repair
// and the open-shift retry never take anyone past their required shifts
{
  const D: ShiftType = { ...day, minRun: 2, maxRun: 3 };
  const N: ShiftType = { ...night, minRun: 2, maxRun: 3 };
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 6 }), mkUser('b', 'B', { requiredShifts: 5, vacationDays: 1 }),
     mkUser('c', 'C', { requiredShifts: 7, startDate: '2026-08-04' }), mkUser('d', 'D', { requiredShifts: 4 })],
    [D, N],
    [{ id: 'm1', userId: 'b', date: '2026-08-02', type: 'vacation' },
     { id: 'm2', userId: 'b', date: '2026-08-03', type: 'vacation' },
     { id: 'p1', userId: 'a', date: '2026-08-05', type: 'preferred' }]
  );
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-14' });
  const required: Record<string, number> = { a: 6, b: 5, c: 7, d: 4 };
  for (const [id, n] of Object.entries(required))
    assert.ok((r.counts[id] ?? 0) <= n, `${id} holds ${r.counts[id]} of ${n} required: ${JSON.stringify(r.counts)}`);
  const held = Object.values(r.counts).reduce((t, n) => t + n, 0);
  assert.strictEqual(r.unfilled.length, 28 - held, 'every seat no one holds is an open shift');
  assert.ok(r.unfilled.length >= 28 - 22, 'at least the seats beyond everyone\'s required shifts are open');
}

// ---- required shifts are the whole requirement: the generator gives all of
// it and nothing is charged
{
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 5 }), mkUser('b', 'B', { requiredShifts: 5 })],
    [day]
  );
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-10' });
  assert.deepStrictEqual(r.counts, { a: 5, b: 5 }, 'each gets all 5');
  assert.strictEqual(r.unfilled.length, 0);
  assert.deepStrictEqual(chargedBy(r), {});
}

// ---- no required shifts: the generator gives that person no counting shift
{
  const db = mkDb([mkUser('a', 'A', { requiredShifts: null }), mkUser('b', 'B', { requiredShifts: 2 })], [day]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-04' });
  assert.ok(!r.assignments.some((x) => x.userId === 'a'), 'A owes nothing, so gets nothing');
  assert.strictEqual(r.counts['b'], 2);
  assert.strictEqual(r.unfilled.length, 2);
}

// ===== standby shift types =====

// ---- standby shifts don't count toward required shifts (but are still assigned)
{
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [work, standby]);
  allMin(db, 2); // both have 2 required shifts (old global minShifts: 2)
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-04' });
  assert.strictEqual(r.assignments.length, 8, 'standby slots are still filled');
  assert.strictEqual(r.counts['a'], 2, `counts exclude standby: ${JSON.stringify(r.counts)}`);
  assert.strictEqual(r.counts['b'], 2, `counts exclude standby: ${JSON.stringify(r.counts)}`);
  assert.ok(!r.warnings.some((w) => w.includes('required shifts')), 'required shifts met by counting shifts only');
}

// ---- standby shifts don't count toward required shifts: someone at their
// required shifts still takes standby
{
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 1 }), mkUser('b', 'B', { requiredShifts: 1 })], [work, standby]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-04' });
  const standbyAssigned = r.assignments.filter((a) => a.shiftTypeId === 'sb').length;
  assert.strictEqual(standbyAssigned, 4, 'all standby slots fill though each person owes 1 shift');
  const workAssigned = r.assignments.filter((a) => a.shiftTypeId === 'wk').length;
  assert.strictEqual(workAssigned, 2, 'counting shifts stop at 1 required shift each: 2 of 4 work slots fill');
  assert.strictEqual(r.unfilled.length, 2, 'the other 2 work slots go open');
}

// ---- workload balances on counting shifts, across shift types
{
  // A shift of any counting type is one counting shift: holding the weekly
  // shift doesn't earn its holder fewer of the daily ones.
  const weekly: ShiftType = { id: 'wk1', name: 'Weekly', startTime: '08:00', endTime: '16:00', frequency: 'weekly', dayOfWeek: 1, staffRequired: 1, standby: false, color: '#888888' };
  const daily: ShiftType = { id: 'dl', name: 'Daily', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  // 2026-06-01 is a Monday: 1 weekly + 7 daily = 8 counting shifts over a week.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [weekly, daily]);
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.deepStrictEqual(r.counts, { a: 4, b: 4 }, 'counting shifts split evenly');
}

// ---- standby duty rotates by who has held it least
{
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const ids = ['a', 'b', 'c', 'd'];
  const db = mkDb(ids.map((id) => mkUser(id, id.toUpperCase())), [work, standby]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-08' });
  const standbyOf = (uid: string) => r.assignments.filter((a) => a.shiftTypeId === 'sb' && a.userId === uid).length;
  assert.deepStrictEqual(ids.map(standbyOf), [2, 2, 2, 2], '8 standby days shared evenly across 4 people');
}

// ---- standby is filled last: one person takes every counting seat
{
  // One counting seat and one standby seat a day, one person. One shift a day
  // means the person can hold only one of the two, so it must always be the
  // counting seat, whichever order the types are listed in.
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  for (const types of [[standby, work], [work, standby]]) {
    const db = mkDb([mkUser('a', 'A', { requiredShifts: 6 })], types);
    const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-06' });
    const mine = r.assignments.filter((a) => a.userId === 'a').map((a) => `${a.date} ${a.shiftTypeId}`).sort();
    assert.deepStrictEqual(
      mine,
      ['01', '02', '03', '04', '05', '06'].map((d) => `2026-08-${d} wk`),
      `A works every counting seat: ${JSON.stringify(mine)}`
    );
    assert.deepStrictEqual(
      r.unfilled.map((s) => s.shiftTypeId),
      ['sb', 'sb', 'sb', 'sb', 'sb', 'sb'],
      'only the standby seats are left open'
    );
  }
}

// ---- a standby run never takes a person a counting seat needed
{
  // Two people, one counting seat a day plus a second one every Wednesday, and
  // a standby type that runs in blocks of 3. On a Wednesday both people are
  // needed for counting seats, so no standby run may hold either of them.
  // Between them they owe the block's 24 counting seats.
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888', minRun: 3, maxRun: 3 };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const wed: ShiftType = { id: 'wed', name: 'Wednesday', startTime: '17:00', endTime: '21:00', frequency: 'weekly', dayOfWeek: 3, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 12 }), mkUser('b', 'B', { requiredShifts: 12 })], [standby, work, wed]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-21' });
  const openCounting = r.unfilled.filter((s) => s.shiftTypeId !== 'sb');
  assert.deepStrictEqual(openCounting, [], `every counting seat is filled: ${JSON.stringify(openCounting)}`);
  for (const date of ['2026-08-05', '2026-08-12', '2026-08-19']) {
    assert.ok(
      !r.assignments.some((a) => a.date === date && a.shiftTypeId === 'sb'),
      `no one is on standby on Wednesday ${date}`
    );
  }
}

// ---- standby filled last still respects preferred-off days
{
  // Three people, one counting seat and one standby seat a day. C prefers the
  // 2nd off, and A and B can cover both seats that day, so C works neither.
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const work: ShiftType = { id: 'wk', name: 'Work', startTime: '17:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb(
    ['a', 'b', 'c'].map((id) => mkUser(id, id.toUpperCase(), { requiredShifts: 1 })),
    [work, standby],
    [{ id: 'p1', userId: 'c', date: '2026-08-02', type: 'preferred' }]
  );
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-04' });
  const onSecond = r.assignments.filter((a) => a.date === '2026-08-02');
  assert.strictEqual(onSecond.length, 2, `both seats on the 2nd are filled: ${JSON.stringify(onSecond)}`);
  assert.ok(!onSecond.some((a) => a.userId === 'c'), `C gets the 2nd off: ${JSON.stringify(onSecond)}`);
}

// ===== run fairness across shift-type list positions =====

// Two grouped types + one ungrouped filler, 3 people, 18 days. Under static
// list-order processing, the top type poaches the bottom type's run-holder
// whenever it starts a fresh run, fragmenting the bottom type's runs. With
// per-day urgency ordering, runs of BOTH types should only ever end at the
// run cap (or the end of the block), regardless of list position.
{
  const t1: ShiftType = { id: 't1', name: 'Top', startTime: '08:00', endTime: '12:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 3, maxRun: 4 };
  const t2: ShiftType = { id: 't2', name: 'Bottom', startTime: '13:00', endTime: '17:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 3, maxRun: 4 };
  const filler: ShiftType = { id: 'u0', name: 'Filler', startTime: '18:00', endTime: '21:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };

  const runStats = (assignments: Assignment[], typeId: string) => {
    const runs = runLengths(assignments, typeId);
    const mean = runs.reduce((a, b) => a + b, 0) / runs.length;
    return { runs, mean };
  };

  for (const order of [[t1, t2, filler], [t2, t1, filler]]) {
    const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')], order);
    allMin(db, 18); // owes every day: the required-shifts limit doesn't bind
    const r = generateSchedule(db, { startDate: '2026-08-02', endDate: '2026-08-19' });
    for (const typeId of ['t1', 't2']) {
      const { runs } = runStats(r.assignments, typeId);
      // Every run except the final (block-truncated) one must reach minRun —
      // i.e., runs end at the cap, never because another type stole the holder.
      const body = runs.slice(0, -1);
      assert.ok(
        body.every((len) => len >= 3),
        `${typeId} fragmented with order [${order.map((s) => s.id)}]: runs ${runs}`
      );
      assert.ok(runs.every((len) => len <= 4), `${typeId} exceeded maxRun: ${runs}`);
    }
    // Both types should look statistically alike: same total days, and mean
    // run lengths within a day of each other.
    const s1 = runStats(r.assignments, 't1');
    const s2 = runStats(r.assignments, 't2');
    assert.ok(
      Math.abs(s1.mean - s2.mean) <= 1,
      `run quality differs by list position: t1 mean ${s1.mean}, t2 mean ${s2.mean}`
    );
  }
}

// ===== post-run recovery days =====

assert.strictEqual(recoveryNeed(1), 0, 'single day needs no recovery');
assert.strictEqual(recoveryNeed(2), 1);
assert.strictEqual(recoveryNeed(4), 1);
assert.strictEqual(recoveryNeed(5), 2);
assert.strictEqual(recoveryNeed(9), 2);

// ---- returning after 1 day off from a 5-day stretch loses to a rested person
{
  const W: ShiftType = { id: 'w', name: 'W', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  // B is away days 1-5 so A works a 5-day stretch; A is away day 6 so B covers.
  // Day 7: A has the higher load (5 vs 1) AND owes a recovery day, so rested B
  // wins. (Both owe every day, so neither the required-shifts limit nor
  // need separates them: the recovery penalty decides.)
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 5; n++) timeOff.push({ id: `v${n}`, userId: 'b', date: `2026-09-0${n}`, type: 'vacation' });
  timeOff.push({ id: 'va', userId: 'a', date: '2026-09-06', type: 'vacation' });
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 7 }), mkUser('b', 'B', { requiredShifts: 7 })], [W], timeOff);
  const r = generateSchedule(db, { startDate: '2026-09-01', endDate: '2026-09-07' });
  const day7 = r.assignments.find((x) => x.date === '2026-09-07');
  assert.strictEqual(day7!.userId, 'b', 'rested B must beat early-returning A on day 7');
}

// ---- soft: when only the unrested person exists, the slot still fills (+ warning)
{
  const W: ShiftType = { id: 'w', name: 'W', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 7; n++) timeOff.push({ id: `v${n}`, userId: 'b', date: `2026-09-0${n}`, type: 'vacation' });
  timeOff.push({ id: 'va', userId: 'a', date: '2026-09-06', type: 'vacation' });
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [W], timeOff);
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-09-01', endDate: '2026-09-07' });
  const day7 = r.assignments.find((x) => x.date === '2026-09-07');
  assert.strictEqual(day7?.userId, 'a', 'coverage beats recovery when nobody else can work');
  assert.ok(
    r.warnings.some((w) => w.includes('only 1 day off after a 5-day stretch')),
    `missing recovery warning: ${JSON.stringify(r.warnings)}`
  );
}

// ---- outside-shift days are worked days for recovery days: after a 5-day
// stretch of ER shifts, A owes 2 days off, so B (continuing her run) takes
// days 6 and 7 although A has worked nothing here and B has worked 5 ----
{
  const W: ShiftType = { id: 'w', name: 'W', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 8 }), mkUser('b', 'B', { requiredShifts: 8 })], [W]);
  // An early ER shift, 05:00-07:00, leaves rest for the next day's W.
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER', startTime: '05:00', endTime: '07:00', allowedRoles: [] }];
  db.outsideShifts = [1, 2, 3, 4, 5].map((n) => ({ id: `os${n}`, userId: 'a', date: `2026-09-0${n}`, outsideShiftTypeId: 'ost-er' }));
  allMin(db, 8); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-09-01', endDate: '2026-09-08' });
  const who = (date: string) => r.assignments.find((x) => x.date === date)?.userId;
  assert.deepStrictEqual([1, 2, 3, 4, 5].map((n) => who(`2026-09-0${n}`)), ['b', 'b', 'b', 'b', 'b'], 'A is never on an outside-shift day');
  assert.deepStrictEqual([who('2026-09-06'), who('2026-09-07')], ['b', 'b'], 'A rests 2 days after her ER stretch');
}

// ---- chaining a different shift type right after a run is discouraged
{
  const G: ShiftType = { id: 'g', name: 'G', startTime: '09:00', endTime: '17:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 3, maxRun: 3 };
  const X: ShiftType = { id: 'x', name: 'X', startTime: '18:00', endTime: '22:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')], [G, X]);
  allMin(db, 4); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-09-01', endDate: '2026-09-04' });
  // A's G run is days 1-3; A must not be handed the X shift on day 4 with zero
  // days off after a 3-day stretch — a rested teammate takes it instead.
  // (desiredShifts was removed; the recovery penalty alone keeps A off day 4.)
  const aRun = r.assignments.filter((x) => x.userId === 'a' && x.shiftTypeId === 'g').map((x) => x.date);
  assert.deepStrictEqual(aRun, ['2026-09-01', '2026-09-02', '2026-09-03'], `A's run: ${aRun}`);
  assert.ok(
    !r.assignments.some((x) => x.userId === 'a' && x.date === '2026-09-04'),
    'A must rest on day 4, not chain onto another shift type'
  );
}

// ===== vacation settlement =====

// ---- shortfall caused by must-offs is charged as vacation, not warned
{
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5 })], [day], [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-03', type: 'vacation' },
  ]);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.strictEqual(r.counts['a'], 3, 'works the other 3 days');
  assert.deepStrictEqual(chargedBy(r), { a: 2 }, 'the 2 must-off days are charged');
  assert.ok(!r.warnings.some((w) => w.includes('required shifts')), 'covered shortfall does not warn');
}

// ---- uncovered shortfall still warns with charge-aware copy
{
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  allMin(db, 4); // both required 4 (old global minShifts: 4)
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
  assert.deepStrictEqual(chargedBy(r), {}, 'no must-offs -> no charges');
  assert.strictEqual(
    r.warnings.filter((w) => w.includes('2 short')).length, 2,
    `both 2 short of 4: ${JSON.stringify(r.warnings)}`
  );
}

// ---- unaffordable must-offs downgrade to strong-but-soft claims
{
  const timeOff: TimeOff[] = [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-03', type: 'vacation' },
    { id: 'm3', userId: 'a', date: '2026-06-04', type: 'vacation' },
    { id: 'mb', userId: 'b', date: '2026-06-03', type: 'vacation' }, // b is hard-off the 3rd
  ];
  // b owes the four days b can work; a owes the one b can't.
  const db = mkDb([mkUser('a', 'A', { vacationDays: 1, requiredShifts: 1 }), mkUser('b', 'B', { requiredShifts: 4 })], [day], timeOff);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  // a asked for 3 must-offs with only 1 vacation day available -> all soft.
  // b covers the 2nd and 4th, but on the 3rd b is hard-off, so coverage
  // schedules a over their downgraded day.
  assert.ok(
    r.assignments.some((x) => x.userId === 'a' && x.date === '2026-06-03'),
    'coverage overrides a downgraded must-off day'
  );
  assert.ok(
    !r.assignments.some((x) => x.userId === 'a' && x.date === '2026-06-02') &&
    !r.assignments.some((x) => x.userId === 'a' && x.date === '2026-06-04'),
    'downgraded days still honored when someone else can cover'
  );
  assert.strictEqual(r.unfilled.length, 0, 'nothing goes open');
}

// ---- a downgraded must-off day the person ends up working is never charged
{
  const timeOff: TimeOff[] = [
    { id: 'm1', userId: 'a', date: '2026-12-30', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-12-31', type: 'vacation' },
    { id: 'm3', userId: 'a', date: '2027-01-01', type: 'vacation' },
    { id: 'mb', userId: 'b', date: '2026-12-30', type: 'vacation' }, // b is hard-off the 30th
    { id: 'mb2', userId: 'b', date: '2027-01-01', type: 'vacation' }, // ...and the 1st
  ];
  // 2 must-offs in 2026 against a 1-day 2026 balance, and 1 in 2027 with
  // 2027's day already spent -> every one of a's goes soft.
  // a starts on the 30th, so at most 4 of their 5 required are workable and
  // they're scheduled over every downgraded day: still 1 short, but no day
  // they took off caused it, so nothing is charged (it warns instead).
  // (b, who needs only the 29th, can't cover a's days on the 30th or 1st.)
  const db = mkDb([
    mkUser('a', 'A', { vacationDays: 1, requiredShifts: 5, startDate: '2026-12-30' }),
    mkUser('b', 'B', { requiredShifts: 1 }),
  ], [day], timeOff);
  db.schedules.push({
    id: 'prior', startDate: '2027-02-01', endDate: '2027-02-14', createdAt: '', userIds: ['a'],
    assignments: [], unfilled: [], counts: {}, warnings: [],
    vacationCharges: [{ userId: 'a', date: '2027-02-02', cause: 'shortfall' }],
  } as any);
  const r = generateSchedule(db, { startDate: '2026-12-29', endDate: '2027-01-02' });
  const worked = new Set(r.assignments.filter((x) => x.userId === 'a').map((x) => x.date));
  for (const d of ['2026-12-30', '2026-12-31', '2027-01-01'])
    assert.ok(worked.has(d), `a is scheduled over the downgraded ${d}`);
  const dates = (r.vacationCharges || []).filter((c) => c.userId === 'a').map((c) => c.date);
  assert.deepStrictEqual(dates, [], `no charge on a day a worked: ${dates}`);
  assert.ok(r.warnings.some((w) => w.startsWith('A has 4 of 5')), `the shortfall warns instead: ${JSON.stringify(r.warnings)}`);
}

// ---- the charge for a worked unaffordable must-off day lands on the unworked one
{
  // a has 2 must-offs against a 1-day balance, so both go soft. b is hard-off
  // the 2nd, so a works it; the 3rd is a closed holiday, so a can't. a is
  // short (8 required, 5 days): the one day of balance is charged on the 3rd —
  // the day a actually had off — never on the worked 2nd. The charge-risk
  // model and the settle step share this calculation.
  const timeOff: TimeOff[] = [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-03', type: 'vacation' },
    { id: 'mb', userId: 'b', date: '2026-06-02', type: 'vacation' },
  ];
  const db = mkDb([
    mkUser('a', 'A', { vacationDays: 1, requiredShifts: 8 }),
    mkUser('b', 'B', { requiredShifts: 0 }),
  ], [day], timeOff);
  db.holidays = [{ id: 'h', name: 'Closed', workable: false, recurrence: { type: 'one-off', date: '2026-06-03' } }];
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
  assert.ok(aDates.includes('2026-06-02') && !aDates.includes('2026-06-03'), `a works the 2nd, not the closed 3rd: ${aDates}`);
  const charged = (r.vacationCharges || []).filter((c) => c.userId === 'a').map((c) => c.date);
  assert.deepStrictEqual(charged, ['2026-06-03'], `charged on the unworked must-off day: ${charged}`);
}

// ---- the predicted charge equals the settled charges after working an unaffordable must-off day
{
  // a requires 4 and has 2 must-off days against a 1-day balance, so both are
  // unaffordable; a worked the 2nd. At 1 counting shift a is 3 short: the
  // worked 2nd is never charged and the unworked 3rd takes the one day of
  // balance. The generator's prediction must say the same as the settlement,
  // mid-build and once a reaches required shifts.
  const A = (userId: string, date: string, shiftTypeId: string): Assignment => ({ userId, date, shiftTypeId });
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 4, vacationDays: 1 })], [day], [
    { id: 't1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 't2', userId: 'a', date: '2026-06-03', type: 'vacation' },
  ]);
  const draft = { startDate: '2026-06-01', endDate: '2026-06-10', userIds: ['a'], assignments: [A('a', '2026-06-02', 'day')] };
  const charges = chargeModel({
    required: () => 4,
    counting: () => draft.assignments.length,
    mustOffDates: () => ['2026-06-02', '2026-06-03'],
    worked: (_uid, date) => draft.assignments.some((x) => x.date === date),
    yearBalance: () => () => 1,
  });
  assert.deepStrictEqual(settleSchedule(db, draft).vacationCharges, [{ userId: 'a', date: '2026-06-03', cause: 'shortfall' }]);
  assert.strictEqual(charges.predictedCharge('a'), 1, 'prediction matches the one settled charge');
  draft.assignments.push(A('a', '2026-06-05', 'day'), A('a', '2026-06-06', 'day'), A('a', '2026-06-07', 'day'));
  assert.deepStrictEqual(settleSchedule(db, draft).vacationCharges, [], 'nothing settled at required shifts');
  assert.strictEqual(charges.predictedCharge('a'), 0, 'nothing predicted at required shifts');
}

// ===== per-employee required shifts =====

// ---- (1) per-user requiredShifts drives each person's floor independently
{
  // 7 day-slots over a week; A required 2, B required 4. Each reaches their own
  // required shifts, and the spare slot is left open rather than pushing
  // anyone past them.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 2 }), mkUser('b', 'B', { requiredShifts: 4 })],
    [day]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.deepStrictEqual(r.counts, { a: 2, b: 4 }, 'each at their own required shifts');
  assert.strictEqual(r.unfilled.length, 1, 'the spare seat is an open shift');
  assert.ok(
    !r.warnings.some((w) => /required shifts/.test(w)),
    `both floors are satisfiable: ${JSON.stringify(r.warnings)}`
  );
}

// ---- (2) uneven required shifts are each met exactly (ADR 0012)
{
  // 10 day-slots. A owes 6; B owes 4.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 6 }), mkUser('b', 'B', { requiredShifts: 4 })],
    [day]
  );
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-10' });
  assert.deepStrictEqual(r.counts, { a: 6, b: 4 }, 'A gets all 6 required shifts, B all 4');
  assert.strictEqual(r.unfilled.length, 0, 'all 10 slots fill');
}

// ---- (3) blank required (null) = 0: no shortfall warning, no vacation charged
{
  // A has a real floor and a must-off; B has blank required and a must-off.
  // Only A should ever be warned/charged; B's null required is 0.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 5 }), mkUser('b', 'B', { requiredShifts: null })],
    [day],
    [
      { id: 'ma', userId: 'a', date: '2026-06-02', type: 'vacation' },
      { id: 'mb', userId: 'b', date: '2026-06-02', type: 'vacation' },
    ]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  assert.ok(!r.warnings.some((w) => w.startsWith('B has')), `blank-required B gets no shortfall warning: ${JSON.stringify(r.warnings)}`);
  assert.strictEqual(chargedBy(r)['b'], undefined, 'no vacation charged to a user with no required floor');
}

// ---- (4) required shifts above the block's seats: a shortfall against them
// warns in full
{
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 12 })], [day]);
  const r = generateSchedule(db, { startDate: '2026-08-01', endDate: '2026-08-10' });
  assert.strictEqual(r.counts['a'], 10, `A works every day, got ${r.counts['a']}`);
  assert.ok(
    r.warnings.includes('A has 10 of 12 required shifts — 2 short.'),
    `the shortfall is against all 12: ${JSON.stringify(r.warnings)}`
  );
}

// ---- (5) vacation charging uses per-user required (vacationCharged map)
{
  // A requires 5 over a 5-day block but files 2 must-off days inside it, so A
  // can only work 3. The 2-day shortfall is charged to vacation.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5, vacationDays: 10 })], [day], [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-04', type: 'vacation' },
  ]);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.strictEqual(r.counts['a'], 3, 'A works the 3 non-must-off days');
  assert.deepStrictEqual(chargedBy(r), { a: 2 }, 'the 2 must-off shortfall days are charged as vacation');
  assert.ok(!r.warnings.some((w) => w.includes('required shifts')), 'charged shortfall does not also warn');
}

// ---- (5b) a vacation charge follows the full required shifts
{
  // A requires 5 and files 3 must-offs over a 7-day block. Works the 4 other
  // days; the 1 shift short of 5 is charged.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5, vacationDays: 10 })], [day], [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-03', type: 'vacation' },
    { id: 'm3', userId: 'a', date: '2026-06-05', type: 'vacation' },
  ]);
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.strictEqual(r.counts['a'], 4, `A works every day not off, got ${r.counts['a']}`);
  assert.deepStrictEqual(chargedBy(r), { a: 1 }, 'the shortfall against all 5 is charged');
}

// ---- (8) regression: desiredShifts is no longer consulted
{
  // The removed soft target must not raise a floor or produce a warning. A has
  // a stale desiredShifts: 9 and a blank required; B is a normal teammate.
  const db = mkDb(
    [mkUser('a', 'A', { desiredShifts: 9, requiredShifts: null }), mkUser('b', 'B', { requiredShifts: 7 })],
    [day]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.ok(
    !r.warnings.some((w) => w.startsWith('A has') || w.includes('requested')),
    `desiredShifts must not create any floor/target warning: ${JSON.stringify(r.warnings)}`
  );
}

// ===== the generator works to give everyone their required shifts (#91) =====

// ---- affordable must-off days don't lower required shifts when there's work to give
{
  // 28 days, one daily shift, 28 required shifts between them. A requires 14
  // and has 2 affordable must-off days, with 26 other days to work: A still needs
  // 14, not 12, so the must-off days cause no shortfall and cost nothing.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 14 }), mkUser('b', 'B', { requiredShifts: 5 }), mkUser('c', 'C', { requiredShifts: 9 })],
    [day],
    [
      { id: 'm1', userId: 'a', date: '2026-06-20', type: 'vacation' },
      { id: 'm2', userId: 'a', date: '2026-06-25', type: 'vacation' },
    ]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-28' });
  assert.strictEqual(r.counts['a'], 14, `A works all 14 required shifts, got ${r.counts['a']}`);
  assert.deepStrictEqual(chargedBy(r), {}, 'nobody is charged');
  assert.deepStrictEqual([r.counts['b'], r.counts['c']], [5, 9], 'B and C work their required shifts');
}

// ---- single-hop repair never takes a shift from someone at their required shifts
{
  // D requires 3 and has an affordable must-off day on the 4th. R requires 2,
  // starts on the 3rd and prefers the 3rd off, so the greedy pass gives D the
  // 1st-3rd and R the 4th. R is then 1 short, and D's day 3 is the only shift
  // R could take. D is at exactly 3, so D keeps it: R's shortfall stays
  // uncovered rather than costing D a vacation day.
  const db = mkDb(
    [mkUser('d', 'D', { requiredShifts: 3 }), mkUser('r', 'R', { requiredShifts: 2, startDate: '2026-06-03' })],
    [day],
    [
      { id: 'm1', userId: 'd', date: '2026-06-04', type: 'vacation' },
      { id: 'p1', userId: 'r', date: '2026-06-03', type: 'preferred' },
    ]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
  const holder = (date: string) => r.assignments.find((x) => x.date === date)?.userId;
  assert.strictEqual(holder('2026-06-03'), 'd', 'D keeps the 3rd');
  assert.strictEqual(r.counts['d'], 3, `D stays at required, got ${r.counts['d']}`);
  assert.deepStrictEqual(chargedBy(r), {}, 'D is not charged');
  assert.ok(r.warnings.some((w) => w.startsWith('R has 1 of 2')), `R's shortfall warns instead: ${JSON.stringify(r.warnings)}`);
}

// ---- standby slots go first to people at or above their required shifts
{
  // P requires 1 and has an affordable must-off day on the 2nd; Q requires
  // nothing. P is first in the roster, so on an exact tie P would win the
  // standby on the 1st. But P still needs a counting shift, so P is reserved.
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const db = mkDb(
    [mkUser('p', 'P', { requiredShifts: 1 }), mkUser('q', 'Q', { requiredShifts: 0 })],
    [standby],
    [{ id: 'm1', userId: 'p', date: '2026-06-02', type: 'vacation' }]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-02' });
  const first = r.assignments.find((x) => x.date === '2026-06-01');
  assert.strictEqual(first?.userId, 'q', `Q, already at required, takes the standby: ${JSON.stringify(r.assignments)}`);
}

// ---- standby slots go to whoever has the most slack
{
  // A 3-day block of standby only, so P and Q both stay below their required
  // 1 throughout. P is away on the 3rd (slack 1 on the 1st); Q isn't (slack
  // 2). P is first in the roster and would win an exact tie. On a standby
  // slot the one with more runway can better afford the day: Q takes the 1st.
  const standby: ShiftType = { id: 'sb', name: 'Standby', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: true, color: '#888888' };
  const db = mkDb(
    [mkUser('p', 'P', { requiredShifts: 1 }), mkUser('q', 'Q', { requiredShifts: 1 })],
    [standby]
  );
  db.awayTime.push({ id: 'aw1', userId: 'p', start: '2026-06-03', end: '2026-06-03' });
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  const first = r.assignments.find((x) => x.date === '2026-06-01');
  assert.strictEqual(first?.userId, 'q', `Q, with more slack, takes the standby: ${JSON.stringify(r.assignments)}`);
}

// ---- counting slots still go to whoever has the least slack
{
  // Same people and away day, but a counting slot: P, with less runway, takes the 1st.
  const db = mkDb(
    [mkUser('q', 'Q', { requiredShifts: 1 }), mkUser('p', 'P', { requiredShifts: 1 })],
    [day]
  );
  db.awayTime.push({ id: 'aw1', userId: 'p', start: '2026-06-03', end: '2026-06-03' });
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  const first = r.assignments.find((x) => x.date === '2026-06-01');
  assert.strictEqual(first?.userId, 'p', `P, with less slack, takes the 1st: ${JSON.stringify(r.assignments)}`);
}

// ---- one seat left: the shortfall that would be charged is filled first
{
  // A and B each require 1 and can only work the 2nd (A has an affordable
  // must-off day on the 1st, B starts on the 2nd), so on the 2nd both are
  // below required with 0 slack. B is first in the roster and would win an
  // exact tie. But A's shortfall would be charged to vacation and B's would
  // be uncovered, so A takes the seat.
  const db = mkDb(
    [mkUser('b', 'B', { requiredShifts: 1, startDate: '2026-06-02' }), mkUser('a', 'A', { requiredShifts: 1 })],
    [day],
    [{ id: 'm1', userId: 'a', date: '2026-06-01', type: 'vacation' }]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-02' });
  const second = r.assignments.find((x) => x.date === '2026-06-02');
  assert.strictEqual(second?.userId, 'a', `A takes the 2nd: ${JSON.stringify(r.assignments)}`);
  assert.deepStrictEqual(chargedBy(r), {}, 'nobody is charged');
  assert.ok(r.warnings.some((w) => w.startsWith('B has 0 of 1')), `B's shortfall is uncovered: ${JSON.stringify(r.warnings)}`);
}

// ---- slack still decides before whose shortfall would be charged
{
  // A requires 2, has an affordable must-off day on the 1st and can work the
  // 2nd-4th (slack 1 on the 2nd). B requires 1, starts on the 2nd and is away
  // the 3rd-4th, so the 2nd is B's only day (slack 0). C requires nothing and
  // takes the 1st. On the 2nd A's shortfall would be charged and B's
  // wouldn't, but B has less slack: B takes the 2nd, A the 3rd and 4th, and
  // everyone reaches required. (Charged-first ahead of slack would give A the
  // 2nd and 3rd, C the 4th, and leave B short with nobody able to donate.)
  const db = mkDb(
    [
      mkUser('a', 'A', { requiredShifts: 2 }),
      mkUser('b', 'B', { requiredShifts: 1, startDate: '2026-06-02' }),
      mkUser('c', 'C', { requiredShifts: 0 }),
    ],
    [day],
    [{ id: 'm1', userId: 'a', date: '2026-06-01', type: 'vacation' }]
  );
  db.awayTime.push({ id: 'aw1', userId: 'b', start: '2026-06-03', end: '2026-06-04' });
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
  const holder = (date: string) => r.assignments.find((x) => x.date === date)?.userId;
  assert.strictEqual(holder('2026-06-02'), 'b', `B, with less slack, takes the 2nd: ${JSON.stringify(r.assignments)}`);
  assert.deepStrictEqual([r.counts['a'], r.counts['b']], [2, 1], 'A and B reach required');
  assert.deepStrictEqual(chargedBy(r), {}, 'nobody is charged');
}

// ===== start date & away time (new feature) =====

// ---- (1) isBeforeStart boundaries
{
  assert.strictEqual(isBeforeStart(mkUser('a', 'A'), '2026-06-03'), false, 'no startDate is never "before start"');
  assert.strictEqual(isBeforeStart(mkUser('a', 'A', { startDate: '2026-06-10' }), '2026-06-09'), true, 'the day before startDate is before start');
  assert.strictEqual(isBeforeStart(mkUser('a', 'A', { startDate: '2026-06-10' }), '2026-06-10'), false, 'the start date itself is NOT before start (they can work day one)');
  assert.strictEqual(isBeforeStart(mkUser('a', 'A', { startDate: '2026-06-10' }), '2026-06-11'), false, 'a date after startDate is not before start');
  assert.strictEqual(isBeforeStart(mkUser('a', 'A', { startDate: null }), '2026-06-03'), false, 'null startDate is never before start');
}

// ---- (2) isAway boundaries (inclusive)
{
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.awayTime.push({ id: 'aw1', userId: 'a', start: '2026-06-03', end: '2026-06-05' });
  assert.strictEqual(isAway(db, 'a', '2026-06-03'), true, 'the range start is away (inclusive)');
  assert.strictEqual(isAway(db, 'a', '2026-06-05'), true, 'the range end is away (inclusive)');
  assert.strictEqual(isAway(db, 'a', '2026-06-04'), true, 'a date strictly inside the range is away');
  assert.strictEqual(isAway(db, 'a', '2026-06-02'), false, 'the day before the range is not away');
  assert.strictEqual(isAway(db, 'a', '2026-06-06'), false, 'the day after the range is not away');
  assert.strictEqual(isAway(db, 'b', '2026-06-04'), false, "another user's range does not make this user away");
  const empty = mkDb([mkUser('a', 'A')], [day]);
  assert.strictEqual(isAway(empty, 'a', '2026-06-04'), false, 'no awayTime entries -> never away');
}

// ---- (3) start date end-to-end: never scheduled before startDate
{
  // 7 day-slots; A starts mid-block on the 4th, B covers the rest.
  const db = mkDb([mkUser('a', 'A', { startDate: '2026-06-04' }), mkUser('b', 'B')], [day]);
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
  assert.ok(aDates.every((d) => d >= '2026-06-04'), `A must never be scheduled before their start date: ${aDates}`);
  assert.ok(!aDates.some((d) => d < '2026-06-04'), 'zero pre-start assignments for A');
  assert.ok(aDates.length >= 1, `A should still work on/after their start date: ${aDates}`);
  // Every slot is still covered (B fills the pre-start days).
  assert.strictEqual(r.unfilled.length, 0, 'all slots covered despite a mid-block start date');
}

// ---- (4) away end-to-end + no vacation charge / no allowance reduction
{
  // A is away days 2-4 of a 7-day daily block; B covers those days.
  const db = mkDb([mkUser('a', 'A', { vacationDays: 10 }), mkUser('b', 'B')], [day]);
  db.awayTime.push({ id: 'aw1', userId: 'a', start: '2026-06-02', end: '2026-06-04' });
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
  for (const d of ['2026-06-02', '2026-06-03', '2026-06-04']) {
    assert.ok(!aDates.includes(d), `A must not be scheduled on away day ${d}`);
  }
  assert.strictEqual(chargedBy(r)['a'], undefined, 'away time must NOT charge any vacation');
  assert.strictEqual(
    yearBalance(db, db.users[0], 2026).balance, 10,
    'away time must NOT reduce vacation available (stays at the base vacationDays)'
  );
  assert.strictEqual(r.unfilled.length, 0, 'away days are covered by the available teammate');
}

// ---- (5) a fully-away required worker keeps the full floor (still warns "short")
{
  // A is required 3 but away the ENTIRE block -> ends with 0 counts, no
  // vacation charge, and a shortfall warning (the floor is kept in full).
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 3, vacationDays: 10 }), mkUser('b', 'B')], [day]);
  db.awayTime.push({ id: 'aw1', userId: 'a', start: '2026-06-01', end: '2026-06-07' });
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.strictEqual(r.counts['a'] || 0, 0, 'fully-away A works zero shifts');
  assert.strictEqual(chargedBy(r)['a'], undefined, 'away never charges vacation, even with a required floor');
  assert.ok(
    r.warnings.some((w) => w.startsWith('A has')),
    `fully-away A with a required floor must still produce a shortfall warning: ${JSON.stringify(r.warnings)}`
  );
}

// ---- (6) away + must-off on the same day: away doesn't change must-off charging
{
  // A requires 5 over a 5-day block, files 2 must-off days (vacation type), and
  // one of those days (the 3rd) is ALSO inside an away range. The must-off
  // charging is unchanged: 2 days short -> 2 charged (away neither suppresses
  // nor doubles the must-off's own charge).
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5, vacationDays: 10 })], [day], [
    { id: 'm1', userId: 'a', date: '2026-06-02', type: 'vacation' },
    { id: 'm2', userId: 'a', date: '2026-06-03', type: 'vacation' },
  ]);
  db.awayTime.push({ id: 'aw1', userId: 'a', start: '2026-06-03', end: '2026-06-03' });
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
  assert.ok(!aDates.includes('2026-06-02') && !aDates.includes('2026-06-03'), 'must-off / away days are not worked');
  assert.strictEqual(r.counts['a'], 3, 'A works the other 3 days');
  assert.deepStrictEqual(
    chargedBy(r), { a: 2 },
    'must-off charging is exactly what the 2 must-offs alone produce; away does not change it'
  );
}

// ---- (7) other employees still get scheduled around an away/pre-start teammate
{
  // A is away the whole block and B has a mid-block start date; C is always
  // available and must cover everything that A and pre-start B cannot — slots
  // are not left needlessly open when someone can cover.
  const db = mkDb(
    [mkUser('a', 'A'), mkUser('b', 'B', { startDate: '2026-06-05' }), mkUser('c', 'C')],
    [day]
  );
  db.awayTime.push({ id: 'aw1', userId: 'a', start: '2026-06-01', end: '2026-06-07' });
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  assert.strictEqual(r.counts['a'] || 0, 0, 'fully-away A works nothing');
  const bDates = r.assignments.filter((x) => x.userId === 'b').map((x) => x.date);
  assert.ok(bDates.every((d) => d >= '2026-06-05'), `B never works before their start date: ${bDates}`);
  assert.strictEqual(r.unfilled.length, 0, 'every slot is covered — none left needlessly open');
  // Days 1-4 (B not yet started, A away) can only go to C; B may pick up some of
  // days 5-7 once available. So C covers at least the 4 pre-start days.
  assert.ok(r.counts['c'] >= 4, `C must cover the 4 days only it can work, got ${r.counts['c']}`);
  assert.strictEqual(r.counts['b'] + r.counts['c'], 7, 'B (from its start date) and C together cover all 7 slots');
}

// ===== custom employee roles (new feature) =====

// ---- hasRequiredRole boundaries
{
  const plain = mkUser('a', 'A');                                  // ['role-employee']
  const mgr = mkUser('m', 'M', { roles: ['role-employee', 'role-mgr'] });
  assert.strictEqual(hasRequiredRole(plain, { allowedRoles: [] }), true, 'empty allowedRoles = anyone');
  assert.strictEqual(hasRequiredRole(plain, {}), true, 'absent allowedRoles = anyone');
  assert.strictEqual(hasRequiredRole(mgr, { allowedRoles: ['role-mgr'] }), true, 'a role-holder is allowed');
  assert.strictEqual(hasRequiredRole(plain, { allowedRoles: ['role-mgr'] }), false, 'a non-holder is blocked');
  assert.strictEqual(hasRequiredRole({ ...plain, roles: [] }, { allowedRoles: ['role-mgr'] }), false, 'no roles = blocked when restricted');
}

const mgrShift: ShiftType = { id: 'mgr', name: 'Manager', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', allowedRoles: ['role-mgr'] };

// ---- a role-restricted shift only goes to employees who hold the role
{
  const db = mkDb(
    [mkUser('m', 'M', { roles: ['role-employee', 'role-mgr'] }), mkUser('e', 'E')],
    [mgrShift]
  );
  allMin(db, 3); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  assert.ok(r.assignments.length > 0, 'manager shifts are filled');
  assert.ok(r.assignments.every((a) => a.userId === 'm'), `only the role-holder fills it: ${JSON.stringify(r.counts)}`);
  assert.ok(!r.assignments.some((a) => a.userId === 'e'), 'a non-holder is never assigned a role-restricted shift');
  assert.strictEqual(r.unfilled.length, 0, 'the role-holder covers every day');
}

// ---- empty allowedRoles is open to everyone (regression)
{
  const open: ShiftType = { ...mgrShift, id: 'open', allowedRoles: [] };
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [open]);
  allMin(db, 4); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
  assert.strictEqual(r.unfilled.length, 0, 'an unrestricted shift fills');
  assert.ok(r.assignments.every((a) => a.userId === 'a' || a.userId === 'b'), 'anyone may fill an unrestricted shift');
}

// ---- a role-restricted shift with no eligible employee goes unfilled (no crash)
{
  const db = mkDb([mkUser('e', 'E')], [mgrShift]); // nobody holds role-mgr
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-02' });
  assert.strictEqual(r.assignments.length, 0, 'no eligible employee -> nothing assigned');
  assert.strictEqual(r.unfilled.length, 2, 'both days go open');
  assert.ok(r.warnings.some((w) => w.toLowerCase().includes('open shift')), `open-shift warning expected: ${JSON.stringify(r.warnings)}`);
}

// ---- the repair pass never donates a role-restricted shift to an ineligible under-min user
{
  const db = mkDb(
    [mkUser('m', 'M', { roles: ['role-employee', 'role-mgr'] }), mkUser('e', 'E', { requiredShifts: 2 })],
    [mgrShift]
  );
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.strictEqual(r.counts['e'] || 0, 0, 'ineligible E gets nothing even though it is under its minimum');
  assert.ok(r.warnings.some((w) => w.includes('E has')), `E is reported short (floor kept): ${JSON.stringify(r.warnings)}`);
}

// ===== holidays (new feature) =====

// Holidays now carry a recurrence rule. These scheduler tests pin specific
// calendar dates, so a one-off recurrence is the faithful fixture shape.
const oneOff = (id: string, name: string, date: string, workable: boolean) =>
  ({ id, name, workable, recurrence: { type: 'one-off' as const, date } });

// ---- (1) a non-workable (closed) holiday produces NO slots at all
{
  // 5-day daily block; the 3rd is a closed holiday. That date should have
  // neither an assignment nor an unfilled slot — the slot must not exist.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [oneOff('h1', 'Closed Day', '2026-06-03', false)];
  allMin(db, 5); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.ok(
    !r.assignments.some((x) => x.date === '2026-06-03'),
    'a closed holiday must have no assignments'
  );
  assert.ok(
    !r.unfilled.some((x) => x.date === '2026-06-03'),
    'a closed holiday must not even produce an (unfilled) slot'
  );
  // The 4 other days are all covered.
  assert.strictEqual(r.assignments.length, 4, 'the other 4 days are staffed');
  for (const d of ['2026-06-01', '2026-06-02', '2026-06-04', '2026-06-05']) {
    assert.ok(r.assignments.some((x) => x.date === d), `non-holiday day ${d} is staffed`);
  }
}

// ---- (2) a workable holiday IS staffed
{
  // Same setup as (1) but the holiday is workable -> the date is assigned.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [oneOff('h1', 'Open Day', '2026-06-03', true)];
  allMin(db, 5); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.ok(
    r.assignments.some((x) => x.date === '2026-06-03'),
    'a workable holiday must be staffed'
  );
  assert.strictEqual(r.assignments.length, 5, 'all 5 days (incl. the workable holiday) are staffed');
}

// ---- (3) holiday fairness within one run: two workable holidays go to two people
{
  // 2 employees, daily staffRequired 1, a long block with two workable holidays
  // and plenty of ordinary days so totals don't force the split. The two holiday
  // dates must be worked by two DIFFERENT employees.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [
    oneOff('h1', 'Holiday One', '2026-06-05', true),
    oneOff('h2', 'Holiday Two', '2026-06-12', true),
  ];
  allMin(db, 14); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-14' });
  const h1 = r.assignments.find((x) => x.date === '2026-06-05');
  const h2 = r.assignments.find((x) => x.date === '2026-06-12');
  assert.ok(h1 && h2, 'both workable holidays are staffed');
  assert.notStrictEqual(
    h1!.userId, h2!.userId,
    `two workable holidays should be shared between two people (got ${h1!.userId} and ${h2!.userId})`
  );
}

// ---- (4) holiday fairness across runs: a seeded earlier block steers the next
{
  // An earlier block (same calendar year) has A working the only holiday in it.
  // Generating a NEW block with one workable holiday should hand it to B.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [
    oneOff('h1', 'Past Holiday', '2026-05-04', true),
    oneOff('h2', 'Next Holiday', '2026-06-04', true),
  ];
  // Earlier block: A worked the 2026-05-04 holiday. (year = startDate.slice(0,4))
  db.schedules = [{
    id: 's-prior', createdAt: '2026-05-01T00:00:00Z',
    startDate: '2026-05-01', endDate: '2026-05-07',
    userIds: ['a', 'b'],
    assignments: [{ date: '2026-05-04', shiftTypeId: 'day', userId: 'a' }],
    unfilled: [], counts: { a: 1, b: 0 }, warnings: [],
  }] as unknown as typeof db.schedules;
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  const hol = r.assignments.find((x) => x.date === '2026-06-04');
  assert.ok(hol, 'the new workable holiday is staffed');
  assert.strictEqual(
    hol!.userId, 'b',
    'the holiday should go to B, who has no prior holiday history this year'
  );
}

// ---- (5) a must-have-off (vacation) beats holiday fairness
{
  // B is the fairness-preferred pick (A already worked a prior holiday), but B
  // files a must-off on the new holiday -> A must work it instead.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day], [
    { id: 'm1', userId: 'b', date: '2026-06-04', type: 'vacation' },
  ]);
  db.holidays = [
    oneOff('h1', 'Past Holiday', '2026-05-04', true),
    oneOff('h2', 'Next Holiday', '2026-06-04', true),
  ];
  db.schedules = [{
    id: 's-prior', createdAt: '2026-05-01T00:00:00Z',
    startDate: '2026-05-01', endDate: '2026-05-07',
    userIds: ['a', 'b'],
    assignments: [{ date: '2026-05-04', shiftTypeId: 'day', userId: 'a' }],
    unfilled: [], counts: { a: 1, b: 0 }, warnings: [],
  }] as unknown as typeof db.schedules;
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  const hol = r.assignments.find((x) => x.date === '2026-06-04');
  assert.ok(hol, 'the workable holiday is still staffed');
  assert.strictEqual(
    hol!.userId, 'a',
    "B's must-have-off beats fairness; A covers the holiday despite prior history"
  );
}

// ---- (6) gating: holiday history must not skew NON-holiday days
{
  // One workable holiday plus ordinary days. We compare two runs that differ
  // ONLY in seeded holiday history (A worked a prior holiday in the second run).
  // The fairness signal is gated to holiday dates, so per-user TOTALS on
  // non-holiday days must be identical between the two runs — only the holiday
  // date's owner may differ.
  const mkRun = (withHistory: boolean) => {
    const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
    db.holidays = [
      oneOff('hp', 'Past', '2026-05-04', true),
      oneOff('hn', 'Next', '2026-06-04', true),
    ];
    if (withHistory) {
      db.schedules = [{
        id: 's-prior', createdAt: '2026-05-01T00:00:00Z',
        startDate: '2026-05-01', endDate: '2026-05-07', userIds: ['a', 'b'],
        assignments: [{ date: '2026-05-04', shiftTypeId: 'day', userId: 'a' }],
        unfilled: [], counts: { a: 1, b: 0 }, warnings: [],
      }] as unknown as typeof db.schedules;
    }
    allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
    return generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-07' });
  };
  const base = mkRun(false);
  const hist = mkRun(true);
  // Tally assignments per user on NON-holiday dates only.
  const nonHolTotals = (r: ReturnType<typeof generateSchedule>) => {
    const out: Record<string, number> = { a: 0, b: 0 };
    for (const x of r.assignments) if (x.date !== '2026-06-04') out[x.userId]++;
    return out;
  };
  assert.deepStrictEqual(
    nonHolTotals(hist), nonHolTotals(base),
    'introducing holiday history must not change non-holiday-day totals'
  );
  // And the gated signal *does* move the holiday's owner toward B.
  const holOwner = hist.assignments.find((x) => x.date === '2026-06-04')!.userId;
  assert.strictEqual(holOwner, 'b', 'with history, the holiday goes to the fairer pick (B)');
}

// ---- (7) below-required prioritization with reqN >= 2 levels up evenly
{
  // holidaysRequiredPerYear = 2, two employees, three workable holidays. Work
  // should level up evenly: nobody reaches 2 holidays while the other is still
  // at 0 (the "still below required" tier keeps both climbing together).
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.settings.holidaysRequiredPerYear = 2;
  db.holidays = [
    oneOff('h1', 'H1', '2026-06-03', true),
    oneOff('h2', 'H2', '2026-06-09', true),
    oneOff('h3', 'H3', '2026-06-15', true),
  ];
  allMin(db, 18); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-18' });
  const holUsers = ['2026-06-03', '2026-06-09', '2026-06-15'].map(
    (d) => r.assignments.find((x) => x.date === d)!.userId
  );
  const worked: Record<string, number> = { a: 0, b: 0 };
  for (const u of holUsers) worked[u]++;
  // With 3 holidays and 2 people, the only even split is 2/1 (or 1/2). The
  // invariant: nobody hits the required 2 while the other is still at 0.
  assert.ok(
    !((worked.a >= 2 && worked.b === 0) || (worked.b >= 2 && worked.a === 0)),
    `holidays should level up evenly, not stack on one person: ${JSON.stringify(worked)}`
  );
  // Concretely the first two distinct holidays must go to two different people.
  assert.notStrictEqual(holUsers[0], holUsers[1], 'the first two holidays are shared before anyone repeats');
}

// ---- (8) a RECURRING holiday rule resolves into the generated range
{
  // A yearly holiday on June 3 (no explicit year) must be honored when a 2026
  // block spans it: non-workable -> the date has no slot.
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [{ id: 'hy', name: 'Founders Day', workable: false, recurrence: { type: 'yearly', month: 6, day: 3 } }];
  allMin(db, 5); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
  assert.ok(!r.assignments.some((x) => x.date === '2026-06-03'), 'a recurring closed holiday suppresses that date');
  assert.ok(!r.unfilled.some((x) => x.date === '2026-06-03'), 'a recurring closed holiday produces no slot');
  assert.strictEqual(r.assignments.length, 4, 'the other 4 days are staffed');
}

// ---- (9) only earlier blocks seed holiday counts
{
  // February is built before the 15-21 January block. A worked a holiday in an
  // earlier block (1-7 Jan); B worked two in February. February ends after
  // January starts, so it isn't an earlier block: only A's holiday counts, and
  // January's holiday goes to B. (Counting February would hand it to A.)
  const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day]);
  db.holidays = [
    oneOff('h1', 'Early January', '2026-01-02', true),
    oneOff('h2', 'Mid January', '2026-01-19', true),
    oneOff('h3', 'February One', '2026-02-03', true),
    oneOff('h4', 'February Two', '2026-02-10', true),
  ];
  const block = (id: string, startDate: string, endDate: string, assignments: Assignment[]) => ({
    id, createdAt: '2025-12-01T00:00:00Z', startDate, endDate, userIds: ['a', 'b'],
    assignments, unfilled: [], counts: {}, warnings: [],
  });
  db.schedules = [
    block('s-feb', '2026-02-01', '2026-02-14', [
      { date: '2026-02-03', shiftTypeId: 'day', userId: 'b' },
      { date: '2026-02-10', shiftTypeId: 'day', userId: 'b' },
    ]),
    block('s-jan1', '2026-01-01', '2026-01-07', [{ date: '2026-01-02', shiftTypeId: 'day', userId: 'a' }]),
  ] as unknown as typeof db.schedules;
  allMin(db, 7); // owes every day: the required-shifts limit doesn't bind
  const r = generateSchedule(db, { startDate: '2026-01-15', endDate: '2026-01-21' });
  const hol = r.assignments.find((x) => x.date === '2026-01-19');
  assert.strictEqual(hol!.userId, 'b', "February's holidays must not count toward January's seeding");
}

// ===== charge-aware rework: heavy askers =====

// October 2026 helpers for the charge-aware fixtures (July's D/pref belong to
// the anti-gaming section above).
const O = (n: number) => `2026-10-${String(n).padStart(2, '0')}`;
const OCT = { startDate: '2026-10-01', endDate: '2026-10-14', userIds: null };
const oPref = (uid: string, n: number): TimeOff => ({ id: `op-${uid}-${n}`, userId: uid, date: O(n), type: 'preferred' });
const oMust = (uid: string, n: number): TimeOff => ({ id: `om-${uid}-${n}`, userId: uid, date: O(n), type: 'vacation' });

// ---- the tuning knob is exported and set to 2 standard deviations
assert.strictEqual(HEAVY_ASKER_STDDEV, 2, 'heavy-asker threshold constant must be 2σ');

// ---- uniform roster: nobody is a heavy asker
{
  // Everyone asks for 2 preferred days. For each user the others' mean is 2
  // with sd 0 (floored to 1), so the threshold is 2 + 2*1 = 4 — nobody clears it.
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users) for (let n = 1; n <= 2; n++) timeOff.push(oPref(u.id, n));
  const heavy = heavyAskers(mkDb(users, [day], timeOff), OCT);
  assert.ok(heavy instanceof Set, 'heavyAskers returns a Set');
  assert.strictEqual(heavy.size, 0, `uniform 2-ask roster has no heavy askers: ${[...heavy]}`);
}

// ---- one extreme over-asker is flagged, and only them
{
  // a asks 9; b, c, d ask 1. For a: others' mean 1, sd 0 -> floored to 1 ->
  // threshold 1 + 2*1 = 3, and 9 > 3. For b: the others include a's 9, so
  // mean ≈ 3.67 and sd ≈ 3.77 -> threshold ≈ 11.2; b's 1 is far below.
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 9; n++) timeOff.push(oPref('a', n));
  for (const id of ['b', 'c', 'd']) timeOff.push(oPref(id, 1));
  const heavy = heavyAskers(mkDb(users, [day], timeOff), OCT);
  assert.deepStrictEqual([...heavy], ['a'], `only the 9-ask outlier is heavy: ${[...heavy]}`);
}

// SD-floor / k-tunability fixture: a asks 3; b, c, d ask 2 each.
const mkQuietRoster = () => {
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (let n = 1; n <= 3; n++) timeOff.push(oPref('a', n));
  for (const id of ['b', 'c', 'd']) for (let n = 1; n <= 2; n++) timeOff.push(oPref(id, n));
  return mkDb(users, [day], timeOff);
};

// ---- SD floor: mean+1 on a quiet roster is NOT heavy at the default 2σ
{
  // For a the others' sd is 0, but the floor of 1 day makes the threshold
  // 2 + 2*1 = 4, so a's 3 (one over the norm) stays modest.
  assert.strictEqual(
    heavyAskers(mkQuietRoster(), OCT).size, 0,
    'one ask above a quiet roster must not be heavy (SD floor)'
  );
}

// ---- k is tunable: k=0 flags the top asker, a large k flags nobody
{
  // Same fixture. k=0: a's threshold is the others' mean 2, and 3 > 2 -> heavy
  // (b's 2 sits below the 2.33 mean of [3,2,2], so only a flips). k=10:
  // threshold 2 + 10*1 = 12 -> the set empties. Pins the "easily tunable" knob.
  const db = mkQuietRoster();
  assert.deepStrictEqual([...heavyAskers(db, OCT, 0)], ['a'], 'k=0 must flag the top asker');
  assert.strictEqual(heavyAskers(db, OCT, 10).size, 0, 'k=10 must flag nobody');
}

// ---- range scoping: asks outside [startDate, endDate] don't count
{
  // a has 1 October ask plus 8 September asks; b, c, d have 1 October ask.
  // Scored over October, everyone ties at 1 -> empty. Scored over September,
  // a's 8 vs 0,0,0 -> heavy — proving the September asks were real but scoped out.
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users) timeOff.push(oPref(u.id, 1));
  for (let n = 1; n <= 8; n++) {
    timeOff.push({ id: `sep-a-${n}`, userId: 'a', date: `2026-09-${String(n).padStart(2, '0')}`, type: 'preferred' });
  }
  const db = mkDb(users, [day], timeOff);
  assert.strictEqual(heavyAskers(db, OCT).size, 0, 'out-of-range asks must not count');
  assert.deepStrictEqual(
    [...heavyAskers(db, { startDate: '2026-09-01', endDate: '2026-09-14', userIds: null })],
    ['a'],
    'the same asks DO count inside their own range'
  );
}

// ---- must-off (vacation-type) requests never count toward heaviness
{
  // a files 9 must-offs plus 1 preferred; b, c, d file 1 preferred each. Only
  // PREFERRED asks feed the statistic, so everyone ties at 1 -> empty set.
  const users = [...'abcd'].map((c) => mkUser(c, c.toUpperCase()));
  const timeOff: TimeOff[] = [];
  for (const u of users) timeOff.push(oPref(u.id, 1));
  for (let n = 2; n <= 10; n++) timeOff.push(oMust('a', n));
  assert.strictEqual(
    heavyAskers(mkDb(users, [day], timeOff), OCT).size, 0,
    'vacation-type (must-off) requests must not make someone a heavy asker'
  );
}

// ===== charge-aware rework: charge avoidance =====

// ---- an avoidable charge is eliminated: the at-risk person reaches full required
{
  // 7-day block, one daily slot. A requires 4 but is must-off days 1-3,
  // leaving exactly 4 schedulable days (4-7); B (required 3) is free all week.
  // Without charge awareness A could drift below 4 and settle the gap from
  // vacation; the rework must hand A all 4 of its remaining days: A works 4,
  // B covers days 1-3, nothing goes open, and nobody is charged.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 4 }), mkUser('b', 'B', { requiredShifts: 3 })],
    [day],
    [oMust('a', 1), oMust('a', 2), oMust('a', 3)]
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(7) });
  assert.strictEqual(r.counts['a'], 4, `A must reach its full required 4, got ${r.counts['a']}`);
  assert.deepStrictEqual(chargedBy(r), {}, `no vacation may be charged: ${JSON.stringify(chargedBy(r))}`);
  assert.strictEqual(r.unfilled.length, 0, 'coverage stays intact while avoiding the charge');
  assert.ok(!r.warnings.some((w) => w.includes('charged')), 'no charge diagnostics when nothing is charged');
}

// ---- a rescue must never create a NEW charge: a whole donor is never drained
{
  // 5-day block, one daily slot. D (required 3, must-off day 5, balance 5) can
  // work days 1-4; A (required 3, must-off days 1-2, balance 5) can work days
  // 3-5. Five slots cannot cover six owed shifts, so exactly one person ends
  // short. Greedy (both need 3): D takes days 1-2 alone, A wins day 3 on
  // tighter slack, day 4 is a 0-slack tie that A wins on fewer shifts, A works
  // day 5 -> A is whole and D is short 1. The only rescue for D would pull day
  // 3 or 4 from A, leaving A at 2 of 3 with a must-off and balance of its own
  // — a brand-new charge. The chain must decline: A stays whole and
  // uncharged; D keeps the single competition-forced charge.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 3, vacationDays: 5 }),
     mkUser('d', 'D', { requiredShifts: 3, vacationDays: 5 })],
    [day],
    [oMust('a', 1), oMust('a', 2), oMust('d', 5)]
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(5) });
  assert.strictEqual(r.counts['a'], 3, `whole A must keep its full required count, got ${r.counts['a']}`);
  assert.strictEqual(chargedBy(r)['a'], undefined, 'a rescue must never charge a previously-whole donor');
  assert.deepStrictEqual(chargedBy(r), { d: 1 }, `only D's competitive charge remains: ${JSON.stringify(chargedBy(r))}`);
  assert.strictEqual(r.unfilled.length, 0, 'full coverage');
}

// ---- modest protection: the charge REMAINS rather than override a protected day
{
  // 6-day block, one daily slot of a shift worked in runs of exactly 3. A
  // (required 3, balance 9) is must-off days 1-2 and away day 6 -> schedulable
  // only days 3-5. B (required 1) is away days 1-4 and prefers day 6 off; C
  // (required 3) also prefers day 6 off. Each asks once, so neither is heavy —
  // C's claim on day 6 is a protected modest preference (and so is B's).
  //   Greedy: C alone starts a run on days 1-2 and must finish it on day 3,
  //   A works days 4-5, and day 6 goes to B (below required) -> A ends with
  //   2 of 3. Completing A means taking day 3 from C, and C (then 2 of 3) can
  //   only be made whole on day 6, which B already holds on a protected day —
  //   every rescue permutation dead-ends on the protected claim. Per the
  //   ladder (modest preferred-off > charge avoidance) the charge must survive
  //   and C must keep its preferred day off.
  const runOf3: ShiftType = { ...day, minRun: 3, maxRun: 3 };
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 3, vacationDays: 9 }),
     mkUser('b', 'B', { requiredShifts: 1 }),
     mkUser('c', 'C', { requiredShifts: 3 })],
    [runOf3],
    [oMust('a', 1), oMust('a', 2), oPref('b', 6), oPref('c', 6)]
  );
  db.awayTime.push({ id: 'aw-a', userId: 'a', start: O(6), end: O(6) });
  db.awayTime.push({ id: 'aw-b', userId: 'b', start: O(1), end: O(4) });
  assert.strictEqual(
    heavyAskers(db, { startDate: O(1), endDate: O(6), userIds: null }).size, 0,
    'fixture sanity: both askers must be modest'
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(6) });
  assert.deepStrictEqual(
    chargedBy(r), { a: 1 },
    `A's charge must remain rather than override a protected preferred day: ${JSON.stringify(chargedBy(r))}`
  );
  assert.ok(
    !r.assignments.some((x) => x.userId === 'c' && x.date === O(6)),
    "modest C keeps their preferred day off — never consumed for someone else's rescue"
  );
  assert.strictEqual(r.unfilled.length, 0, 'protection never costs coverage');
  assert.ok(
    (r.counts['b'] || 0) >= 1 && (r.counts['c'] || 0) >= 3,
    `no bystander pushed below their requirement: ${JSON.stringify(r.counts)}`
  );
  assert.ok(
    r.warnings.some((w) => w.includes('unresolvable without overriding protected preferred days')),
    `the surviving charge is explained as protection-bound: ${JSON.stringify(r.warnings)}`
  );
}

// Heavy-consumption / determinism fixture: same rescue topology as above but
// with B not asking and C a heavy asker. A (required 3, balance 9) is must-off
// days 1-2 and away day 6; B requires 1; C (required 2) is away days 2-4 and
// prefers day 6 — plus three asks parked on its own away days (2-4), which
// cannot influence the greedy layout but lift C's ask count to 4 vs 0,0:
// threshold 0 + 2*max(0,1) = 2, so C is heavy (yet under computeCaps' 4σ cap
// of 4, so no demotion muddies the claims).
//   Greedy: C covers day 1, B day 2, A wins days 3-4, C day 5 (under minimum),
//   day 6 goes to B (claim 0 beats C's 1.0) -> A short 1 with predicted
//   charge 1. Rescue: A pulls day 5 from C (unprotected), C is left short and
//   backfills from B's day 6 — consumable BECAUSE C is heavy — and B (required
//   1, still holding day 2) stays whole. Result: no charge, C works one of its
//   own (heavy) preferred days, coverage intact.
const mkHeavyRescueDb = () => {
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 3, vacationDays: 9 }),
     mkUser('b', 'B', { requiredShifts: 1 }),
     mkUser('c', 'C', { requiredShifts: 2 })],
    [day],
    [oMust('a', 1), oMust('a', 2), oPref('c', 6), oPref('c', 2), oPref('c', 3), oPref('c', 4)]
  );
  db.awayTime.push({ id: 'aw-a', userId: 'a', start: O(6), end: O(6) });
  db.awayTime.push({ id: 'aw-c', userId: 'c', start: O(2), end: O(4) });
  return db;
};

// ---- heavy consumption: a heavy asker's preferred day IS consumable for a rescue
{
  const db = mkHeavyRescueDb();
  assert.ok(
    heavyAskers(db, { startDate: O(1), endDate: O(6), userIds: null }).has('c'),
    'fixture sanity: C must be a heavy asker'
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(6) });
  assert.deepStrictEqual(chargedBy(r), {}, `the rescue must clear A's charge: ${JSON.stringify(chargedBy(r))}`);
  assert.strictEqual(r.counts['a'], 3, `rescued A reaches full required, got ${r.counts['a']}`);
  assert.ok(
    r.assignments.some((x) => x.userId === 'c' && x.date === O(6)),
    "heavy C is scheduled onto (one of) their preferred days to complete the rescue"
  );
  assert.ok(
    (r.counts['b'] || 0) >= 1 && (r.counts['c'] || 0) >= 2,
    `no chain participant left below their requirement: ${JSON.stringify(r.counts)}`
  );
  assert.strictEqual(r.unfilled.length, 0, 'coverage intact through the chain');
  assert.ok(
    r.warnings.some((w) => w.includes('C was scheduled on ' + O(6))),
    'the consumed preferred day is still surfaced as an override warning'
  );
}

// ---- self-rescue: an at-risk person works their OWN preferred-off day
{
  // 3-day block. A (required 2, balance 10) is must-off day 1 and prefers day
  // 3 off — its only path to 2 shifts runs through its own preferred day. B
  // (required 1) could take day 3 instead, which would leave A short and
  // charged. A's own predicted charge outranks A's own preference: A works
  // days 2 AND 3, uncharged.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 2 }), mkUser('b', 'B', { requiredShifts: 1 })],
    [day],
    [oMust('a', 1), oPref('a', 3)]
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(3) });
  assert.ok(
    r.assignments.some((x) => x.userId === 'a' && x.date === O(3)),
    'A must work its own preferred day rather than be charged'
  );
  assert.strictEqual(r.counts['a'], 2, `A reaches full required, got ${r.counts['a']}`);
  assert.deepStrictEqual(chargedBy(r), {}, 'self-rescue leaves nothing charged');
  assert.ok(
    r.warnings.some((w) => w.includes('A was scheduled on ' + O(3))),
    'the self-overridden preference is still reported'
  );
}

// ---- a must-off day with slack left doesn't cost your preferred-off claim
{
  // 7-day block, one daily slot. A (required 3, balance 10) is must-off day 1
  // and prefers day 2 off; B (required 3) asks for nothing. On day 2 A has 6
  // schedulable days left for 3 shifts — plenty of slack — so A isn't at risk
  // of a charge yet and keeps the claim: B, with no claim, works day 2. A
  // still reaches 3 later in the block, uncharged.
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 3 }), mkUser('b', 'B', { requiredShifts: 3 })],
    [day],
    [oMust('a', 1), oPref('a', 2)]
  );
  const r = generateSchedule(db, { startDate: O(1), endDate: O(7) });
  assert.ok(
    r.assignments.some((x) => x.userId === 'b' && x.date === O(2)),
    `B, with no claim, works A's preferred-off day: ${JSON.stringify(r.assignments)}`
  );
  assert.ok(r.counts['a'] >= 3, `A still reaches required, got ${r.counts['a']}`);
  assert.deepStrictEqual(chargedBy(r), {}, 'nobody is charged');
}

// No-slack fixture: 4-day block, one daily slot. A (required 2) can work only
// days 2-3 (day 1 is the variant's must-off or away day, day 4 away) and
// prefers day 3 off. C (required 2) is away day 2; D (required 1) is away
// days 1-3. On day 3 A has 1 schedulable day for 1 shift still needed: no
// slack. If C takes day 3 instead, repair can't give it back: C is then at
// required, and C's only replacement is D's day 4, which leaves D with nothing.
const mkNoSlackDb = (aDay1: 'must-off' | 'away') => {
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 2 }),
     mkUser('c', 'C', { requiredShifts: 2 }),
     mkUser('d', 'D', { requiredShifts: 1 })],
    [day],
    [oPref('a', 3), ...(aDay1 === 'must-off' ? [oMust('a', 1)] : [])]
  );
  if (aDay1 === 'away') db.awayTime.push({ id: 'aw-a1', userId: 'a', start: O(1), end: O(1) });
  db.awayTime.push({ id: 'aw-a4', userId: 'a', start: O(4), end: O(4) });
  db.awayTime.push({ id: 'aw-c', userId: 'c', start: O(2), end: O(2) });
  db.awayTime.push({ id: 'aw-d', userId: 'd', start: O(1), end: O(3) });
  return db;
};

// ---- no slack left and could be charged: you work your own preferred-off day
{
  // A's day 1 is an unworked must-off day with balance left, so a shortfall
  // would be charged. A works day 3 in the greedy pass and is never charged.
  const r = generateSchedule(mkNoSlackDb('must-off'), { startDate: O(1), endDate: O(4) });
  assert.ok(
    r.assignments.some((x) => x.userId === 'a' && x.date === O(3)),
    `A works its own preferred-off day to save the charge: ${JSON.stringify(r.assignments)}`
  );
  assert.strictEqual(chargedBy(r)['a'], undefined, `A is not charged: ${JSON.stringify(chargedBy(r))}`);
}

// ---- no slack left but nothing to charge: your preferred-off claim stands
{
  // Same, but A's day 1 is away time, not a must-off day: a shortfall would
  // be uncovered, not charged, so A isn't at risk of a charge and keeps the
  // claim. C, with no claim, works day 3.
  const r = generateSchedule(mkNoSlackDb('away'), { startDate: O(1), endDate: O(4) });
  assert.ok(
    r.assignments.some((x) => x.userId === 'c' && x.date === O(3)),
    `C, with no claim, works A's preferred-off day: ${JSON.stringify(r.assignments)}`
  );
  assert.deepStrictEqual(chargedBy(r), {}, 'nothing to charge');
}

// ---- settlement numerics are unchanged by the rework (unavoidable charge)
{
  // Replicates the classic settlement shape (see the June fixtures above):
  // lone A requires 5 across a 5-day block but is must-off 2 of them. Nobody
  // exists to rescue A and only 3 days are workable, so the settled charge is
  // still exactly min(shortfall 2, mustOff 2, balance 10) = 2 — byte-for-byte
  // the same map as before the rework.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5 })], [day], [oMust('a', 2), oMust('a', 3)]);
  const r = generateSchedule(db, { startDate: O(1), endDate: O(5) });
  assert.strictEqual(r.counts['a'], 3, 'A works the other 3 days');
  assert.deepStrictEqual(chargedBy(r), { a: 2 }, `settlement formula untouched: ${JSON.stringify(chargedBy(r))}`);
  assert.ok(!r.warnings.some((w) => w.includes('required shifts')), 'covered shortfall still does not warn');
  // ...and the new diagnostic explains it as structurally unavoidable.
  const w = r.warnings.find((x) => x.includes('charged'));
  assert.ok(w, `a charge diagnostic must accompany the charge: ${JSON.stringify(r.warnings)}`);
  assert.ok(
    w!.includes('2 unavoidable (only 3 schedulable days for 5 required)'),
    `unavoidable part with day counts: ${w}`
  );
  assert.ok(!w!.includes('unresolvable'), `the zero unresolved part is omitted: ${w}`);
}

// ---- determinism: a rescue-triggering fixture generates identically twice
{
  const run = () => generateSchedule(mkHeavyRescueDb(), { startDate: O(1), endDate: O(6) });
  const r1 = run();
  const r2 = run();
  assert.deepStrictEqual(r1.assignments, r2.assignments, 'same inputs -> same assignments');
  assert.deepStrictEqual(chargedBy(r1), chargedBy(r2), 'same inputs -> same charges');
  assert.deepStrictEqual(r1.counts, r2.counts, 'same inputs -> same counts');
  assert.deepStrictEqual(r1.warnings, r2.warnings, 'same inputs -> same warnings');
}

// ===== charge-aware rework: diagnostics (summarizeSchedule) =====

// ---- unavoidable-only: too few schedulable days, no protection wording
{
  // A requires 5 but only days 1, 4, 5 are schedulable (must-off 2-3): the
  // whole 2-day charge is structurally unavoidable, so the warning carries
  // only the unavoidable part — the zero "unresolvable" part is omitted.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 5 })], [day], [oMust('a', 2), oMust('a', 3)]);
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(5), userIds: ['a'],
    assignments: [
      { date: O(1), shiftTypeId: 'day', userId: 'a' },
      { date: O(4), shiftTypeId: 'day', userId: 'a' },
      { date: O(5), shiftTypeId: 'day', userId: 'a' },
    ],
    unfilled: [], vacationCharges: chargesOf("a", 2, O(1)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(w!.includes('charged 2 vacation days:'), `plural "days" for a 2-day charge: ${w}`);
  assert.ok(
    w!.includes('2 unavoidable (only 3 schedulable days for 5 required)'),
    `unavoidable wording with the day math: ${w}`
  );
  assert.ok(!w!.includes('unresolvable'), `no unresolvable part when the charge is fully unavoidable: ${w}`);
}

// ---- unresolved-only: enough schedulable days -> protection wording only
{
  // A requires 3 with 4 schedulable days (only day 1 is must-off), works 2 and
  // is charged 1: the days were there, so nothing is "unavoidable" — the whole
  // charge is reported as unresolvable without overriding protected days.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 3 })], [day], [oMust('a', 1)]);
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(5), userIds: ['a'],
    assignments: [
      { date: O(2), shiftTypeId: 'day', userId: 'a' },
      { date: O(4), shiftTypeId: 'day', userId: 'a' },
    ],
    unfilled: [], vacationCharges: chargesOf("a", 1, O(1)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(
    w!.includes('1 unresolvable without overriding protected preferred days'),
    `unresolved wording: ${w}`
  );
  assert.ok(!w!.includes('unavoidable'), `no unavoidable part when enough days existed: ${w}`);
}

// ---- pluralization: a 1-day charge and a 1-day count use the singular
{
  // A requires 2 with days 1-2 must-off across a 3-day block: 1 schedulable
  // day, charge 1 -> "charged 1 vacation day:" and "only 1 schedulable day".
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 2, vacationDays: 5 })],
    [day],
    [oMust('a', 1), oMust('a', 2)]
  );
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(3), userIds: ['a'],
    assignments: [{ date: O(3), shiftTypeId: 'day', userId: 'a' }],
    unfilled: [], vacationCharges: chargesOf("a", 1, O(1)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(w!.includes('charged 1 vacation day:'), `singular "day" for a 1-day charge: ${w}`);
  assert.ok(w!.includes('only 1 schedulable day for 2 required'), `singular schedulable "day": ${w}`);
}

// ---- schedulable days: an unaffordable must-off day is schedulable
{
  // A has 1 vacation day but 2 must-off days (2-3) in a 5-day block: both are
  // unaffordable, so the generator could have scheduled A on them. All 5 days
  // are schedulable, so a 2-day charge on required 5 isn't "unavoidable".
  const db = mkDb(
    [mkUser('a', 'A', { requiredShifts: 5, vacationDays: 1 })],
    [day],
    [oMust('a', 2), oMust('a', 3)]
  );
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(5), userIds: ['a'],
    assignments: [
      { date: O(1), shiftTypeId: 'day', userId: 'a' },
      { date: O(4), shiftTypeId: 'day', userId: 'a' },
      { date: O(5), shiftTypeId: 'day', userId: 'a' },
    ],
    unfilled: [], vacationCharges: chargesOf('a', 2, O(1)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(!w!.includes('unavoidable'), `unaffordable must-off days count as schedulable: ${w}`);
  assert.ok(w!.includes('2 unresolvable without overriding protected preferred days'), `whole charge unresolved: ${w}`);
}

// ---- schedulable days: days with no shift aren't schedulable
{
  // The only shift is weekly on Mondays; 2026-10-05 is the one Monday in
  // 1-7 Oct. A requires 2 but can only ever work 1 day, so the 1-day charge
  // is unavoidable.
  const mon: ShiftType = { ...inv, id: 'mon', name: 'Monday', staffRequired: 1 };
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 2 })], [mon]);
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(7), userIds: ['a'],
    assignments: [{ date: O(5), shiftTypeId: 'mon', userId: 'a' }],
    unfilled: [], vacationCharges: chargesOf('a', 1, O(5)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(w!.includes('1 unavoidable (only 1 schedulable day for 2 required)'), `no-shift days skipped: ${w}`);
}

// ---- schedulable days: a closed holiday has no shift
{
  // Daily shift over 1-3 Oct, with 2 Oct a non-workable holiday: 2 schedulable
  // days for required 3.
  const db = mkDb([mkUser('a', 'A', { requiredShifts: 3 })], [day]);
  db.holidays = [{ id: 'h', name: 'Closed', workable: false, recurrence: { type: 'one-off', date: O(2) } }];
  const draft: ScheduleDraft = {
    startDate: O(1), endDate: O(3), userIds: ['a'],
    assignments: [
      { date: O(1), shiftTypeId: 'day', userId: 'a' },
      { date: O(3), shiftTypeId: 'day', userId: 'a' },
    ],
    unfilled: [], vacationCharges: chargesOf('a', 1, O(1)),
  };
  const { warnings } = summarizeSchedule(db, draft);
  const w = warnings.find((x) => x.includes('charged'));
  assert.ok(w, `expected a charge diagnostic: ${JSON.stringify(warnings)}`);
  assert.ok(w!.includes('1 unavoidable (only 2 schedulable days for 3 required)'), `closed holiday skipped: ${w}`);
}

// ===== per-day vacation years: a schedule spanning New Year =====
// 28 Dec 2026 - 10 Jan 2027 (14 days), one daily shift, must-off 30 Dec and 3 Jan.
{
  const must = [
    { id: 'm1', userId: 'a', date: '2026-12-30', type: 'vacation' as const },
    { id: 'm2', userId: 'a', date: '2027-01-03', type: 'vacation' as const },
  ];
  const block = { startDate: '2026-12-28', endDate: '2027-01-10' };
  const priorCharges = (dates: string[]) => ({
    id: 'prior', startDate: '2027-02-01', endDate: '2027-02-14', createdAt: '', userIds: ['a'],
    assignments: [], unfilled: [], counts: {}, warnings: [],
    vacationCharges: dates.map((date) => ({ userId: 'a', date, cause: 'shortfall' as const })),
  });

  // ---- a shortfall charges the earliest must-off day, dated on that day
  {
    // B covers the must-off days; A is required 13 and can work only 12 -> shortfall 1.
    const db = mkDb([mkUser('a', 'A', { requiredShifts: 13 }), mkUser('b', 'B')], [day], must);
    const r = generateSchedule(db, block);
    const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
    assert.ok(!aDates.includes('2026-12-30') && !aDates.includes('2027-01-03'), `must-offs honoured: ${aDates}`);
    assert.deepStrictEqual(r.vacationCharges, [{ userId: 'a', date: '2026-12-30', cause: 'shortfall' }],
      'charged on 30 Dec, so it counts toward 2026');
  }
  // ---- a shortfall of 2 charges one day to each year
  {
    const db = mkDb([mkUser('a', 'A', { requiredShifts: 14 }), mkUser('b', 'B')], [day], must);
    const r = generateSchedule(db, block);
    assert.deepStrictEqual(r.vacationCharges, [
      { userId: 'a', date: '2026-12-30', cause: 'shortfall' },
      { userId: 'a', date: '2027-01-03', cause: 'shortfall' },
    ]);
    db.schedules.push({ id: 's', createdAt: '', ...block, ...r } as any);
    assert.strictEqual(yearBalance(db, db.users[0], 2026).balance, 9, '2026: 10 - 1');
    assert.strictEqual(yearBalance(db, db.users[0], 2027).balance, 9, '2027: 10 - 1');
  }
  // ---- affordability is checked per vacation year
  {
    // Allowance 1 a year, plus 1 elected into 2026; 2027's day is already
    // spent. 2027 (0) can't cover 3 Jan, so only that must-off softens and
    // A (alone) works it. 2026 (2) covers 30 Dec, which stays hard: it goes
    // unfilled and its shortfall is charged to 2026.
    const db = mkDb([mkUser('a', 'A', { requiredShifts: 14, vacationDays: 1 })], [day], must);
    db.schedules.push({ ...priorCharges(['2027-02-02']), extraElections: { a: { vacationByYear: { 2026: 1 }, incentive: 0 } } } as any);
    assert.deepStrictEqual([2026, 2027].map((y) => yearBalance(db, db.users[0], y).balance), [2, 0]);
    const r = generateSchedule(db, block);
    const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
    assert.ok(aDates.includes('2027-01-03'), `the unaffordable 2027 must-off is softened and worked: ${aDates}`);
    assert.ok(!aDates.includes('2026-12-30'), `the affordable 2026 must-off stays hard: ${aDates}`);
    assert.deepStrictEqual(r.vacationCharges, [{ userId: 'a', date: '2026-12-30', cause: 'shortfall' }],
      'only the day actually taken off is charged, to 2026');
  }
  {
    // Both years can cover their own must-off day: nothing softens.
    const db = mkDb([mkUser('a', 'A', { requiredShifts: 14, vacationDays: 1 })], [day], must);
    const r = generateSchedule(db, block);
    const aDates = r.assignments.filter((x) => x.userId === 'a').map((x) => x.date);
    assert.ok(!aDates.includes('2026-12-30') && !aDates.includes('2027-01-03'), `must-offs honoured: ${aDates}`);
    assert.strictEqual(r.vacationCharges.length, 2);
  }
}

// ---- open shifts are retried after repair (#96)
{
  // 2026-06-01 is a Monday. Each shift type runs on one weekday only.
  const weekly = (id: string, dayOfWeek: number, allowedRoles: string[], times = ['08:00', '16:00']): ShiftType => ({
    id, name: id, startTime: times[0], endTime: times[1], frequency: 'weekly', dayOfWeek, staffRequired: 1, standby: false, color: '#888888', allowedRoles,
  });
  const noDoubleBooking = (r: { assignments: Assignment[] }) => {
    const seen = new Set<string>();
    for (const x of r.assignments) {
      const k = `${x.userId}|${x.date}`;
      assert.ok(!seen.has(k), `double-booked: ${k}`);
      seen.add(k);
    }
  };
  const holder = (r: { assignments: Assignment[] }, shiftTypeId: string) =>
    r.assignments.find((x) => x.shiftTypeId === shiftTypeId)?.userId;

  // ---- a slot no one could take in the greedy pass is filled once repair frees someone
  {
    // B prefers Mon and Tue off, so A (who has no preference) takes both in
    // the greedy pass and reaches A's 2 required shifts. Only A may work
    // Wednesday's special shift, so it is open after the greedy pass. Repair
    // then moves one shift to B, who is below required, and A takes
    // Wednesday in its place.
    const db = mkDb(
      [
        mkUser('a', 'A', { roles: ['r1', 'r2'], requiredShifts: 2 }),
        mkUser('b', 'B', { roles: ['r1'], requiredShifts: 1 }),
      ],
      [weekly('mon', 1, ['r1']), weekly('tue', 2, ['r1']), weekly('spec', 3, ['r2'])],
      [
        { id: 'p1', userId: 'b', date: '2026-06-01', type: 'preferred' },
        { id: 'p2', userId: 'b', date: '2026-06-02', type: 'preferred' },
      ]
    );
    const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
    assert.deepStrictEqual(r.unfilled, [], `Wednesday is filled after repair: ${JSON.stringify(r.unfilled)}`);
    assert.strictEqual(holder(r, 'spec'), 'a');
    assert.deepStrictEqual(r.counts, { a: 2, b: 1 });
    noDoubleBooking(r);

    // A claim only ranks people: if A, the only one eligible, prefers
    // Wednesday off, A still gets the shift.
    db.timeOff.push({ id: 'p3', userId: 'a', date: '2026-06-03', type: 'preferred' });
    const r2 = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
    assert.deepStrictEqual(r2.unfilled, []);
    assert.strictEqual(holder(r2, 'spec'), 'a');
  }

  // ---- the retry ranks with the greedy comparator: below required first
  {
    // Greedy pass: C takes Monday's night shift (P prefers Monday off) and E
    // takes Monday's other night (F prefers it off). Only C and E may work
    // the day shifts, and the nights block both of them (one shift a day on
    // Monday, 8 h rest before Tuesday 08:00), so both day shifts are open.
    // Repair: single-hop moves E's night to F, freeing E. A rescue chain
    // moves C's night to P, whose shortfall would be charged (must-off day on
    // Wednesday), and C takes Monday's open day shift in its place. Tuesday's
    // day shift is still open, and C (1 of 2 required) and E (0 of 0) are both
    // eligible for it now: C, below required, gets it.
    const night = ['22:00', '06:00'];
    const db = mkDb(
      [
        mkUser('e', 'E', { roles: ['rW', 'rQ'], requiredShifts: 0 }),
        mkUser('c', 'C', { roles: ['rN', 'rQ'], requiredShifts: 2 }),
        mkUser('p', 'P', { roles: ['rN'], requiredShifts: 1 }),
        mkUser('f', 'F', { roles: ['rW'], requiredShifts: 1 }),
      ],
      [
        weekly('n', 1, ['rN'], night), weekly('w', 1, ['rW'], night),
        weekly('q1', 1, ['rQ']), weekly('q2', 2, ['rQ']),
      ],
      [
        { id: 'p1', userId: 'p', date: '2026-06-01', type: 'preferred' },
        { id: 'f1', userId: 'f', date: '2026-06-01', type: 'preferred' },
        { id: 'v1', userId: 'p', date: '2026-06-03', type: 'vacation' },
      ]
    );
    for (const cursor of [0, 1, 2, 3]) {
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
      assert.deepStrictEqual(r.unfilled, [], `cursor ${cursor}: ${JSON.stringify(r.unfilled)}`);
      assert.deepStrictEqual(
        ['n', 'w', 'q1', 'q2'].map((id) => holder(r, id)), ['p', 'f', 'c', 'c'],
        `cursor ${cursor}: C, below required, gets Tuesday before E, at required`
      );
      assert.deepStrictEqual(r.vacationCharges, []);
      noDoubleBooking(r);
    }
  }

  // ---- repair and the retry never take anyone past their required shifts
  {
    // As in the first case, but only A may work Wednesday's and Thursday's
    // special shifts, and both are open after the greedy pass. Repair moves
    // one shift to B and A takes Wednesday in its place: A is back at 2 of 2
    // required, so the retry leaves Thursday open.
    const db = mkDb(
      [
        mkUser('a', 'A', { roles: ['r1', 'r2'], requiredShifts: 2 }),
        mkUser('b', 'B', { roles: ['r1'], requiredShifts: 1 }),
      ],
      [weekly('mon', 1, ['r1']), weekly('tue', 2, ['r1']), weekly('wed', 3, ['r2']), weekly('thu', 4, ['r2'])],
      [
        { id: 'p1', userId: 'b', date: '2026-06-01', type: 'preferred' },
        { id: 'p2', userId: 'b', date: '2026-06-02', type: 'preferred' },
      ]
    );
    const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
    assert.strictEqual(holder(r, 'wed'), 'a');
    assert.deepStrictEqual(r.unfilled, [{ date: '2026-06-04', shiftTypeId: 'thu' }], 'A already has their required shifts');
    assert.deepStrictEqual(r.counts, { a: 2, b: 1 });
    noDoubleBooking(r);
  }
}

// ---- roster overnight share: everyone is steered toward it (#109)
{
  // 2026-06-01 is a Monday. Each shift type runs on one weekday only.
  const weekly = (id: string, dayOfWeek: number, times: string[], extra: Partial<ShiftType> = {}): ShiftType => ({
    id, name: id, startTime: times[0], endTime: times[1], frequency: 'weekly', dayOfWeek, staffRequired: 1, standby: false, color: '#888888', ...extra,
  });
  const DAY = ['08:00', '16:00'];
  const NIGHT = ['22:00', '06:00'];
  const holder = (r: { assignments: Assignment[] }, shiftTypeId: string) =>
    r.assignments.find((x) => x.shiftTypeId === shiftTypeId)?.userId;

  // ---- a day counting slot goes first to whoever is furthest above their overnight target
  {
    // Monday has a night shift and a day shift, one each for A and B. The
    // roster overnight share is 1 of 3. Whoever took Monday night is above
    // their target; whoever took Monday's day shift is below it. Both hold one
    // counting shift and need none, so Wednesday's day shift goes to the
    // night holder, whatever the rotation.
    const monN = weekly('monN', 1, NIGHT), monD = weekly('monD', 1, DAY), wedD = weekly('wedD', 3, DAY);
    for (const shiftTypes of [[monN, monD, wedD], [monD, monN, wedD]]) {
      const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], shiftTypes);
      for (const cursor of [0, 1]) {
        db.meta.rotationCursor = cursor;
        allMin(db, 3); // owes every day: the required-shifts limit doesn't bind
        const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
        assert.strictEqual(holder(r, 'wedD'), holder(r, 'monN'),
          `${shiftTypes[0].id} first, cursor ${cursor}: the night holder takes the day shift`);
      }
    }
  }

  // ---- an overnight slot goes first to whoever is furthest below their overnight target
  {
    // Only A may work the Monday and Tuesday day shifts, so A holds 2 counting
    // shifts, none overnight; B holds none. The roster overnight share is 1 of
    // 3, so A is 2/3 of a shift below target and B is on it: Thursday night
    // (after A's rest day) goes to A, though B holds fewer shifts.
    const db = mkDb(
      [mkUser('a', 'A', { roles: ['rD', 'rN'] }), mkUser('b', 'B', { roles: ['rN'] })],
      [weekly('monD', 1, DAY, { allowedRoles: ['rD'] }), weekly('tueD', 2, DAY, { allowedRoles: ['rD'] }),
        weekly('thuN', 4, NIGHT, { allowedRoles: ['rN'] })]
    );
    allMin(db, 4); // owes every day: the required-shifts limit doesn't bind
    for (const cursor of [0, 1]) {
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-04' });
      assert.strictEqual(holder(r, 'thuN'), 'a', `cursor ${cursor}: A, furthest below target, takes the night`);
    }
  }

  // ---- with a 70% roster overnight share, everyone otherwise equal ends up near 70% overnight
  {
    // Each day has 7 night seats and 3 day seats; 15 people over two weeks.
    const night7: ShiftType = { ...night, staffRequired: 7 };
    const day3: ShiftType = { ...day, staffRequired: 3 };
    const people = Array.from({ length: 15 }, (_, i) => mkUser(`p${i}`, `P${i}`, { requiredShifts: 14 }));
    const r = generateSchedule(mkDb(people, [night7, day3]), { startDate: '2026-06-01', endDate: '2026-06-14' });
    assert.deepStrictEqual(r.unfilled, []);
    for (const u of people) {
      const mine = r.assignments.filter((x) => x.userId === u.id);
      const nights = mine.filter((x) => x.shiftTypeId === 'night').length;
      assert.ok(Math.abs(nights - 0.7 * mine.length) <= 1,
        `${u.id}: ${nights} of ${mine.length} overnight, within a shift of 70%`);
    }
  }

  // ---- standby slots skip the overnight-share tier
  {
    // As in the day-slot case, but Wednesday's shift is standby: the night
    // holder doesn't always get it.
    const monN = weekly('monN', 1, NIGHT), monD = weekly('monD', 1, DAY);
    const wedS = weekly('wedS', 3, DAY, { standby: true });
    const nightHolderGotIt = new Set<boolean>();
    for (const shiftTypes of [[monN, monD, wedS], [monD, monN, wedS]]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], shiftTypes), 3);
      for (const cursor of [0, 1]) {
        db.meta.rotationCursor = cursor;
        const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
        nightHolderGotIt.add(holder(r, 'wedS') === holder(r, 'monN'));
      }
    }
    assert.deepStrictEqual([...nightHolderGotIt].sort(), [false, true], 'the rotation decides the standby slot');
  }

  // ---- runs aren't split to meet a target
  {
    // Nights run 3 in a row. Whoever starts Monday night is above target from
    // then on, and the other person (on days) is below it, yet the run holder
    // keeps the nights until the run reaches its minimum.
    const nightRun: ShiftType = { ...night, minRun: 3, maxRun: 3 };
    for (const cursor of [0, 1]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [nightRun, day]), 3);
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
      const nightHolders = new Set(r.assignments.filter((x) => x.shiftTypeId === 'night').map((x) => x.userId));
      assert.strictEqual(nightHolders.size, 1, `cursor ${cursor}: one person holds the run`);
    }
  }

  // ---- the consecutive-night limit still blocks, however far below target
  {
    // As in the overnight-slot case, with nights on Thursday and Friday: A is
    // below target but may work only one night in a row, so Friday goes to B.
    const db = mkDb(
      [mkUser('a', 'A', { roles: ['rD', 'rN'], maxConsecutiveNights: 1 }), mkUser('b', 'B', { roles: ['rN'] })],
      [weekly('monD', 1, DAY, { allowedRoles: ['rD'] }), weekly('tueD', 2, DAY, { allowedRoles: ['rD'] }),
        weekly('thuN', 4, NIGHT, { allowedRoles: ['rN'] }), weekly('friN', 5, NIGHT, { allowedRoles: ['rN'] })]
    );
    allMin(db, 5); // owes every day: the required-shifts limit doesn't bind
    const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-05' });
    assert.strictEqual(holder(r, 'thuN'), 'a');
    assert.strictEqual(holder(r, 'friN'), 'b', 'the limit blocks A');
  }

  // ---- the summary reports each person's overnight share and target
  {
    // Three days, each with a night, a day and a standby night seat;
    // contractors hold two of the day seats. Counting seats: 3 overnight of 4,
    // so the target is 75%. A holds a night, a day and a standby night: the
    // standby shift is left out, so A's share is 1 of 2.
    const standbyNight: ShiftType = { ...night, id: 'sbN', name: 'Standby night', standby: true };
    const db = mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [night, day, standbyNight]);
    const draft: ScheduleDraft = {
      startDate: '2026-06-01', endDate: '2026-06-03', userIds: ['a', 'b'],
      contractorShifts: [
        { date: '2026-06-01', shiftTypeId: 'day', label: null },
        { date: '2026-06-02', shiftTypeId: 'day', label: null },
      ],
      assignments: [
        { date: '2026-06-01', shiftTypeId: 'night', userId: 'a' },
        { date: '2026-06-02', shiftTypeId: 'sbN', userId: 'a' },
        { date: '2026-06-03', shiftTypeId: 'day', userId: 'a' },
        { date: '2026-06-02', shiftTypeId: 'night', userId: 'b' },
        { date: '2026-06-03', shiftTypeId: 'night', userId: 'b' },
      ],
      unfilled: [],
    };
    const { overnightShares, warnings } = summarizeSchedule(db, draft);
    assert.deepStrictEqual(overnightShares, {
      a: { overnight: 1, counting: 2, share: 0.5, target: 0.75 },
      b: { overnight: 2, counting: 2, share: 1, target: 0.75 },
    });
    assert.ok(!warnings.some((w) => /overnight/i.test(w)), `no overnight warning: ${JSON.stringify(warnings)}`);

    // The build reports the same summary.
    const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03', contractorShifts: draft.contractorShifts });
    for (const uid of ['a', 'b']) assert.strictEqual(r.overnightShares[uid].target, 0.75);
  }
}

// ---- overnight preferences shape each person's overnight target (#110)
{
  const nightsOf = (r: { assignments: Assignment[] }, uid: string) =>
    r.assignments.filter((x) => x.userId === uid && x.shiftTypeId === 'night').length;

  // ---- a 90% asker gets more overnight shifts than a No preference coworker, a 10% asker fewer
  {
    // Each day has 2 night seats and 3 day seats (a 40% roster overnight
    // share); 8 people over two weeks, so everyone has days off to move
    // between nights and days.
    const night2: ShiftType = { ...night, staffRequired: 2 };
    const day3: ShiftType = { ...day, staffRequired: 3 };
    const people = [
      mkUser('hi', 'High', { overnightPreference: 90 }),
      ...['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map((id) => mkUser(id, id)),
      mkUser('lo', 'Low', { overnightPreference: 10 }),
    ];
    const none = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
    for (const cursor of [0, 1, 2, 3]) {
      const db = mkDb(people, [night2, day3]);
      db.meta.rotationCursor = cursor;
      allMin(db, 14); // owes every day: the required-shifts limit doesn't bind
      const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-14' });
      assert.deepStrictEqual(r.unfilled, []);
      const noneMax = Math.max(...none.map((u) => nightsOf(r, u)));
      const noneMin = Math.min(...none.map((u) => nightsOf(r, u)));
      assert.ok(nightsOf(r, 'hi') > noneMax, `cursor ${cursor}: the 90% asker has ${nightsOf(r, 'hi')} nights, No preference up to ${noneMax}`);
      assert.ok(nightsOf(r, 'lo') < noneMin, `cursor ${cursor}: the 10% asker has ${nightsOf(r, 'lo')} nights, No preference at least ${noneMin}`);
      assert.ok(r.overnightShares.hi.target > r.overnightShares.n1.target, 'the summary reports the targets');
      assert.ok(r.overnightShares.lo.target < r.overnightShares.n1.target);
    }
  }
}

// ---- pacing: open shifts are spread across the block (#159)
{
  const block = { startDate: '2026-06-01', endDate: '2026-06-30' };
  const openDates = (r: { unfilled: { date: string }[] }) => r.unfilled.map((s) => s.date).sort();
  // The block's dates in thirds, for checking open shifts aren't all in one.
  const thirds = [['2026-06-01', '2026-06-10'], ['2026-06-11', '2026-06-20'], ['2026-06-21', '2026-06-30']];
  const inEachThird = (dates: string[]) => thirds.every(([from, to]) => dates.some((d) => d >= from && d <= to));

  // ---- more seats than required shifts: the open shifts aren't all left at the end
  {
    // 30 day seats, 3 people owing 6 each: 12 seats will be open. Filled day
    // by day without pacing, everyone would have their 6 by June 18 and every
    // seat from June 19 on would be open.
    for (const cursor of [0, 1, 2]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')], [day]), 6);
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, block);
      const open = openDates(r);
      assert.strictEqual(open.length, 12, `cursor ${cursor}: ${open}`);
      assert.ok(inEachThird(open), `cursor ${cursor}: open shifts spread across the block: ${open}`);
      assert.deepStrictEqual(r.counts, { a: 6, b: 6, c: 6 }, `cursor ${cursor}: everyone still has their required shifts`);
    }
  }

  // ---- a long maximum run doesn't let people get far ahead of their pace
  {
    // As above, but day shifts may run up to 5 days. People are kept within
    // one shift of their pace whatever the run limits, so the 12 open shifts
    // aren't piled into the end of the block: at least a third of them fall
    // before its last third. (Let people run 5 ahead and all 12 fall from
    // June 19 on.)
    const day5: ShiftType = { ...day, maxRun: 5 };
    for (const cursor of [0, 1, 2]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C')], [day5]), 6);
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, block);
      const open = openDates(r);
      assert.strictEqual(open.length, 12, `cursor ${cursor}: ${open}`);
      const early = open.filter((d) => d < '2026-06-21').length;
      assert.ok(early >= 4, `cursor ${cursor}: at least a third of the open shifts fall before the last third: ${open}`);
      assert.deepStrictEqual(r.counts, { a: 6, b: 6, c: 6 }, `cursor ${cursor}`);
    }
  }

  // ---- pacing reads required shifts as the capacity check does: lowered to schedulable days
  {
    // 30 day seats. A, B and C owe 6 each; D owes 12 but is away until June
    // 25, so D can work only 5 (June 26-30). Required shifts add up to 30,
    // but the capacity check counts 23: 7 seats are left open, so the block
    // is paced. Unpaced, A, B and C would have their 6 by June 18 and every
    // open shift would fall in June 19-25.
    for (const cursor of [0, 1, 2]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B'), mkUser('c', 'C'), mkUser('d', 'D', { requiredShifts: 12 })], [day]), 6);
      db.awayTime = [{ id: 'aw', userId: 'd', start: '2026-06-01', end: '2026-06-25' }];
      db.meta.rotationCursor = cursor;
      const capacity = scheduleCapacity(db, { ...block, shiftTypeIds: ['day'], personValues: Object.fromEntries(db.users.map((u) => [u.id, { requiredShifts: u.requiredShifts ?? null }])) });
      assert.strictEqual(seatsLeftOpen(capacity), 7);
      const r = generateSchedule(db, block);
      const open = openDates(r);
      assert.strictEqual(open.length, 7, `cursor ${cursor}: ${open}`);
      assert.ok(open.some((d) => d <= '2026-06-10'), `cursor ${cursor}: paced, some open shifts fall early in the block: ${open}`);
      assert.deepStrictEqual(r.counts, { a: 6, b: 6, c: 6, d: 5 }, `cursor ${cursor}`);
    }
  }

  // ---- pacing never cuts a run below its minimum
  {
    // Day shifts run in 3s. 30 seats, 2 people owing 10 each. Every run
    // someone works is at least 3 days long, except where their required
    // shifts run out.
    const day3: ShiftType = { ...day, minRun: 3, maxRun: 3 };
    for (const cursor of [0, 1]) {
      const db = allMin(mkDb([mkUser('a', 'A'), mkUser('b', 'B')], [day3]), 10);
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, block);
      for (const uid of ['a', 'b']) {
        const dates = r.assignments.filter((x) => x.userId === uid).map((x) => x.date).sort();
        const runs: number[] = [];
        dates.forEach((d, i) => {
          if (i > 0 && addDaysLocal(dates[i - 1], 1) === d) runs[runs.length - 1]++;
          else runs.push(1);
        });
        assert.ok(runs.slice(0, -1).every((n) => n >= 3), `cursor ${cursor}: ${uid}'s runs ${runs} (${dates})`);
      }
      assert.deepStrictEqual(r.counts, { a: 10, b: 10 }, `cursor ${cursor}`);
    }
  }

  // ---- no more seats than required shifts: nothing is paced
  {
    // 8 day seats and 8 required shifts. B prefers June 1-4 off, so A works
    // all four; paced, A would have to leave one of them to B.
    const db = mkDb(
      [mkUser('a', 'A', { requiredShifts: 4 }), mkUser('b', 'B', { requiredShifts: 4 })], [day],
      ['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04'].map((date, i): TimeOff =>
        ({ id: `p${i}`, userId: 'b', date, type: 'preferred' }))
    );
    const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-08' });
    const holders = r.assignments.slice().sort((x, y) => x.date.localeCompare(y.date)).map((x) => x.userId).join('');
    assert.strictEqual(holders, 'aaaabbbb');
    assert.deepStrictEqual(r.unfilled, []);
  }

  // ---- repair and the retry ignore pacing: people still reach their required shifts
  {
    // Two weeks. Only A may work the daily General shift; A and B may both
    // work the special shifts on Mondays, Tuesdays and Wednesdays. B owes 5
    // of those 6 seats, and the greedy pass leaves B short. Repair moves a
    // special shift to B and gives A an open General shift in its place, early
    // in the block, where A's pace would have held A back.
    const mkType = (id: string, extra: Partial<ShiftType>): ShiftType => ({
      id, name: id, startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', ...extra,
    });
    const types = [
      mkType('gen', { allowedRoles: ['r1'] }),
      ...[1, 2, 3].map((dayOfWeek) => mkType(`x${dayOfWeek}`, { frequency: 'weekly', dayOfWeek, allowedRoles: ['r2'] })),
    ];
    for (const cursor of [0, 1, 2]) {
      const db = mkDb([
        mkUser('a', 'A', { roles: ['r1', 'r2'], requiredShifts: 10 }),
        mkUser('b', 'B', { roles: ['r2'], requiredShifts: 5 }),
      ], types);
      db.meta.rotationCursor = cursor;
      const r = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-14' });
      assert.deepStrictEqual(r.counts, { a: 10, b: 5 }, `cursor ${cursor}`);
      assert.deepStrictEqual(r.vacationCharges, []);
    }
  }

  // ---- must-off days late in the block don't hold someone back early in it
  {
    // A owes 10 shifts and has must-off days for the second half of June, so
    // A has 15 days to work them in. A is paced over those 15 days: A works
    // the first half of June exactly as in a block that ends on June 15.
    const mustOff = Array.from({ length: 15 }, (_, i): TimeOff =>
      ({ id: `v${i}`, userId: 'a', date: `2026-06-${16 + i}`, type: 'vacation' }));
    const a = () => mkUser('a', 'A', { requiredShifts: 10, vacationDays: 20 });
    const whole = generateSchedule(mkDb([a()], [day], mustOff), block);
    const half = generateSchedule(mkDb([a()], [day]), { startDate: '2026-06-01', endDate: '2026-06-15' });
    const worked = (r: { assignments: Assignment[] }) => r.assignments.map((x) => x.date).sort();
    assert.deepStrictEqual(worked(whole), worked(half));
    assert.strictEqual(whole.counts.a, 10);
    assert.deepStrictEqual(whole.vacationCharges, []);
  }
}

console.log('All scheduler tests passed.');
