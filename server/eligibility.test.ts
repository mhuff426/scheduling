// Smoke test: tsx server/eligibility.test.ts
import assert from 'assert';
import {
  checkEligibility, restOk, GENERATOR_POLICY, ADMIN_REASSIGN_POLICY, TRADE_POLICY, scheduleHeldShifts, indexedHeldShifts, scheduleEligibility, needsConfirmation, parseConfirmedWarnings,
} from './eligibility.js';
import { outsideShiftFacts } from '../shared/dayFacts.js';
import type { EligibilityPolicy, HeldShifts } from './eligibility.js';
import type { DayFacts } from '../shared/dayFacts.js';
import type { Assignment, Db, Schedule, ShiftType, User, VacationCharge } from '../shared/types.js';

const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mgr: ShiftType = { ...day, id: 'mgr', name: 'Manager', allowedRoles: ['role-mgr'] };
const shiftTypes: Record<string, ShiftType> = { day, mgr };

// Ben owes enough shifts that the generator's required-shifts limit only
// comes into play where a case sets it.
const mkUser = (extra: Partial<User> = {}): User => ({
  id: 'b', name: 'Ben', roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 20, ...extra,
});
const A = (userId: string, date: string, shiftTypeId: string): Assignment => ({ userId, date, shiftTypeId });
const noFacts: DayFacts = { mustOff: () => null, isAway: () => false, ...outsideShiftFacts([]) };

const POLICIES: [string, EligibilityPolicy][] = [
  ['generator', GENERATOR_POLICY], ['admin reassign', ADMIN_REASSIGN_POLICY], ['trade', TRADE_POLICY],
];

function check({
  person = mkUser(), date = '2099-01-10', shiftType = day, assignments = [] as Assignment[],
  facts = noFacts, policy = TRADE_POLICY as EligibilityPolicy, held = undefined as HeldShifts | undefined,
  types = shiftTypes,
} = {}) {
  return checkEligibility({
    person, date, shiftType, shiftTypes: types, facts, policy,
    held: held ?? scheduleHeldShifts(assignments, person.id, types),
  });
}

// ---- role: a person without an allowed role is blocked, under every policy ----
for (const [name, policy] of POLICIES) {
  const r = check({ shiftType: mgr, policy });
  assert.deepStrictEqual(r, { eligible: false, reason: "Ben doesn't have a role allowed for that shift." }, name);
}

// ---- an allowed role (or an unrestricted shift) is eligible with no warnings ----
for (const [name, policy] of POLICIES) {
  assert.deepStrictEqual(check({ policy }), { eligible: true, warnings: [] }, name);
  assert.deepStrictEqual(check({ policy, shiftType: mgr, person: mkUser({ roles: ['role-mgr'] }) }), { eligible: true, warnings: [] }, name);
}

// ---- must-off days: the generator and admin reassign block an affordable one
// and may schedule over an unaffordable one, with no warning; trades warn the
// person taking the shift about either, naming the day ----
const mustOffOn = (affordable: boolean): DayFacts => ({
  ...noFacts, mustOff: (d) => (d === '2099-01-10' ? { affordable } : null),
});
// Blocked or warned, the must-off day is worded the same way.
const mustOffBlocks = (date: string) => ({ eligible: false, reason: `${date} is one of Ben's must-off days.` });
for (const [name, policy] of [['generator', GENERATOR_POLICY], ['admin reassign', ADMIN_REASSIGN_POLICY]] as const) {
  assert.deepStrictEqual(check({ policy, facts: mustOffOn(true) }), mustOffBlocks('2099-01-10'), `${name}: affordable must-off blocks`);
}
for (const [name, policy] of POLICIES) {
  assert.deepStrictEqual(check({ policy, facts: mustOffOn(true), date: '2099-01-11' }), { eligible: true, warnings: [] }, `${name}: other days are fine`);
}
assert.deepStrictEqual(check({ policy: GENERATOR_POLICY, facts: mustOffOn(false) }), { eligible: true, warnings: [] }, 'generator: unaffordable must-off allowed');
assert.deepStrictEqual(
  check({ policy: ADMIN_REASSIGN_POLICY, facts: mustOffOn(false) }),
  { eligible: true, warnings: [{ kind: 'must-off day', message: "2099-01-10 is one of Ben's must-off days." }] },
  'admin: unaffordable must-off warns the admin'
);
for (const affordable of [true, false]) {
  assert.deepStrictEqual(
    check({ policy: TRADE_POLICY, facts: mustOffOn(affordable) }),
    { eligible: true, warnings: [{ kind: 'must-off day', message: "2099-01-10 is one of Ben's must-off days." }] },
    `trade: ${affordable ? 'affordable' : 'unaffordable'} must-off warns`
  );
}
// A must-off warning doesn't hide a hard rule that also breaks.
assert.deepStrictEqual(
  check({ policy: TRADE_POLICY, facts: { ...mustOffOn(true), isAway: () => true } }),
  { eligible: false, reason: 'Ben is on away time that day.' }, 'trade: hard rule still blocks on a must-off day'
);

// ---- started: the start date itself is workable, the day before isn't ----
for (const [name, policy] of POLICIES) {
  const person = mkUser({ startDate: '2099-01-10' });
  assert.deepStrictEqual(check({ policy, person, date: '2099-01-09' }), { eligible: false, reason: "Ben hasn't started yet (starts 2099-01-10)." }, name);
  assert.strictEqual(check({ policy, person, date: '2099-01-10' }).eligible, true, name);
}

// ---- away time blocks ----
for (const [name, policy] of POLICIES) {
  const facts: DayFacts = { ...noFacts, isAway: (d) => d === '2099-01-10' };
  assert.deepStrictEqual(check({ policy, facts }), { eligible: false, reason: 'Ben is on away time that day.' }, name);
  assert.strictEqual(check({ policy, facts, date: '2099-01-11' }).eligible, true, name);
}

// ---- one shift a day, and 8 hours of rest, judged on the shifts held ----
const night: ShiftType = { ...day, id: 'night', name: 'Night', startTime: '22:00', endTime: '06:00' };
const eve: ShiftType = { ...day, id: 'eve', name: 'Evening', startTime: '17:00', endTime: '21:00' };
shiftTypes.night = night;
shiftTypes.eve = eve;
for (const [name, policy] of POLICIES) {
  assert.deepStrictEqual(
    check({ policy, shiftType: eve, assignments: [A('b', '2099-01-10', 'day')] }),
    { eligible: false, reason: 'Ben already works a shift that day.' }, name
  );
  // Night on the 9th ends 06:00 on the 10th: a 08:00 day shift leaves 2h.
  assert.deepStrictEqual(
    check({ policy, assignments: [A('b', '2099-01-09', 'night')] }),
    { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' }, name
  );
  // Someone else's shifts don't count.
  assert.strictEqual(check({ policy, assignments: [A('a', '2099-01-10', 'day'), A('a', '2099-01-09', 'night')] }).eligible, true, name);
}

// ---- standby shifts waive rest (ADR 0011): next to a standby shift the only
// rule is that no shift starts while the person is on standby. One shift a
// day still applies, and two counting shifts still need 8 hours of rest ----
{
  const backup: ShiftType = { ...day, id: 'backup', name: 'Backup', startTime: '00:00', endTime: '23:59', standby: true };
  const accNight: ShiftType = { ...day, id: 'accNight', name: 'Acc Night', startTime: '19:00', endTime: '07:00' };
  const accDay: ShiftType = { ...day, id: 'accDay', name: 'Acc Day', startTime: '07:00', endTime: '19:00' };
  const accShort: ShiftType = { ...day, id: 'accShort', name: 'ACC Short', startTime: '10:00', endTime: '22:00' };
  // A standby shift that runs overnight, so a shift the next date can start during it.
  const onCall: ShiftType = { ...day, id: 'onCall', name: 'On Call', startTime: '18:00', endTime: '08:00', standby: true };
  // Kept to this block: later cases see only the shared shift types.
  const types: Record<string, ShiftType> = { ...shiftTypes, backup, accNight, accDay, accShort, onCall };
  for (const [name, policy] of POLICIES) {
    // On Call on the 1st runs to 08:00 on the 2nd: an Acc Day at 07:00 starts during it.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: accDay, assignments: [A('b', '2099-03-01', 'onCall')] }),
      { eligible: false, reason: 'That shift would start while Ben is on their On Call standby shift.' }, `${name}: starts during standby`
    );
    // The other way round: On Call on the 1st would contain the start of a held Acc Day.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-01', shiftType: onCall, assignments: [A('b', '2099-03-02', 'accDay')] }),
      { eligible: false, reason: "Ben's Acc Day shift would start during that On Call standby shift." }, `${name}: standby contains a held start`
    );
    // The night started before standby, so it may run into it, whichever is held.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: backup, assignments: [A('b', '2099-03-01', 'accNight')] }),
      { eligible: true, warnings: [] }, `${name}: Backup after an Acc Night`
    );
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-01', shiftType: accNight, assignments: [A('b', '2099-03-02', 'backup')] }),
      { eligible: true, warnings: [] }, `${name}: Acc Night before a Backup`
    );
    // A day shift may start the morning after standby, with no rest between.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-03', shiftType: accDay, assignments: [A('b', '2099-03-02', 'backup')] }),
      { eligible: true, warnings: [] }, `${name}: Acc Day after a Backup`
    );
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: backup, assignments: [A('b', '2099-03-03', 'accDay')] }),
      { eligible: true, warnings: [] }, `${name}: Backup before an Acc Day`
    );
    // ACC Short ends 22:00 the day before, two hours before Backup starts.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-01', shiftType: accShort, assignments: [A('b', '2099-03-02', 'backup')] }),
      { eligible: true, warnings: [] }, `${name}: ACC Short before a Backup`
    );
    // One shift a day still applies to standby.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: accNight, assignments: [A('b', '2099-03-02', 'backup')] }),
      { eligible: false, reason: 'Ben already works a shift that day.' }, `${name}: Acc Night the same day as a Backup`
    );
    // On Call on the 1st ends at 08:00 on the 2nd: a Day starting then is allowed,
    // whichever is held.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', assignments: [A('b', '2099-03-01', 'onCall')] }),
      { eligible: true, warnings: [] }, `${name}: starts exactly when standby ends`
    );
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-01', shiftType: onCall, assignments: [A('b', '2099-03-02', 'day')] }),
      { eligible: true, warnings: [] }, `${name}: standby ends exactly when a held shift starts`
    );
    // A shift starting exactly when standby begins falls on the standby's own
    // date, so one shift a day blocks it before the standby rule is reached:
    // a shift on another date can't start at that instant. (The rule's own
    // boundary is checked directly below.)
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-01', shiftType: { ...accDay, startTime: '18:00', endTime: '23:00' }, assignments: [A('b', '2099-03-01', 'onCall')] }),
      { eligible: false, reason: 'Ben already works a shift that day.' }, `${name}: starts exactly when standby begins`
    );
    // Two standby shifts: Backup on the 2nd would start during On Call on the 1st.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: backup, assignments: [A('b', '2099-03-01', 'onCall')] }),
      { eligible: false, reason: 'That shift would start while Ben is on their On Call standby shift.' }, `${name}: standby during standby`
    );
    // Two counting shifts still need 8 hours: Acc Night on the 1st ends 07:00
    // on the 2nd, just as an Acc Day would start.
    assert.deepStrictEqual(
      check({ types, policy, date: '2099-03-02', shiftType: accDay, assignments: [A('b', '2099-03-01', 'accNight')] }),
      { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' }, `${name}: counting shifts still need rest`
    );
  }
  // The standby rule's own boundary, past one shift a day: standby's start
  // counts as during it. A shift starting at 18:00, as On Call does, starts
  // during it; one starting a minute earlier only runs into it.
  const held = [A('b', '2099-03-01', 'onCall')];
  assert.strictEqual(restOk(held, types, '2099-03-01', { ...accDay, startTime: '18:00', endTime: '23:00' }), false, 'starts exactly when standby begins');
  assert.strictEqual(restOk(held, types, '2099-03-01', { ...accDay, startTime: '17:59', endTime: '23:00' }), true, 'starts a minute before standby');
}

// ---- outside shifts are hard rules under every policy: no other shift that
// day, 8 hours of rest either side (overnights ending the next morning and
// outside shifts beyond the block included), and never a warning. The reason
// is the ordinary one, naming no outside shift type (trades show it to
// coworkers, the agent pass sees it) ----
{
  // ER: an outside shift type; times as recorded for each date.
  const erNight = { startTime: '19:00', endTime: '07:00' };
  const erDay = { startTime: '07:00', endTime: '15:00' };
  const outsideOn = (shifts: Record<string, { startTime: string; endTime: string }>): DayFacts => ({
    ...noFacts, ...outsideShiftFacts(Object.entries(shifts).map(([date, times]) => ({ date, ...times }))),
  });
  const sameDay = { eligible: false, reason: 'Ben already works a shift that day.' };
  const noRest = { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' };
  for (const [name, policy] of POLICIES) {
    assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-10': erDay }), shiftType: eve }), sameDay, `${name}: outside-shift day`);
    // An ER night on the 9th ends 07:00 on the 10th: a 08:00 day shift leaves 1h.
    assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-09': erNight }) }), noRest, `${name}: overnight ending the next morning`);
    assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-11': erNight }), date: '2099-01-11', shiftType: eve }), sameDay, `${name}: same day as an ER night`);
    // Our night on the 9th ends 06:00 on the 10th: an outside shift at 10:00
    // that day leaves 4h.
    assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-10': { startTime: '10:00', endTime: '14:00' } }), date: '2099-01-09', shiftType: night }), noRest, `${name}: night before an outside shift`);
    // Our night on the 10th ends 06:00 on the 11th: an ER day at 07:00 leaves 1h.
    assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-11': erDay }), shiftType: night }), noRest, `${name}: outside shift the morning after`);
    // ER days either side, ending 15:00 the day before and starting 07:00 the
    // day after, leave plenty of rest around a day shift.
    assert.strictEqual(check({ policy, facts: outsideOn({ '2099-01-09': erDay, '2099-01-11': erDay }) }).eligible, true, `${name}: outside shifts a day either side`);
    // An ER night on the 9th ends 07:00 on the 10th: an evening at 17:00 leaves 10h.
    assert.strictEqual(check({ policy, facts: outsideOn({ '2099-01-09': erNight }), shiftType: eve }).eligible, true, `${name}: enough rest after an ER night`);
  }
  // A long outside shift two days off can still eat into rest: 22:00 on the
  // 8th to 20:00 on the 9th leaves 4h before our 00:00 start on the 10th.
  {
    const midnight: ShiftType = { ...day, id: 'mid', startTime: '00:00', endTime: '08:00' };
    for (const [name, policy] of POLICIES)
      assert.deepStrictEqual(check({ policy, facts: outsideOn({ '2099-01-08': { startTime: '22:00', endTime: '20:00' } }), shiftType: midnight }), noRest, `${name}: two days off`);
  }
}

// ---- shifts being given up are left out of the held shifts ----
{
  const mine = A('b', '2099-01-10', 'eve');
  const held = scheduleHeldShifts([mine, A('b', '2099-01-09', 'night')], 'b', shiftTypes, [mine]);
  assert.deepStrictEqual(
    check({ held }), { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' },
    'giving up the eve shift frees the day, but the night before still breaks rest'
  );
  const held2 = scheduleHeldShifts([mine], 'b', shiftTypes, [mine]);
  assert.strictEqual(check({ held: held2 }).eligible, true, 'a same-day swap is judged without the shift given up');
}

// ---- consecutive-night limit: the generator blocks, admin is warned, trades ignore it ----
{
  const person = mkUser({ maxConsecutiveNights: 2 });
  const twoNights = [A('b', '2099-01-08', 'night'), A('b', '2099-01-09', 'night')];
  const pastLimit = 'Ben would exceed their 2-night limit on consecutive overnight shifts.';
  assert.deepStrictEqual(
    check({ policy: GENERATOR_POLICY, person, date: '2099-01-10', shiftType: night, assignments: twoNights }),
    { eligible: false, reason: pastLimit }, 'generator'
  );
  assert.deepStrictEqual(
    check({ policy: TRADE_POLICY, person, date: '2099-01-10', shiftType: night, assignments: twoNights }),
    { eligible: true, warnings: [] }, 'trade'
  );
  assert.deepStrictEqual(
    check({ policy: ADMIN_REASSIGN_POLICY, person, date: '2099-01-10', shiftType: night, assignments: twoNights }),
    { eligible: true, warnings: [{ kind: 'consecutive-night limit', message: pastLimit }] }, 'admin'
  );
  for (const [name, policy] of POLICIES) {
    assert.strictEqual(check({ policy, person, date: '2099-01-11', shiftType: night, assignments: twoNights }).eligible, true, `${name}: a gap day resets the run`);
    assert.strictEqual(check({ policy, date: '2099-01-10', shiftType: night, assignments: twoNights }).eligible, true, `${name}: no limit set`);
  }
}

// ---- outside overnights count toward the consecutive-night limit, before or
// after the shift (they're known ahead), with our own nights before it; the
// policy decides what the limit does, as for our own nights ----
{
  const person = mkUser({ maxConsecutiveNights: 2 });
  const erNight = { startTime: '19:00', endTime: '07:00' };
  const outsideOn = (dates: string[], times = erNight): DayFacts => ({
    ...noFacts, ...outsideShiftFacts(dates.map((date) => ({ date, ...times }))),
  });
  const pastLimit = 'Ben would exceed their 2-night limit on consecutive overnight shifts.';
  const nightOn10 = (facts: DayFacts, policy: EligibilityPolicy, assignments: Assignment[] = []) =>
    check({ policy, person, date: '2099-01-10', shiftType: night, facts, assignments });
  const twoBefore = outsideOn(['2099-01-08', '2099-01-09']);
  assert.deepStrictEqual(nightOn10(twoBefore, GENERATOR_POLICY), { eligible: false, reason: pastLimit }, 'generator: two ER nights before');
  assert.deepStrictEqual(nightOn10(twoBefore, ADMIN_REASSIGN_POLICY), { eligible: true, warnings: [{ kind: 'consecutive-night limit', message: pastLimit }] }, 'admin: warned');
  assert.deepStrictEqual(nightOn10(twoBefore, TRADE_POLICY), { eligible: true, warnings: [] }, 'trade: ignored');
  // Mixed with our own nights, and after the shift.
  assert.strictEqual(nightOn10(outsideOn(['2099-01-08']), GENERATOR_POLICY, [A('b', '2099-01-09', 'night')]).eligible, false, 'ER night then our night');
  assert.strictEqual(nightOn10(outsideOn(['2099-01-11', '2099-01-12']), GENERATOR_POLICY).eligible, false, 'two ER nights after');
  assert.strictEqual(nightOn10(outsideOn(['2099-01-09', '2099-01-11']), GENERATOR_POLICY).eligible, false, 'ER nights either side');
  // Within the limit; a gap day; an outside shift that isn't overnight.
  assert.strictEqual(nightOn10(outsideOn(['2099-01-09']), GENERATOR_POLICY).eligible, true, 'one ER night before');
  assert.strictEqual(nightOn10(outsideOn(['2099-01-07', '2099-01-08', '2099-01-12', '2099-01-13']), GENERATOR_POLICY).eligible, true, 'gap days reset the run');
  assert.strictEqual(nightOn10(outsideOn(['2099-01-08', '2099-01-09'], { startTime: '06:00', endTime: '12:00' }), GENERATOR_POLICY).eligible, true, 'day outside shifts aren\'t nights');
  // A day shift never meets the limit, whatever outside nights surround it.
  assert.strictEqual(check({ policy: GENERATOR_POLICY, person, date: '2099-01-10', shiftType: { ...day, startTime: '10:00', endTime: '11:00' }, facts: outsideOn(['2099-01-08']) }).eligible, true, 'not an overnight');
}

// ---- required shifts: the generator blocks a counting shift once someone
// holds their required shifts (ADR 0012); admin reassign and trades don't ----
{
  const person = mkUser({ requiredShifts: 2 });
  const standby: ShiftType = { ...day, id: 'standby', name: 'Standby', standby: true };
  shiftTypes.standby = standby;
  const two = [A('b', '2099-01-05', 'day'), A('b', '2099-01-06', 'day'), A('b', '2099-01-07', 'standby')];
  assert.deepStrictEqual(
    check({ policy: GENERATOR_POLICY, person, assignments: two }),
    { eligible: false, reason: 'Ben already has their 2 required shifts for this schedule.' }, 'generator'
  );
  assert.deepStrictEqual(check({ policy: ADMIN_REASSIGN_POLICY, person, assignments: two }), { eligible: true, warnings: [] }, 'admin');
  assert.deepStrictEqual(check({ policy: TRADE_POLICY, person, assignments: two }), { eligible: true, warnings: [] }, 'trade');
  // No required shifts: the generator gives them no counting shift at all.
  assert.deepStrictEqual(
    check({ policy: GENERATOR_POLICY, person: mkUser({ requiredShifts: null }) }),
    { eligible: false, reason: 'Ben already has their 0 required shifts for this schedule.' }, 'generator: none required'
  );
  for (const [name, policy] of POLICIES) {
    assert.strictEqual(check({ policy, person, assignments: two, shiftType: standby }).eligible, true, `${name}: standby never counts`);
    assert.strictEqual(check({ policy, person, assignments: two.slice(1) }).eligible, true, `${name}: below required shifts`);
    const held = scheduleHeldShifts(two, 'b', shiftTypes, [two[0]]);
    assert.strictEqual(check({ policy, person, held }).eligible, true, `${name}: the shift given up doesn't count`);
  }
}

// ---- no policy warns about how many shifts someone holds: far above their
// required shifts, admin reassign and trades let them take another with no
// warning (only the generator stops at required shifts, ADR 0012) ----
{
  const person = mkUser({ requiredShifts: 1 });
  const many = ['05', '06', '07', '08'].map((d) => A('b', `2099-01-${d}`, 'day'));
  for (const policy of [ADMIN_REASSIGN_POLICY, TRADE_POLICY])
    assert.deepStrictEqual(check({ policy, person, assignments: many }), { eligible: true, warnings: [] });
}

// ---- when several rules break, the blocking reason is the first, in a fixed
// order: role, must-off, started, away, one shift a day, rest, nights,
// required shifts ----
{
  const facts: DayFacts = { ...noFacts, mustOff: () => ({ affordable: true }), isAway: () => true };
  const everything = {
    person: mkUser({ roles: [], startDate: '2099-02-01', maxConsecutiveNights: 1, requiredShifts: 1 }),
    shiftType: { ...night, allowedRoles: ['role-mgr'] }, facts,
    assignments: [A('b', '2099-01-09', 'night'), A('b', '2099-01-10', 'eve')],
  };
  const reasons: string[] = [];
  const peel = [
    () => { everything.person.roles = ['role-mgr']; },
    () => { everything.facts = { ...noFacts, isAway: () => true }; },
    () => { everything.person.startDate = null; },
    () => { everything.facts = noFacts; },
    () => { everything.assignments = [A('b', '2099-01-09', 'night'), A('b', '2099-01-11', 'day')]; },
    () => { everything.assignments = [A('b', '2099-01-09', 'night')]; },
    () => { everything.person.maxConsecutiveNights = null; },
  ];
  for (const [i, step] of [() => {}, ...peel].entries()) {
    step();
    const r = check({ ...everything, policy: GENERATOR_POLICY });
    reasons.push(r.eligible ? 'eligible' : r.reason);
    // Admin reassign blocks on the same hard rules and must-off day; it only
    // warns on nights and has no required-shifts limit.
    if (i < 6) assert.deepStrictEqual(check({ ...everything, policy: ADMIN_REASSIGN_POLICY }), r, 'admin and generator agree on hard rules');
  }
  assert.deepStrictEqual(reasons, [
    "Ben doesn't have a role allowed for that shift.",
    "2099-01-10 is one of Ben's must-off days.",
    "Ben hasn't started yet (starts 2099-02-01).",
    'Ben is on away time that day.',
    'Ben already works a shift that day.',
    'Ben would have less than 8 hours of rest around that shift.',
    'Ben would exceed their 1-night limit on consecutive overnight shifts.',
    'Ben already has their 1 required shift for this schedule.',
  ]);
}

// ---- a limit set to warn makes the person eligible, listing every warning ----
{
  const warnAll: EligibilityPolicy = {
    affordableMustOff: 'warn', unaffordableMustOff: 'warn', consecutiveNightLimit: 'warn', requiredShifts: 'ignore',
  };
  const r = check({
    policy: warnAll, person: mkUser({ maxConsecutiveNights: 1, requiredShifts: 1 }), shiftType: night,
    facts: mustOffOn(true), assignments: [A('b', '2099-01-09', 'night')],
  });
  assert.deepStrictEqual(r, {
    eligible: true,
    warnings: [
      { kind: 'must-off day', message: "2099-01-10 is one of Ben's must-off days." },
      { kind: 'consecutive-night limit', message: 'Ben would exceed their 1-night limit on consecutive overnight shifts.' },
    ],
  });
}

// ---- admin reassign past the night limit, at their required shifts, gets
// only the night-limit warning ----
{
  const r = check({
    policy: ADMIN_REASSIGN_POLICY, person: mkUser({ maxConsecutiveNights: 1, requiredShifts: 1 }),
    shiftType: night, assignments: [A('b', '2099-01-09', 'night')],
  });
  assert.deepStrictEqual(r, {
    eligible: true,
    warnings: [
      { kind: 'consecutive-night limit', message: 'Ben would exceed their 1-night limit on consecutive overnight shifts.' },
    ],
  });
}

// ---- confirmation contract: a request needs confirming unless it confirmed
// every warning it now triggers, identified by its message ----
{
  const nights = { kind: 'consecutive-night limit' as const, message: 'Ben would exceed their 2-night limit on consecutive overnight shifts.' };
  const mustOff = { kind: 'must-off day' as const, message: "2099-01-10 is one of Ben's must-off days." };
  assert.strictEqual(needsConfirmation([], []), false, 'no warnings, no step');
  assert.strictEqual(needsConfirmation([nights], []), true, 'confirmed nothing');
  assert.strictEqual(needsConfirmation([nights], [nights.message]), false, 'confirmed');
  assert.strictEqual(needsConfirmation([nights, mustOff], [nights.message]), true, 'a new warning appeared');
  assert.strictEqual(needsConfirmation([nights], [nights.message, mustOff.message]), false, 'a confirmed warning went away');
  // A new warning of a kind already confirmed (the limit changed since) is
  // a different warning: refused again.
  const newNights = { kind: 'consecutive-night limit' as const, message: 'Ben would exceed their 1-night limit on consecutive overnight shifts.' };
  assert.strictEqual(needsConfirmation([newNights], [nights.message]), true, 'a new warning of a confirmed kind');
  assert.strictEqual(needsConfirmation([nights], ['consecutive-night limit']), true, 'a kind alone confirms nothing');
}

// ---- the request's `confirmedWarnings` is read once into a list of messages ----
assert.deepStrictEqual(parseConfirmedWarnings(undefined), [], 'absent');
assert.deepStrictEqual(parseConfirmedWarnings('a message'), [], 'only a list confirms');
assert.deepStrictEqual(parseConfirmedWarnings(['a', 2, null, 'b']), ['a', 'b'], 'non-strings dropped');

// ---- both held-shifts adapters give the same answers on the same assignments ----
{
  const assignments = [
    A('b', '2099-01-03', 'night'), A('b', '2099-01-04', 'night'), A('b', '2099-01-06', 'day'),
    A('b', '2099-01-07', 'standby'), A('b', '2099-01-09', 'eve'), A('a', '2099-01-05', 'day'),
  ];
  // The generator's live per-person indexes, built the way it builds them.
  const list = new Map<string, Assignment[]>();
  const byDate = new Map<string, Map<string, Assignment>>();
  const counts = new Map<string, number>();
  for (const a of assignments) {
    if (!list.has(a.userId)) { list.set(a.userId, []); byDate.set(a.userId, new Map()); counts.set(a.userId, 0); }
    list.get(a.userId)!.push(a);
    byDate.get(a.userId)!.set(a.date, a);
    if (a.shiftTypeId !== 'standby') counts.set(a.userId, counts.get(a.userId)! + 1);
  }
  const indexed = indexedHeldShifts('b', { list, byDate, counts });
  const plain = scheduleHeldShifts(assignments, 'b', shiftTypes);
  const person = mkUser({ maxConsecutiveNights: 2, requiredShifts: 4 });
  let compared = 0;
  for (let d = 1; d <= 12; d++) {
    const date = `2099-01-${String(d).padStart(2, '0')}`;
    for (const shiftType of Object.values(shiftTypes)) {
      for (const [name, policy] of POLICIES) {
        const viaIndex = check({ person, date, shiftType, policy, held: indexed });
        assert.deepStrictEqual(viaIndex, check({ person, date, shiftType, policy, held: plain }), `${name} ${date} ${shiftType.id}`);
        compared++;
      }
    }
  }
  // Sanity: the grid exercised blocks and eligibles alike.
  assert.ok(compared > 100);
  // The index adapter reads live: a shift added after it was made counts.
  const added = A('b', '2099-01-11', 'day');
  list.get('b')!.push(added); byDate.get('b')!.set(added.date, added); counts.set('b', counts.get('b')! + 1);
  assert.strictEqual(check({ person, date: '2099-01-11', held: indexed }).eligible, false);
}

// ---- live affordability (trades and reassign): a must-off day is unaffordable
// when the person's must-off days in that vacation year, within the schedule,
// outnumber their year balance counted without this schedule's own charges ----
{
  const sched = (id: string, startDate: string, endDate: string, vacationCharges: VacationCharge[] = []): Schedule => ({
    id, startDate, endDate, userIds: ['b'], assignments: [], unfilled: [], counts: {}, warnings: [],
    createdAt: '2099-01-01T00:00:00Z', version: 1, vacationCharges,
  });
  const mkDb = (vacationDays: number, mustOff: string[], schedules: Schedule[]): Db => ({
    users: [mkUser({ vacationDays })], roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2 },
    timeOff: mustOff.map((date, i) => ({ id: `t${i}`, userId: 'b', date, type: 'vacation' })),
    schedules, trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
  });
  const charge = (date: string): VacationCharge => ({ userId: 'b', date, cause: 'shortfall' });
  const reassign = (db: Db, date: string) =>
    scheduleEligibility(db, db.schedules[0], { date, shiftTypeId: 'day' }, db.users[0], ADMIN_REASSIGN_POLICY);
  const mustOffs = ['2099-01-05', '2099-01-06', '2099-01-07'];

  // 3 balance, 3 must-off days: affordable, so the admin is blocked.
  assert.deepStrictEqual(reassign(mkDb(3, mustOffs, [sched('s1', '2099-01-01', '2099-01-31')]), '2099-01-05'), mustOffBlocks('2099-01-05'), 'affordable blocks admin');
  // 2 balance, 3 must-off days: unaffordable, so the admin may reassign onto
  // any of them after confirming the must-off warning.
  const mustOffWarns = (date: string) => ({ eligible: true, warnings: [{ kind: 'must-off day', message: `${date} is one of Ben's must-off days.` }] });
  for (const d of mustOffs)
    assert.deepStrictEqual(reassign(mkDb(2, mustOffs, [sched('s1', '2099-01-01', '2099-01-31')]), d), mustOffWarns(d), `unaffordable ${d}`);

  // The schedule's own charges don't make its must-off days unaffordable:
  // 3 balance, 3 must-off days, all 3 charged by this schedule -> all affordable.
  {
    const db = mkDb(3, mustOffs, [sched('s1', '2099-01-01', '2099-01-31', mustOffs.map(charge))]);
    for (const d of mustOffs) assert.deepStrictEqual(reassign(db, d), mustOffBlocks(d), `own charges left out ${d}`);
  }
  // Another schedule's charges (live balance changes) do count: 3 balance,
  // 1 charged elsewhere in 2099 -> 2 left for 3 must-off days -> unaffordable.
  {
    const db = mkDb(3, mustOffs, [sched('s1', '2099-01-01', '2099-01-31'), sched('s0', '2098-12-01', '2098-12-31', [charge('2099-12-31')])]);
    assert.deepStrictEqual(reassign(db, '2099-01-05').eligible, true, 'other schedules count');
  }
  // Must-off days outside the schedule don't count toward it.
  assert.deepStrictEqual(
    reassign(mkDb(2, [...mustOffs.slice(0, 2), '2099-03-01'], [sched('s1', '2099-01-01', '2099-01-31')]), '2099-01-05'),
    mustOffBlocks('2099-01-05'), 'only the schedule\'s own must-off days count'
  );

  // A schedule spanning two vacation years is judged per year: 2 balance in
  // each; 3 must-off days in 2098 (unaffordable), 2 in 2099 (affordable).
  {
    const db = mkDb(2, ['2098-12-29', '2098-12-30', '2098-12-31', '2099-01-01', '2099-01-02'], [sched('s1', '2098-12-20', '2099-01-10')]);
    assert.strictEqual(reassign(db, '2098-12-30').eligible, true, '2098 unaffordable');
    assert.deepStrictEqual(reassign(db, '2099-01-01'), mustOffBlocks('2099-01-01'), '2099 affordable');
  }
}

// ---- from the db (trades, reassign, agent moves): a person's outside shifts
// block under every policy, including one just outside the schedule; one
// whose type is gone protects nothing ----
{
  const sched: Schedule = {
    id: 's1', startDate: '2099-01-10', endDate: '2099-01-23', userIds: ['b'], assignments: [], unfilled: [], counts: {},
    warnings: [], createdAt: '2099-01-01T00:00:00Z', version: 1, vacationCharges: [],
  };
  const db: Db = {
    users: [mkUser()], roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2 }, timeOff: [], schedules: [sched],
    trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
    outsideShiftTypes: [{ id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }],
    outsideShifts: [
      { id: 'os-1', userId: 'b', date: '2099-01-09', outsideShiftTypeId: 'ost-er' }, // the night before the schedule
      { id: 'os-2', userId: 'b', date: '2099-01-15', outsideShiftTypeId: 'ost-er' },
      { id: 'os-3', userId: 'b', date: '2099-01-20', outsideShiftTypeId: 'ost-gone' },
      { id: 'os-4', userId: 'a', date: '2099-01-12', outsideShiftTypeId: 'ost-er' }, // someone else's
    ],
  };
  const on = (date: string, policy: EligibilityPolicy) => scheduleEligibility(db, sched, { date, shiftTypeId: 'day' }, db.users[0], policy);
  for (const [name, policy] of POLICIES) {
    assert.deepStrictEqual(on('2099-01-10', policy), { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' }, `${name}: ER night before the schedule`);
    assert.deepStrictEqual(on('2099-01-15', policy), { eligible: false, reason: 'Ben already works a shift that day.' }, `${name}: outside-shift day`);
    assert.deepStrictEqual(on('2099-01-16', policy), { eligible: false, reason: 'Ben would have less than 8 hours of rest around that shift.' }, `${name}: morning after`);
    assert.deepStrictEqual(on('2099-01-12', policy), { eligible: true, warnings: [] }, `${name}: someone else's outside shift`);
    assert.deepStrictEqual(on('2099-01-20', policy), { eligible: true, warnings: [] }, `${name}: type gone`);
  }
  // Data predating outside shifts: nothing recorded, nothing blocked.
  const { outsideShifts: _a, outsideShiftTypes: _b, ...older } = db;
  assert.strictEqual(scheduleEligibility(older, sched, { date: '2099-01-15', shiftTypeId: 'day' }, db.users[0], TRADE_POLICY).eligible, true, 'older data');
}

console.log('All eligibility tests passed.');
