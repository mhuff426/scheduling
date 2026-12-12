// The never-worse comparison of a version with its generator draft (#122):
// tsx server/neverWorse.test.ts
import assert from 'assert';
import { compareWithDraft, versionMetrics } from './neverWorse.js';
import type { DraftVersion } from './draftMoves.js';
import type { Assignment, Db, ShiftType, TimeOff, User } from '../shared/types.js';

const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false };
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

console.log('neverWorse tests passed');

// ---- each side's figures for the preview ----
{
  // Ann owes 2 and holds 1 with no must-off day to charge: uncovered 1. One open shift.
  const db = mkDb();
  const version = mkDraft([at(D1, 'a'), at(D2, 'b'), at(D3, 'b')], 2, { unfilled: [{ date: D4, shiftTypeId: 'day' }] });
  assert.deepStrictEqual(versionMetrics({ db }, version), { openShifts: 1, vacationCharges: 0, uncoveredShortfall: 1 });
}
