// Smoke test: tsx client/src/buildDraft.test.ts
// The build-schedule modal's draft and retired shift types (ADR 0009): never
// offered, and dropped with a notice from a Rebuild's pre-fill or an open
// draft when the type is retired.
import assert from 'assert';
import {
  STEPS, buildRequest, changedFrom, newDraft, outsideShiftSummary, outsideShiftsWithHeld, rebuildDraft, rebuildRequest, stepProblem, withoutRetired,
} from './buildDraft.js';
import type { AppState, Schedule, ShiftType, User } from '../../shared/types.js';

const st = (id: string, name: string, extra: Partial<ShiftType> = {}): ShiftType => ({
  id, name, startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false,
  color: '#888888', ...extra,
});
const user: User = { id: 'a', name: 'Ann', roles: ['role-employee'], vacationDays: 10, color: '#888' };
const mkDb = (shiftTypes: ShiftType[]): AppState => ({
  users: [user], roles: [], shiftTypes, settings: { maxVacationPerDay: 2 }, timeOff: [], schedules: [],
  trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
});
const blocks = [{ index: 0, startDate: '2099-01-01', endDate: '2099-01-14' }];
const schedule: Schedule = {
  id: 'sch', startDate: '2099-01-01', endDate: '2099-01-14', createdAt: '2099-01-01T00:00:00Z', version: 1,
  userIds: ['a'], shiftTypeIds: ['day', 'night', 'backup'],
  assignments: [], unfilled: [], counts: {}, warnings: [],
  contractorShifts: [{ date: '2099-01-02', shiftTypeId: 'night', label: 'Acme' }, { date: '2099-01-02', shiftTypeId: 'day', label: null }],
};

// A new Build includes every shift type except the retired ones.
{
  const db = mkDb([st('day', 'Day'), st('night', 'Night', { retired: true })]);
  assert.deepStrictEqual(newDraft(db, blocks).shiftTypeIds, ['day']);
}

// With only retired types there's nothing to build.
{
  const db = mkDb([st('night', 'Night', { retired: true })]);
  assert.strictEqual(stepProblem('block', newDraft(db, blocks), db), 'Add a shift type first.');
}

// The People step sets only each person's required shifts (no Max): a row
// starts from their usual value, a change from it is marked, and Run sends
// just the required shifts.
{
  const db = { ...mkDb([st('day', 'Day')]), users: [{ ...user, requiredShifts: 6 }] };
  const draft = newDraft(db, blocks);
  assert.deepStrictEqual(draft.people.a, { included: true, required: '6' });
  assert.strictEqual(changedFrom(db.users[0], draft.people.a), undefined, 'unchanged');
  draft.people.a.required = '4';
  assert.strictEqual(changedFrom(db.users[0], draft.people.a), 6, 'changed from her usual 6');
  assert.deepStrictEqual(buildRequest(draft, db).people, [{ userId: 'a', requiredShifts: 4 }]);
  draft.people.a.required = '-1';
  assert.strictEqual(stepProblem('people', draft, db), 'Required must be a whole number of 0 or more, or blank.');
  // A Rebuild starts from the schedule's own required shifts.
  const { draft: rebuilt } = rebuildDraft(db, { ...schedule, personValues: { a: { requiredShifts: 2 } } });
  assert.deepStrictEqual(rebuilt.people.a, { included: true, required: '2' });
}

// A Rebuild drops the retired types it included, and their contractor
// shifts, with a notice; deleted types keep their own notice.
{
  const db = mkDb([st('day', 'Day'), st('night', 'Night', { retired: true })]);
  const { draft, notices } = rebuildDraft(db, schedule);
  assert.deepStrictEqual(draft.shiftTypeIds, ['day']);
  assert.deepStrictEqual(draft.contractorShifts.map((c) => c.shiftTypeId), ['day']);
  assert.deepStrictEqual(notices, [
    '1 retired shift type left out', '1 deleted shift type left out', '1 contractor shift removed (no seat left for them)',
  ]);
}

// An open draft whose type is retired meanwhile drops it, and its contractor
// shifts, with the notice; nothing retired, nothing changes.
{
  const db = mkDb([st('day', 'Day'), st('night', 'Night'), st('eve', 'Eve')]);
  const draft = {
    ...newDraft(db, blocks),
    contractorShifts: [{ date: '2099-01-02', shiftTypeId: 'night', label: '' }, { date: '2099-01-02', shiftTypeId: 'day', label: '' }],
  };
  assert.deepStrictEqual(withoutRetired(draft, db), { draft, notice: '' });
  const later = mkDb([st('day', 'Day'), st('night', 'Night', { retired: true }), st('eve', 'Eve', { retired: true })]);
  const { draft: next, notice } = withoutRetired(draft, later);
  assert.deepStrictEqual(next.shiftTypeIds, ['day']);
  assert.deepStrictEqual(next.contractorShifts.map((c) => c.shiftTypeId), ['day']);
  assert.strictEqual(notice, '2 retired shift types left out · 1 contractor shift removed');
}

// The steps run Block, People, Outside shifts, Contractors, Confirm.
assert.deepStrictEqual(STEPS.map((s) => s.title), ['Block and shift types', 'People', 'Outside shifts', 'Contractor shifts', 'Confirmation']);

// The Outside shifts step: each included person's outside shifts in the block
// and their Required as typed; flagged short when their schedulable days fall
// below the shifts they owe. People left out aren't listed.
{
  const ann: User = { ...user, id: 'a', name: 'Ann' };
  const bo: User = { ...user, id: 'b', name: 'Bo' };
  const cy: User = { ...user, id: 'c', name: 'Cy' };
  const db: AppState = {
    ...mkDb([st('day', 'Day')]), users: [ann, bo, cy],
    outsideShiftTypes: [{ id: 'er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }],
    outsideShifts: [
      ...['2099-01-02', '2099-01-03', '2099-01-04', '2099-01-10'].map((date, i) => ({ id: `oa${i}`, userId: 'a', date, outsideShiftTypeId: 'er' })),
      { id: 'ob', userId: 'b', date: '2099-01-05', outsideShiftTypeId: 'er' },
      { id: 'oc', userId: 'c', date: '2099-01-05', outsideShiftTypeId: 'er' },
    ],
  };
  const week = { startDate: '2099-01-01', endDate: '2099-01-07' };
  const draft = newDraft(db, [{ index: 0, ...week }]);
  draft.people.a.required = '5';
  draft.people.b.required = '2';
  draft.people.c.included = false;
  assert.deepStrictEqual(
    outsideShiftSummary(draft, db, week).map((r) => ({ id: r.user.id, outside: r.outsideShifts, required: r.required, short: r.short })),
    [
      { id: 'a', outside: 3, required: '5', short: true }, // 4 schedulable days, owes 5
      { id: 'b', outside: 1, required: '2', short: false },
    ]
  );
  // Lowered to 4, Ann can work every shift she owes.
  draft.people.a.required = '4';
  assert.strictEqual(outsideShiftSummary(draft, db, week)[0].short, false);
}

// A Rebuild's held outside shifts (#149) are shown with the saved ones,
// marked held, count on the step's lines, and go with the Run request.
{
  const db: AppState = {
    ...mkDb([st('day', 'Day')]),
    outsideShiftTypes: [{ id: 'er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }],
    outsideShifts: [{ id: 'o1', userId: 'a', date: '2099-01-02', outsideShiftTypeId: 'er' }],
  };
  const week = { startDate: '2099-01-01', endDate: '2099-01-07' };
  const { draft } = rebuildDraft(db, { ...schedule, shiftTypeIds: ['day'], contractorShifts: [] });
  const held = { userId: 'a', date: '2099-01-03', outsideShiftTypeId: 'er' };
  draft.heldOutsideShifts = [held];
  assert.deepStrictEqual(outsideShiftsWithHeld(draft, db).map((o) => [o.date, !!o.held]), [['2099-01-02', false], ['2099-01-03', true]]);
  assert.strictEqual(outsideShiftSummary(draft, db, week)[0].outsideShifts, 2);
  assert.deepStrictEqual(rebuildRequest(draft, db, 1, false).heldOutsideShifts, [held]);
  assert.deepStrictEqual(rebuildRequest({ ...draft, heldOutsideShifts: undefined }, db, 1, false).heldOutsideShifts, []);
}

console.log('buildDraft tests passed');
