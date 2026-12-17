// tsx shared/capacity.test.ts
// The capacity check on the build confirmation: counting seats left to fill
// against the included people's required shifts.
import assert from 'assert';
import { scheduleCapacity, seatsLeftOpen } from './capacity.js';
import type { ContractorShift, Holiday, OutsideShift, OutsideShiftType, ShiftType, User } from './types.js';

const st = (id: string, standby = false, staffRequired = 1): ShiftType => ({
  id, name: id, startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired, standby, color: '#888888',
  allowedRoles: [],
});
const day = st('day');
const evening = st('evening', false, 2);
const standby = st('standby', true);
const shiftTypes = [day, evening, standby];
const holidays: Holiday[] = [];
// No one on record: required shifts count as given.
const base = { shiftTypes, holidays, users: [] as User[], timeOff: [], awayTime: [], schedules: [] };
// A Monday-to-Sunday week.
const week = { startDate: '2026-06-01', endDate: '2026-06-07' };
// The capacity check reads only each person's required shifts: there is no
// shift maximum (ADR 0012).
const pv = (requiredShifts: number | null) => ({ requiredShifts });

// ---- seats to fill: every counting seat of the included shift types; required: each included person's total
{
  const c = scheduleCapacity(base, {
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
  const c = scheduleCapacity(base, {
    ...week, shiftTypeIds: ['day', 'standby'], personValues: { a: pv(3) }, contractorShifts,
  });
  assert.deepStrictEqual(c, { seatsToFill: 5, required: 3 }, '7 Day seats - 2 contractor shifts; standby left out');
}

// ---- closed holidays have no seats to fill
{
  const closed: Holiday = { id: 'h', name: 'Closure', workable: false, recurrence: { type: 'one-off', date: '2026-06-03' } };
  const open: Holiday = { id: 'w', name: 'Staffed', workable: true, recurrence: { type: 'one-off', date: '2026-06-04' } };
  const c = scheduleCapacity({ ...base, holidays: [closed, open] }, { ...week, shiftTypeIds: ['day'], personValues: {} });
  assert.deepStrictEqual(c, { seatsToFill: 6, required: 0 }, 'the closed day drops out; a workable holiday stays');
}

// ---- each person's required shifts count in full; Required none = 0
{
  const c = scheduleCapacity(base, {
    ...week, shiftTypeIds: ['day'],
    personValues: { a: pv(6), b: pv(4), none: pv(null) },
  });
  assert.strictEqual(c.required, 6 + 4 + 0);
}

// ---- seats left open: counting seats beyond the required shifts, left for
// people to pick up. Standby seats and contractor shifts never count.
{
  const contractorShifts: ContractorShift[] = [
    { date: '2026-06-01', shiftTypeId: 'evening', label: null },
    { date: '2026-06-02', shiftTypeId: 'evening', label: 'Dana' },
    { date: '2026-06-03', shiftTypeId: 'standby', label: null },
  ];
  const c = scheduleCapacity(base, {
    ...week, shiftTypeIds: ['day', 'evening', 'standby'], contractorShifts,
    personValues: { a: pv(5), b: pv(6), c: pv(null) },
  });
  assert.deepStrictEqual(c, { seatsToFill: 19, required: 11 }, '7 Day + 14 Evening - 2 contractor shifts; 7 standby seats left out');
  assert.strictEqual(seatsLeftOpen(c), 8, '19 seats, 11 required shifts: 8 left open');
  // Fewer seats than required shifts, or exactly enough: none left open.
  assert.strictEqual(seatsLeftOpen({ seatsToFill: 28, required: 30 }), 0);
  assert.strictEqual(seatsLeftOpen({ seatsToFill: 28, required: 28 }), 0);
  assert.strictEqual(seatsLeftOpen({ seatsToFill: 223, required: 176 }), 47);
}

// ---- schedulable days: no one can work more shifts than they have
// schedulable days, so each person's required shifts count only up to those.
// Outside-shift days aren't schedulable (nor are away days, affordable
// must-off days or days before a start date); days with no seat don't count.
{
  const user = (id: string, extra: Partial<User> = {}): User => ({ id, name: id, roles: [], vacationDays: 10, color: '#888', ...extra });
  const er: OutsideShiftType = { id: 'ost-er', name: 'ER', startTime: '19:00', endTime: '07:00', allowedRoles: [] };
  const outside = (userId: string, date: string, i: number): OutsideShift => ({ id: `os${i}`, userId, date, outsideShiftTypeId: 'ost-er' });
  const db = {
    ...base, users: [user('ann'), user('ben'), user('cy', { startDate: '2026-06-06' })], schedules: [],
    timeOff: [{ id: 't1', userId: 'ben', date: '2026-06-02', type: 'vacation' as const }],
    awayTime: [{ id: 'aw1', userId: 'ben', start: '2026-06-03', end: '2026-06-04' }],
    outsideShiftTypes: [er],
    // Ann: 3 ER nights in the week, one the day before it (doesn't count).
    outsideShifts: ['2026-05-31', '2026-06-01', '2026-06-03', '2026-06-05'].map((d, i) => outside('ann', d, i)),
  };
  const c = scheduleCapacity(db, { ...week, shiftTypeIds: ['day'], personValues: { ann: pv(7), ben: pv(7), cy: pv(7) } });
  assert.deepStrictEqual(c, { seatsToFill: 7, required: 4 + 4 + 2 }, 'Ann 4 days, Ben 4 (a must-off day, 2 away), Cy 2 (starts the 6th)');
  // A day with no seat isn't schedulable: a Monday-only shift has one day.
  const monday: ShiftType = { ...day, id: 'mon', frequency: 'weekly', dayOfWeek: 1 };
  const c2 = scheduleCapacity({ ...db, shiftTypes: [...shiftTypes, monday] }, { ...week, shiftTypeIds: ['mon'], personValues: { ann: pv(3), ben: pv(3) } });
  assert.deepStrictEqual(c2, { seatsToFill: 1, required: 0 + 1 }, 'Ann has an ER night on Monday the 1st; Ben works it');
}

console.log('All capacity tests passed.');
