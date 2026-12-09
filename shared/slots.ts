// The seats a schedule has: which shift types it includes, and the concrete
// slots (one per seat) those expand to over its dates. Pure local-time date
// math shared by the server (generator, summaries) and the client (the
// Schedule tab and the build-schedule modal).

import { addDaysLocal } from './blocks.js';
import { holidayDatesInRange } from './holidays.js';
import type { ContractorShift, Db, ShiftType, Slot } from './types.js';

const dayOfWeek = (date: string) => new Date(date + 'T00:00:00').getDay();

// Every due shift of `shiftTypes` over the dates, one slot per seat.
export function buildSlots(shiftTypes: ShiftType[], startDate: string, endDate: string): Slot[] {
  const slots: Slot[] = [];
  for (let date = startDate; date <= endDate; date = addDaysLocal(date, 1)) {
    for (const st of shiftTypes) {
      const due =
        st.frequency === 'daily' ||
        (st.frequency === 'weekly' && dayOfWeek(date) === Number(st.dayOfWeek));
      if (!due) continue;
      const headcount = Math.max(1, Number(st.staffRequired) || 1);
      for (let i = 0; i < headcount; i++) {
        slots.push({ date, shiftTypeId: st.id });
      }
    }
  }
  return slots;
}

// A schedule's included shift types, in shift-type definition order (data
// predating the field includes every shift type).
export function includedShiftTypes(
  db: Pick<Db, 'shiftTypes'>, schedule: { shiftTypeIds?: string[] | null }
): ShiftType[] {
  const ids = schedule.shiftTypeIds;
  if (!Array.isArray(ids)) return db.shiftTypes;
  return db.shiftTypes.filter((s) => ids.includes(s.id));
}

// The slots a schedule over this range has: every due shift of its included
// shift types, except on non-workable holidays (the org is closed: no shifts
// that day). Holidays recur, so each rule resolves to concrete dates within
// the range.
export function scheduleSlots(
  db: Pick<Db, 'shiftTypes' | 'holidays'>,
  schedule: { startDate: string; endDate: string; shiftTypeIds?: string[] | null }
): Slot[] {
  const { startDate, endDate } = schedule;
  const closedHolidays = new Set(
    holidayDatesInRange((db.holidays || []).filter((h) => !h.workable), startDate, endDate).map((o) => o.date)
  );
  return buildSlots(includedShiftTypes(db, schedule), startDate, endDate).filter((s) => !closedHolidays.has(s.date));
}

// A schedule's contractor shifts (data predating the field has none).
export const contractorShiftsOf = (schedule: { contractorShifts?: ContractorShift[] | null }): ContractorShift[] =>
  schedule.contractorShifts ?? [];

// What a contractor shift shows: the contractor's name, or "Contractor".
export const contractorLabel = (c: { label?: string | null }) => c.label?.trim() || 'Contractor';

// The seats left once the contractor shifts take theirs: one slot of the same
// date and shift type removed per contractor shift.
export function withoutContractorShifts(slots: Slot[], contractorShifts: Slot[]): Slot[] {
  const taken = new Map<string, number>();
  for (const c of contractorShifts) {
    const key = `${c.date}|${c.shiftTypeId}`;
    taken.set(key, (taken.get(key) ?? 0) + 1);
  }
  return slots.filter((s) => {
    const key = `${s.date}|${s.shiftTypeId}`;
    const n = taken.get(key) ?? 0;
    if (n === 0) return true;
    taken.set(key, n - 1);
    return false;
  });
}
