// Smoke test: tsx client/src/buildDraft.test.ts
// The build-schedule modal's draft and retired shift types (ADR 0009): never
// offered, and dropped with a notice from a Rebuild's pre-fill or an open
// draft when the type is retired.
import assert from 'assert';
import { newDraft, rebuildDraft, stepProblem, withoutRetired } from './buildDraft.js';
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

console.log('buildDraft tests passed');
