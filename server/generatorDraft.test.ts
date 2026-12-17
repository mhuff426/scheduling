// Smoke test: tsx server/generatorDraft.test.ts
// Build and Rebuild in two steps: make a generator draft (touches nothing),
// then save it (refused as stale when anything the build read has changed).
import assert from 'assert';
import { buildSchedule, makeBuildDraft, makeRebuildDraft, saveDraft } from './schedules.js';
import { recordOutsideShift } from './outsideShifts.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { Db, OutsideShiftType, Schedule, ShiftType, User } from '../shared/types.js';

// Two-week blocks anchored on 2050-01-01: block 0 holds TODAY, block 1
// (2050-01-15..28) hasn't started.
const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const erNight: OutsideShiftType = { id: 'er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 5, ...extra,
});

function mkDb(): Db {
  return {
    users: [mkUser('admin', 'Ada', { roles: ['role-admin'] }), mkUser('a', 'Ann'), mkUser('b', 'Ben')],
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
    outsideShiftTypes: [erNight],
    outsideShifts: [],
  };
}

const as = (db: Db, uid: string, today = TODAY): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusalOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : `${o.refusal.reason}: ${o.refusal.message}`);
const people = (db: Db) => db.users.map((u) => ({ userId: u.id, ...usualValues(u) }));
const buildInput = (db: Db, blockIndex = 1) => ({ blockIndex, shiftTypeIds: ['day'], people: people(db) });
const rebuildInput = (db: Db, s: Schedule) => ({
  id: s.id, expectedVersion: s.version, acknowledgedDiscards: false, shiftTypeIds: ['day'], people: people(db),
});
const STALE = 'stale: This changed since the draft was made — run again';

// ---- making a Build draft touches nothing; saving it saves the schedule ----
{
  const db = mkDb();
  const before = structuredClone(db);
  const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
  assert.deepStrictEqual(db, before, 'no schedule, cursor not moved, no notifications');
  assert.strictEqual(draft.schedule.startDate, '2050-01-15');
  assert.strictEqual(draft.schedule.assignments.length + draft.schedule.unfilled.length, 14);
  assert.strictEqual(draft.replaces, null);

  const saved = value(saveDraft(db, as(db, 'admin'), draft));
  assert.deepStrictEqual(db.schedules, [saved]);
  assert.deepStrictEqual(saved.assignments, draft.schedule.assignments);
  assert.deepStrictEqual(saved.vacationCharges, draft.schedule.vacationCharges, 'an unchanged draft settles the same');
  assert.strictEqual(db.meta.rotationCursor, draft.nextRotationCursor);
  assert.notStrictEqual(db.meta.rotationCursor, 0, 'rotation cursor moved forward');
  assert.deepStrictEqual(db.notifications, [], 'Build announces nothing, as today');
}

// ---- the one-click Build gives what make-then-save gives ----
{
  const one = mkDb();
  const two = mkDb();
  const direct = value(buildSchedule(one, as(one, 'admin'), buildInput(one)));
  const saved = value(saveDraft(two, as(two, 'admin'), value(makeBuildDraft(two, as(two, 'admin'), buildInput(two)))));
  const strip = (s: Schedule) => ({ ...s, id: '', createdAt: '' });
  assert.deepStrictEqual(strip(direct), strip(saved));
  assert.deepStrictEqual(one.meta, two.meta);
}

// ---- making a Rebuild draft touches nothing; saving it replaces the schedule ----
{
  const db = mkDb();
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
  db.trades.push({
    id: 't1', scheduleId: old.id, type: 'open', status: 'open', fromUserId: 'a', offered: { date: '2050-01-20', shiftTypeId: 'day' },
    toUserId: null, requested: null, responses: [], claimedBy: null, createdAt: '2050-01-02T00:00:00Z', resolvedAt: null,
  });
  const before = structuredClone(db);
  const draft = value(makeRebuildDraft(db, as(db, 'admin'), { ...rebuildInput(db, old), acknowledgedDiscards: true }));
  assert.deepStrictEqual(db, before, 'old schedule and its trades kept, cursor not moved');
  assert.deepStrictEqual(draft.replaces, { id: old.id, version: 1 });
  assert.strictEqual(draft.schedule.id, old.id);
  assert.strictEqual(draft.schedule.version, 2);

  const saved = value(saveDraft(db, as(db, 'admin'), draft));
  assert.deepStrictEqual(db.schedules, [saved]);
  assert.strictEqual(saved.version, 2);
  assert.deepStrictEqual(db.trades, [], "the old schedule's trades are dropped");
  assert.strictEqual(db.meta.rotationCursor, draft.nextRotationCursor);
}

// ---- saving after anything the build read changed is refused as stale ----
{
  type Change = (db: Db) => void;
  const changes: Record<string, Change> = {
    'a new must-off day': (db) => db.timeOff.push({ id: 'o1', userId: 'a', date: '2050-01-16', type: 'vacation' }),
    'a new preferred-off day': (db) => db.timeOff.push({ id: 'o2', userId: 'b', date: '2050-01-17', type: 'preferred' }),
    'a must-off day removed': (db) => { db.timeOff = []; },
    'away time': (db) => db.awayTime.push({ id: 'aw', userId: 'a', start: '2050-01-18', end: '2050-01-19' }),
    'a person edited': (db) => { db.users[1].vacationDays = 3; },
    'a person added': (db) => db.users.push(mkUser('c', 'Cy')),
    'a shift type edited': (db) => { db.shiftTypes[0] = { ...db.shiftTypes[0], staffRequired: 2 }; },
    'settings': (db) => { db.settings = { ...db.settings, maxVacationPerDay: 1 }; },
    'a holiday': (db) => db.holidays.push({ id: 'h', name: 'Founders', workable: true, recurrence: { type: 'yearly', month: 1, day: 20 } }),
    'another schedule built': (db) => { value(buildSchedule(db, as(db, 'admin'), buildInput(db, 0))); },
    'the rotation cursor': (db) => { db.meta.rotationCursor = 2; },
  };
  for (const [what, change] of Object.entries(changes)) {
    // A Build draft.
    const db = mkDb();
    db.timeOff.push({ id: 'o0', userId: 'b', date: '2050-01-25', type: 'vacation' });
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    change(db);
    const before = structuredClone(db);
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), STALE, `build: ${what}`);
    assert.deepStrictEqual(db, before, `build: nothing saved after ${what}`);
  }
  // A Rebuild draft: the schedule it replaces changed (a reassignment bumps it).
  {
    const db = mkDb();
    const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
    const draft = value(makeRebuildDraft(db, as(db, 'admin'), rebuildInput(db, old)));
    db.schedules[0].version = 2;
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), STALE, 'rebuild: replaced schedule changed');
  }
  // A Build draft saved twice: the second is stale (its block now has a schedule).
  {
    const db = mkDb();
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    value(saveDraft(db, as(db, 'admin'), draft));
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), STALE);
  }
  // Unrelated changes don't make a draft stale: a notification, a preference note.
  {
    const db = mkDb();
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    db.notifications.push({ id: 'n', userId: 'a', message: 'hi', read: false, createdAt: '' });
    db.users[1].preferenceNote = { text: 'Mornings please', status: 'unscreened' };
    value(saveDraft(db, as(db, 'admin'), draft));
  }
  // The same data loaded with its keys in another order is still unchanged.
  {
    const db = mkDb();
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    const reordered = JSON.parse(JSON.stringify(db, (_k, v) =>
      v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v));
    value(saveDraft(reordered, as(reordered, 'admin'), draft));
  }
}

// ---- saving is refused when an outside shift recorded since the build clashes with it ----
{
  // An outside shift for whoever holds the draft's shift on `date`, recorded
  // (by an admin, as the command allows: the draft isn't saved) after the build.
  const recordFor = (db: Db, draft: { schedule: Schedule }, date: string, outsideDate = date) => {
    const held = draft.schedule.assignments.find((a) => a.date === date)!;
    value(recordOutsideShift(db, as(db, 'admin'), { userId: held.userId, date: outsideDate, outsideShiftTypeId: 'er' }));
    return db.users.find((u) => u.id === held.userId)!.name;
  };
  const clash = (name: string, date: string, outsideDate = date) =>
    `conflict: ${name}'s Day shift on ${date} clashes with an outside shift on ${outsideDate}. Run the build again to plan around it.`;

  // A Build's draft: an outside shift the same day.
  {
    const db = mkDb();
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    const name = recordFor(db, draft, '2050-01-20');
    const before = structuredClone(db);
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), clash(name, '2050-01-20'));
    assert.deepStrictEqual(db, before, 'nothing saved');
  }

  // A Build's draft: an outside night the day before leaves under 8 hours' rest.
  {
    const db = mkDb();
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    const name = recordFor(db, draft, '2050-01-20', '2050-01-19');
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), clash(name, '2050-01-20', '2050-01-19'));
  }

  // A Rebuild's draft: Ben, left out of the old schedule, is on the new one,
  // and records an outside shift on one of its dates after the rebuild ran.
  {
    const db = mkDb();
    const old = value(buildSchedule(db, as(db, 'admin'), { ...buildInput(db), people: people(db).filter((p) => p.userId !== 'b') }));
    const draft = value(makeRebuildDraft(db, as(db, 'admin'), rebuildInput(db, old)));
    const bens = draft.schedule.assignments.find((a) => a.userId === 'b')!;
    value(recordOutsideShift(db, as(db, 'b'), { date: bens.date, outsideShiftTypeId: 'er' }));
    const before = structuredClone(db);
    assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)), clash('Ben', bens.date));
    assert.deepStrictEqual(db, before, 'the old schedule stays');
  }

  // No clash: saving is as before. An evening elsewhere on a day off is 8+
  // hours clear of day shifts either side.
  {
    const evening: OutsideShiftType = { id: 'eve', name: 'Evening', startTime: '18:00', endTime: '22:00', allowedRoles: [] };
    const plain = mkDb();
    const db = mkDb();
    db.outsideShiftTypes!.push(evening);
    const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
    const free = ['2050-01-15', '2050-01-16', '2050-01-17'].find((d) => !draft.schedule.assignments.some((a) => a.userId === 'a' && a.date === d))!;
    value(recordOutsideShift(db, as(db, 'a'), { date: free, outsideShiftTypeId: 'eve' }));
    const saved = value(saveDraft(db, as(db, 'admin'), draft));
    const savedPlain = value(saveDraft(plain, as(plain, 'admin'), draft));
    assert.deepStrictEqual(saved, savedPlain);
    assert.deepStrictEqual({ ...db, outsideShiftTypes: [], outsideShifts: [] }, { ...plain, outsideShiftTypes: [], outsideShifts: [] });
  }
}

// ---- saving checks the actor and the day it's saved on ----
{
  const db = mkDb();
  const draft = value(makeBuildDraft(db, as(db, 'admin'), buildInput(db)));
  assert.strictEqual(refusalOf(saveDraft(db, as(db, 'a'), draft)), 'forbidden: Admin access required.');
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db, 2)));
  const rebuild = value(makeRebuildDraft(db, as(db, 'admin'), rebuildInput(db, old)));
  assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin', '2050-01-29'), rebuild)),
    "invalid: This schedule's block has started — it can't be rebuilt.");
}

console.log('generatorDraft tests passed');
