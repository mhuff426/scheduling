// The capacity check on the build confirmation: how the counting seats left to
// fill compare with everyone's required shifts. Fewer seats is a warning (some
// people end up short); more is information (the rest are left open for
// people to pick up, ADR 0012). The generator builds the schedule either way.

import { isCountingShiftType, requiredShifts } from './settlement.js';
import { schedulableDays } from './dayFacts.js';
import { contractorShiftsOf, scheduleSlots, withoutContractorShifts } from './slots.js';
import type { Db, PersonValues, Slot } from './types.js';

export interface Capacity {
  seatsToFill: number;
  required: number; // the included people's required shifts, in total
}

// Seats to fill: the counting seats (standby excluded) of the included shift
// types on non-closed days, less the ones contractor shifts take. Required:
// each included person's required shifts (lowered to their schedulable
// days: no one can work more shifts than that, so
// outside-shift days and away days leave seats for others), added up.
// Included people are the keys of personValues; only their required shifts
// are read (there is no shift maximum, ADR 0012).
export function scheduleCapacity(
  db: Pick<Db, 'shiftTypes' | 'holidays' | 'users'> & Parameters<typeof schedulableDays>[0],
  schedule: {
    startDate: string;
    endDate: string;
    shiftTypeIds?: string[] | null; // left out, every shift type (scheduleSlots)
    contractorShifts?: Slot[];
    personValues: Record<string, Pick<PersonValues, 'requiredShifts'>>;
  }
): Capacity {
  const byId = new Map(db.shiftTypes.map((s) => [s.id, s]));
  const seats = withoutContractorShifts(scheduleSlots(db, schedule), contractorShiftsOf(schedule));
  const seatsToFill = seats.filter((s) => isCountingShiftType(byId.get(s.shiftTypeId))).length;
  const seatDates = new Set(seats.map((s) => s.date));
  const required = Object.entries(schedule.personValues).reduce((sum, [userId, v]) => {
    const owed = requiredShifts(v);
    const person = db.users.find((u) => u.id === userId);
    return sum + (person ? Math.min(owed, schedulableDays(db, person, schedule, seatDates)) : owed);
  }, 0);
  return { seatsToFill, required };
}

// The counting seats no one owes: those beyond the required shifts, left as
// open shifts for people to pick up. None when seats are fewer or equal.
export function seatsLeftOpen({ seatsToFill, required }: Capacity): number {
  return Math.max(0, seatsToFill - required);
}
