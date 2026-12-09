// The capacity check on the build confirmation: whether a schedule has enough
// counting seats left to fill for everyone's required shifts. A warning only;
// the generator builds the schedule either way.

import { isCountingShiftType, requiredShifts } from './settlement.js';
import { contractorShiftsOf, scheduleSlots, withoutContractorShifts } from './slots.js';
import type { Db, PersonValues, Slot } from './types.js';

export interface Capacity {
  seatsToFill: number;
  required: number; // the included people's required shifts, in total
}

// Seats to fill: the counting seats (standby excluded) of the included shift
// types on non-closed days, less the ones contractor shifts take. Required:
// each included person's required shifts (lowered to their shift maximum),
// added up. Included people are the keys of personValues.
export function scheduleCapacity(
  db: Pick<Db, 'shiftTypes' | 'holidays'>,
  schedule: {
    startDate: string;
    endDate: string;
    shiftTypeIds: string[];
    contractorShifts?: Slot[];
    personValues: Record<string, PersonValues>;
  }
): Capacity {
  const byId = new Map(db.shiftTypes.map((s) => [s.id, s]));
  const seatsToFill = withoutContractorShifts(scheduleSlots(db, schedule), contractorShiftsOf(schedule))
    .filter((s) => isCountingShiftType(byId.get(s.shiftTypeId))).length;
  const required = Object.values(schedule.personValues)
    .reduce((sum, v) => sum + requiredShifts({ requiredShifts: v.requiredShifts, maxShiftsOverride: v.shiftMaximum }), 0);
  return { seatsToFill, required };
}
