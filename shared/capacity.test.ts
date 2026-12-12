// tsx shared/capacity.test.ts
// The capacity check on the build confirmation: counting seats left to fill
// against the included people's required shifts.
import assert from 'assert';
import { scheduleCapacity } from './capacity.js';
import type { ContractorShift, Holiday, ShiftType } from './types.js';

const st = (id: string, standby = false, staffRequired = 1): ShiftType => ({
  id, name: id, startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired, standby, color: '#888888',
  allowedRoles: [],
});
const day = st('day');
const evening = st('evening', false, 2);
const standby = st('standby', true);
const shiftTypes = [day, evening, standby];
const holidays: Holiday[] = [];
// A Monday-to-Sunday week.
const week = { startDate: '2026-06-01', endDate: '2026-06-07' };
const pv = (requiredShifts: number | null, shiftMaximum: number | null = null) => ({ requiredShifts, shiftMaximum });

// ---- seats to fill: every counting seat of the included shift types; required: each included person's total
{
  const c = scheduleCapacity({ shiftTypes, holidays }, {
    ...week, shiftTypeIds: ['day', 'evening'], personValues: { a: pv(5), b: pv(6) },
  });
  assert.deepStrictEqual(c, { seatsToFill: 21, required: 11 }, '7 Day seats + 14 Evening seats; 5 + 6 required');
}

// ---- standby seats never count; contractor shifts take counting seats (standby ones change nothing)
{
  const contractorShifts: ContractorShift[] = [
    { date: '2026-06-01', shiftTypeId: 'day', label: 'Dana' },
    { date: '2026-06-02', shiftTypeId: 'day', label: null },
    { date: '2026-06-01', shiftTypeId: 'standby', label: null },
  ];
  const c = scheduleCapacity({ shiftTypes, holidays }, {
    ...week, shiftTypeIds: ['day', 'standby'], personValues: { a: pv(3) }, contractorShifts,
  });
  assert.deepStrictEqual(c, { seatsToFill: 5, required: 3 }, '7 Day seats - 2 contractor shifts; standby left out');
}

// ---- closed holidays have no seats to fill
{
  const closed: Holiday = { id: 'h', name: 'Closure', workable: false, recurrence: { type: 'one-off', date: '2026-06-03' } };
  const open: Holiday = { id: 'w', name: 'Staffed', workable: true, recurrence: { type: 'one-off', date: '2026-06-04' } };
  const c = scheduleCapacity({ shiftTypes, holidays: [closed, open] }, { ...week, shiftTypeIds: ['day'], personValues: {} });
  assert.deepStrictEqual(c, { seatsToFill: 6, required: 0 }, 'the closed day drops out; a workable holiday stays');
}

// ---- each person's required shifts are lowered to their maximum; none / Max 0 = no maximum; Required none = 0
{
  const c = scheduleCapacity({ shiftTypes, holidays }, {
    ...week, shiftTypeIds: ['day'],
    personValues: { capped: pv(6, 2), uncapped: pv(4, null), zeroMax: pv(3, 0), none: pv(null, 5) },
  });
  assert.strictEqual(c.required, 2 + 4 + 3 + 0);
}

console.log('All capacity tests passed.');
