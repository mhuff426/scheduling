// A rebuild holds outside shifts that clash only with the schedule being
// rebuilt (#149): held until the rebuild is saved, dropped on cancel.
// tsx server/rebuildOutsideShifts.test.ts
import assert from 'assert';
import { buildSchedule, makeRebuildDraft, rebuildSchedule, saveDraft } from './schedules.js';
import { agentRunPreview, discardAgentRun, draftContextOf, recordAgentProgress, saveAgentVersion, startRebuildAgentPass } from './agentPass.js';
import { applyDraftMove } from './draftMoves.js';
import { agentFigures } from './agentBrief.js';
import type { SchedulingAgent } from './agent.js';
import { recordOutsideShift } from './outsideShifts.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { Db, Schedule, ShiftType, User } from '../shared/types.js';

// Two-week blocks anchored on 2050-01-01: block 1 (2050-01-15..28) hasn't started.
const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 3, ...extra,
});

function mkDb(): Db {
  return {
    users: [mkUser('admin', 'Ada', { roles: ['role-admin'] }), mkUser('a', 'Ann'), mkUser('b', 'Ben')],
    roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2, cadence },
    timeOff: [], schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
    meta: { rotationCursor: 0 }, agentRuns: [],
    outsideShiftTypes: [{ id: 'er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }], outsideShifts: [],
  };
}

const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusalOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : `${o.refusal.reason}: ${o.refusal.message}`);
const people = (db: Db) => db.users.filter((u) => u.id !== 'admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
const build = (db: Db, blockIndex: number) =>
  value(buildSchedule(db, as(db, 'admin'), { blockIndex, shiftTypeIds: ['day'], people: people(db) }));
const agentVersion = (run: { draft: { schedule: Schedule }; assignments: Schedule['assignments']; unfilled: Schedule['unfilled'] }) =>
  ({ ...run.draft.schedule, assignments: run.assignments, unfilled: run.unfilled });
// The saved outside shifts, without their ids.
const savedOutside = (db: Db) => (db.outsideShifts ?? []).map(({ id: _id, ...o }) => o);
// The first date `userId` holds a shift on in `schedule`.
const dateOf = (schedule: Schedule, userId: string) => schedule.assignments.find((a) => a.userId === userId)!.date;

// ---- recording during a rebuild holds an outside shift that clashes only with the schedule being rebuilt ----
{
  const db = mkDb();
  const old = build(db, 1);
  const date = dateOf(old, 'a');
  const er = { userId: 'a', date, outsideShiftTypeId: 'er' };
  assert.strictEqual(refusalOf(recordOutsideShift(db, as(db, 'admin'), er)),
    `conflict: That clashes with Ann's Day shift on ${date}: an outside shift needs the day to itself and 8 hours of rest either side.`,
    'outside a rebuild it is refused');
  const before = structuredClone(db);
  const held = value(recordOutsideShift(db, as(db, 'admin'), { ...er, rebuildingScheduleId: old.id }));
  assert.deepStrictEqual({ ...held, id: undefined }, { ...er, id: undefined, version: 1, held: true });
  assert.deepStrictEqual(db, before, 'held, not saved');
}

// ---- one that clashes with a different saved schedule is still refused ----
{
  const db = mkDb();
  const old = build(db, 1);
  const other = build(db, 2);
  const date = dateOf(other, 'a');
  const before = structuredClone(db);
  assert.strictEqual(refusalOf(recordOutsideShift(db, as(db, 'admin'), { userId: 'a', date, outsideShiftTypeId: 'er', rebuildingScheduleId: old.id })),
    `conflict: That clashes with Ann's Day shift on ${date}: an outside shift needs the day to itself and 8 hours of rest either side.`);
  // Holding takes build schedules: Ann can't hold her own in someone's rebuild.
  assert.strictEqual(refusalOf(recordOutsideShift(db, as(db, 'a'), { date: dateOf(old, 'a'), outsideShiftTypeId: 'er', rebuildingScheduleId: old.id })),
    'forbidden: Admin access required.');
  assert.strictEqual(refusalOf(recordOutsideShift(db, as(db, 'admin'), { userId: 'a', date, outsideShiftTypeId: 'er', rebuildingScheduleId: 'nope' })),
    'not_found: Schedule not found.');
  assert.deepStrictEqual(db, before);
}

// A rebuild of `old` as the modal sends it, holding `held`.
const rebuildInput = (db: Db, old: Schedule, held: unknown[]) =>
  ({ id: old.id, expectedVersion: old.version, acknowledgedDiscards: false, shiftTypeIds: ['day'], people: people(db), heldOutsideShifts: held });

// ---- the rebuilt schedule is generated around held outside shifts, and saving saves them with it ----
{
  const db = mkDb();
  const old = build(db, 1);
  const date = dateOf(old, 'a');
  const held = value(recordOutsideShift(db, as(db, 'admin'), { userId: 'a', date, outsideShiftTypeId: 'er', rebuildingScheduleId: old.id }));
  const er = { userId: 'a', date, outsideShiftTypeId: 'er' };
  const rebuilt = value(rebuildSchedule(db, as(db, 'admin'), rebuildInput(db, old, [er])));
  assert.ok(!rebuilt.assignments.some((a) => a.userId === 'a' && a.date === date), 'Ann is off on her outside shift');
  assert.ok(rebuilt.assignments.some((a) => a.userId === 'b' && a.date === date), 'Ben covers it');
  assert.deepStrictEqual(savedOutside(db), [{ ...er, version: 1 }], 'saved with the rebuild');
  assert.ok(held.id);
}

// ---- an agent pass on a rebuild plans around held outside shifts and saves them with the agent version ----
const withKey: SchedulingAgent = { run: async () => {} };
{
  const db = mkDb();
  const old = build(db, 1);
  const date = dateOf(old, 'a');
  const er = { userId: 'a', date, outsideShiftTypeId: 'er' };
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old, [er]), withKey));
  assert.deepStrictEqual(db.outsideShifts, [], 'nothing saved before the admin chooses');
  const ctx = draftContextOf(db, run);
  // Moving Ann onto her held outside shift is refused, like any hard rule.
  const bens = run.assignments.find((a) => a.userId === 'b' && a.date === date)!;
  const onto = applyDraftMove(ctx, agentVersion(run), {
    kind: 'reassign', date, shiftTypeId: 'day', from: { kind: 'person', userId: 'b' }, to: { kind: 'person', userId: 'a' },
  });
  assert.ok(bens && !onto.ok, 'the agent cannot move Ann onto it');
  // The brief shows it as a busy time.
  const ann = agentFigures(ctx).people.find((p: { id: string }) => p.id === 'a') as { busy: { date: string }[] };
  assert.ok(ann.busy.some((b) => b.date === date), 'briefed as busy');
  assert.ok(recordAgentProgress(db, run.id, { status: 'finished' }));
  assert.ok(agentRunPreview(db, run).canSaveAgentVersion);
  value(saveAgentVersion(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(savedOutside(db), [{ ...er, version: 1 }], 'saved with the agent version');
}

// ---- cancelling (discarding the agent pass) drops held outside shifts; the old schedule is untouched ----
{
  const db = mkDb();
  const old = build(db, 1);
  const er = { userId: 'a', date: dateOf(old, 'a'), outsideShiftTypeId: 'er' };
  const before = structuredClone(db);
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old, [er]), withKey));
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(db.outsideShifts, []);
  assert.deepStrictEqual(db.schedules, before.schedules, 'the old schedule is untouched');
}

// ---- a held outside shift is checked again on save ----
{
  const db = mkDb();
  const old = build(db, 1);
  const date = dateOf(old, 'a');
  const er = { userId: 'a', date, outsideShiftTypeId: 'er' };
  // Refused up front as a record would be: a held one per date, and a must-off or preferred-off request.
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), rebuildInput(db, old, [er, er]))),
    'conflict: There is already an outside shift on that day. Remove it first.');
  assert.strictEqual(refusalOf(rebuildSchedule(db, as(db, 'admin'), rebuildInput(db, old, [{ ...er, outsideShiftTypeId: 'gone' }]))),
    'not_found: Outside shift type not found.');
  // Recorded on the same date by someone else since the draft was made: saving is refused, nothing changes.
  const draft = value(makeRebuildDraft(db, as(db, 'admin'), rebuildInput(db, old, [er])));
  db.outsideShifts!.push({ id: 'os-x', userId: 'a', date, outsideShiftTypeId: 'er', version: 1 });
  const before = structuredClone(db);
  assert.strictEqual(refusalOf(saveDraft(db, as(db, 'admin'), draft)),
    'conflict: There is already an outside shift on that day. Remove it first.');
  assert.deepStrictEqual(db, before);
}

console.log('All rebuild outside shift tests passed.');
