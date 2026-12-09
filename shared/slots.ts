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
  const closed = closedHolidayDates(db, startDate, endDate);
  return buildSlots(includedShiftTypes(db, schedule), startDate, endDate).filter((s) => !closed.has(s.date));
}

// The dates in the range that fall on a non-workable holiday.
export function closedHolidayDates(db: Pick<Db, 'holidays'>, startDate: string, endDate: string): Set<string> {
  return new Set(
    holidayDatesInRange((db.holidays || []).filter((h) => !h.workable), startDate, endDate).map((o) => o.date)
  );
}

// Which shift a seat belongs to: its date and shift type. Seats with the
// same key are interchangeable (one per person a shift needs).
export const seatKey = (s: Slot) => `${s.date}|${s.shiftTypeId}`;

// Why a contractor shift doesn't fit a seat: its day is a closed holiday, or
// its shift has no seat left (`seats`: how many it has that day; none on a
// day it isn't due, or for a shift type the schedule leaves out).
export type SeatMiss = { closed: true } | { closed: false; seats: number };

/**
 * Whether contractor shifts fit a schedule's seats, one at a time: the
 * returned `fit(c)` takes a free seat of c's shift on c's date and returns
 * null, or says why there is none (SeatMiss). The one place this rule lives:
 * the Build and Rebuild commands and a Rebuild's pre-fill go through it.
 */
export function contractorSeats(
  db: Pick<Db, 'shiftTypes' | 'holidays'>,
  schedule: { startDate: string; endDate: string; shiftTypeIds?: string[] | null }
): (c: Slot) => SeatMiss | null {
  const closed = closedHolidayDates(db, schedule.startDate, schedule.endDate);
  const seats = new Map<string, number>();
  for (const slot of scheduleSlots(db, schedule)) seats.set(seatKey(slot), (seats.get(seatKey(slot)) ?? 0) + 1);
  const taken = new Map<string, number>();
  return (c) => {
    if (closed.has(c.date)) return { closed: true };
    const key = seatKey(c);
    const n = taken.get(key) ?? 0;
    const max = seats.get(key) ?? 0;
    if (n >= max) return { closed: false, seats: max };
    taken.set(key, n + 1);
    return null;
  };
}

// A schedule's contractor shifts (data predating the field has none).
export const contractorShiftsOf = <C extends Slot = ContractorShift>(schedule: { contractorShifts?: C[] | null }): C[] =>
  schedule.contractorShifts ?? [];

// What a contractor shift shows: the contractor's name, or "Contractor".
export const contractorLabel = (c: { label?: string | null }) => c.label?.trim() || 'Contractor';

// The seats left once the contractor shifts take theirs: one slot of the same
// date and shift type removed per contractor shift.
export function withoutContractorShifts(slots: Slot[], contractorShifts: Slot[]): Slot[] {
  const taken = new Map<string, number>();
  for (const c of contractorShifts) taken.set(seatKey(c), (taken.get(seatKey(c)) ?? 0) + 1);
  return slots.filter((s) => {
    const key = seatKey(s);
    const n = taken.get(key) ?? 0;
    if (n === 0) return true;
    taken.set(key, n - 1);
    return false;
  });
}
