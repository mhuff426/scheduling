// What the agent is told about a block (#124): the generator's own figures,
// and the per-run opaque ids people appear under.
// tsx server/agentBrief.test.ts
import assert from 'assert';
import { agentFigures } from './agentBrief.js';
import { opaqueIds } from './opaqueIds.js';
import { startAgentPass } from './agentPass.js';
import { draftContextOf } from './agentPass.js';
import { DEMOTED_CLAIM, STRONG_CLAIM } from './scheduler.js';
import { usualValues } from '../shared/settlement.js';
import type { CommandContext, Outcome } from './outcome.js';
import type { Db, ShiftType, User } from '../shared/types.js';
import type { SchedulingAgent } from './agent.js';

// The agent a stored API key allows: a start needs one; these tests drive runs with runAgentPass.
const withKey: SchedulingAgent = { run: async () => {} };

const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', minRun: 2, maxRun: 4 };
const night: ShiftType = { id: 'night', name: 'Night', startTime: '20:00', endTime: '08:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888', allowedRoles: ['role-nights'] };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 6, ...extra,
});

function mkDb(): Db {
  return {
    users: [
      mkUser('admin', 'Ada', { roles: ['role-admin'] }),
      mkUser('a', 'Ann', { roles: ['role-employee', 'role-nights'], requiredShifts: 8, overnightPreference: 100, maxConsecutiveNights: 3 }),
      mkUser('b', 'Ben', { vacationDays: 1 }),
      mkUser('c', 'Cy', { overnightPreference: 0 }),
    ],
    roles: [], shiftTypes: [day, night], settings: { maxVacationPerDay: 2, cadence, holidaysRequiredPerYear: 1 },
    timeOff: [
      // Ann's preferred days; Ben's two must-offs outrun his one-day balance.
      { id: 't1', userId: 'a', date: '2050-01-16', type: 'preferred' },
      { id: 't2', userId: 'b', date: '2050-01-17', type: 'vacation' },
      { id: 't3', userId: 'b', date: '2050-01-18', type: 'vacation' },
      { id: 't4', userId: 'c', date: '2050-01-20', type: 'vacation' },
    ],
    schedules: [], trades: [], notifications: [],
    awayTime: [{ id: 'aw', userId: 'c', start: '2050-01-27', end: '2050-02-02', label: 'Jury duty', memo: 'Court summons' }],
    holidays: [{ id: 'h', name: 'Founders Day', workable: true, recurrence: { type: 'yearly', month: 1, day: 22 } }],
    meta: { rotationCursor: 0 }, agentRuns: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
function started() {
  const db = mkDb();
  const people = db.users.filter((u) => u.id !== 'admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day', 'night'], people }, withKey));
  return { db, run };
}

// ---- the figures: the generator's own, per person and for the block ----
{
  const { db, run } = started();
  const f = agentFigures(draftContextOf(db, run));
  assert.deepStrictEqual(f.block, { startDate: '2050-01-15', endDate: '2050-01-28' });
  assert.deepStrictEqual(f.shiftTypes.map((s) => [s.id, s.overnight, s.countsTowardRequired, s.minRun, s.maxRun]), [
    ['day', false, true, 2, 4], ['night', true, true, 1, null],
  ]);
  assert.deepStrictEqual(f.holidays, { workable: ['2050-01-22'], requiredPerYear: 1 });
  assert.deepStrictEqual(f.people.map((p) => p.id), ['a', 'b', 'c'], 'only the people on the schedule');

  const [ann, ben, cy] = f.people;
  assert.strictEqual(ann.requiredShifts, 8);
  assert.strictEqual(ben.requiredShifts, 6);
  // Required shifts are the one limit: the brief carries no maximum.
  assert.ok(!('shiftMaximum' in ann), 'no shift maximum');
  assert.strictEqual(ann.maxConsecutiveNights, 3);
  assert.deepStrictEqual(ann.shiftTypes, ['day', 'night']);
  assert.deepStrictEqual(ben.shiftTypes, ['day'], 'nights need the role');
  assert.deepStrictEqual(ann.preferredOff, [{ date: '2050-01-16', claim: 1, overCap: false }]);
  assert.strictEqual(ann.preferenceStanding, 1);
  assert.strictEqual(ann.heavyAsker, false);
  assert.deepStrictEqual(ben.mustOff, [{ date: '2050-01-17', affordable: false, claim: STRONG_CLAIM }, { date: '2050-01-18', affordable: false, claim: STRONG_CLAIM }]);
  assert.deepStrictEqual(cy.mustOff, [{ date: '2050-01-20', affordable: true, claim: null }]);
  assert.deepStrictEqual(cy.away, ['2050-01-27', '2050-01-28'], 'away days inside the block, dates only');
  assert.ok(ann.overnightTarget > cy.overnightTarget, 'Ann wants more nights');
  assert.strictEqual(ann.holidaysWorkedThisYear, 0);
  assert.deepStrictEqual(ben.vacationBalances, { 2050: 1 });

  const text = JSON.stringify(f);
  for (const secret of ['Jury duty', 'Court summons', 'Ann', 'Ben', 'Founders Day'])
    assert.ok(!text.includes(secret), `no ${secret} in the figures`);
}

// ---- outside shifts: their times in busy for the block and one day either side, never the type ----
{
  const db = mkDb();
  db.outsideShiftTypes = [
    { id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] },
    { id: 'ost-float', name: 'Float Floor 4', startTime: '07:00', endTime: '15:00', allowedRoles: [] },
  ];
  // The block is 2050-01-15..28. Ann works ER nights either side of it and
  // inside it; Cy floats once. The 13th and the 30th are too far out.
  db.outsideShifts = [
    { id: 'os1', userId: 'a', date: '2050-01-13', outsideShiftTypeId: 'ost-er' },
    { id: 'os2', userId: 'a', date: '2050-01-14', outsideShiftTypeId: 'ost-er' },
    { id: 'os3', userId: 'a', date: '2050-01-21', outsideShiftTypeId: 'ost-er' },
    { id: 'os4', userId: 'a', date: '2050-01-29', outsideShiftTypeId: 'ost-er' },
    { id: 'os5', userId: 'a', date: '2050-01-30', outsideShiftTypeId: 'ost-er' },
    { id: 'os6', userId: 'c', date: '2050-01-19', outsideShiftTypeId: 'ost-float' },
  ];
  const people = db.users.filter((u) => u.id !== 'admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day', 'night'], people }, withKey));
  const f = agentFigures(draftContextOf(db, run));
  const [ann, ben, cy] = f.people;
  assert.deepStrictEqual(ann.busy, [
    { date: '2050-01-14', start: '19:00', end: '07:00' },
    { date: '2050-01-21', start: '19:00', end: '07:00' },
    { date: '2050-01-29', start: '19:00', end: '07:00' },
  ]);
  assert.deepStrictEqual(ben.busy, [], 'no outside shifts');
  assert.deepStrictEqual(cy.busy, [{ date: '2050-01-19', start: '07:00', end: '15:00' }]);

  const text = JSON.stringify(f);
  for (const secret of ['ER Night', 'Float Floor 4', 'ost-er', 'ost-float', 'os2'])
    assert.ok(!text.includes(secret), `no ${secret} in the figures`);
}

// ---- an over-cap ask keeps a demoted claim ----
{
  const db = mkDb();
  // Cy asks for a dozen days; the others ask for none or one.
  for (let d = 15; d <= 26; d++) db.timeOff.push({ id: `p${d}`, userId: 'c', date: `2050-01-${d}`, type: 'preferred' });
  db.timeOff = db.timeOff.filter((t) => t.id !== 't4');
  const people = db.users.filter((u) => u.id !== 'admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day', 'night'], people }, withKey));
  const cy = agentFigures(draftContextOf(db, run)).people.find((p) => p.id === 'c')!;
  assert.ok(cy.preferredOff.some((p) => p.overCap && p.claim === DEMOTED_CLAIM), JSON.stringify(cy.preferredOff));
  assert.ok(cy.preferredOff.some((p) => !p.overCap && p.claim === 1));
  assert.strictEqual(cy.heavyAsker, true);
}

// ---- opaque ids: one per person, per run, both ways, with nothing of the user id in them ----
{
  const users = [{ id: 'u-bea', name: 'Bea' }, { id: 'u-cy', name: 'Cy' }];
  const ids = opaqueIds(users);
  const bea = ids.of('u-bea');
  assert.match(bea, /^P\d+$/);
  assert.notStrictEqual(bea, ids.of('u-cy'));
  assert.strictEqual(ids.userOf(bea), 'u-bea');
  assert.strictEqual(ids.userOf('P999999'), undefined);
  assert.strictEqual(ids.userOf('u-bea'), undefined, 'a user id is not an opaque id');
  assert.strictEqual(ids.toNames(`Swapped ${bea} and ${ids.of('u-cy')}; ${bea} asked.`), 'Swapped Bea and Cy; Bea asked.');
  // Another run hands out other ids (random, so compare a few runs).
  const seen = new Set(Array.from({ length: 5 }, () => opaqueIds(users).of('u-bea')));
  assert.ok(seen.size > 1, 'ids differ between runs');
}

console.log('agentBrief tests passed');
