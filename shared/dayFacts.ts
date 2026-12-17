// Day facts (GLOSSARY.md, "Eligibility" and "Schedulable day"): what a
// person's days hold that the eligibility check and the schedulable-day count
// read: must-off days and their affordability, away time, start dates and
// outside shifts. Shared, because the browser's build confirmation counts
// schedulable days by the same rule as the generator. Each function takes
// only the slice of state it reads.

import { addDaysLocal } from './blocks.js';
import { vacationYearOf, vacationYearsOf, yearBalance } from './settlement.js';
import type { Db, Schedule, ShiftType, User } from './types.js';

// What the time rules read of a shift type or an outside shift type.
export type Timed = Pick<ShiftType, 'startTime' | 'endTime'>;

// One occurrence of something timed: a shift type's or an outside shift
// type's times on a date.
export type Occurrence = Timed & { date: string };

// `timed`'s times on `date`.
export const occurrenceOf = (date: string, { startTime, endTime }: Timed): Occurrence => ({ date, startTime, endTime });

export interface DayFacts {
  mustOff(date: string): { affordable: boolean } | null;
  isAway(date: string): boolean;
  // The person's outside shift on `date` (at most one a date), on any date,
  // not only the schedule's: one just outside it still needs its rest.
  outsideShift(date: string): Occurrence | undefined;
  // The person's outside shifts within two dates of `date`: the only ones
  // that can come within 8 hours of a shift on it.
  outsideShiftsNear(date: string): readonly Occurrence[];
}

export type OutsideShiftFacts = Pick<DayFacts, 'outsideShift' | 'outsideShiftsNear'>;

// How far from a date an outside shift can still come within 8 hours of a
// shift on it: nothing lasts more than 24 hours, so two dates either side.
const NEAR_DAYS = 2;

// The outside-shift day facts for one person's outside shifts, indexed once
// so each question is a single lookup (the generator asks many thousands).
export function outsideShiftFacts(occurrences: Iterable<Occurrence>): OutsideShiftFacts {
  const on = new Map<string, Occurrence>();
  const near = new Map<string, Occurrence[]>();
  for (const o of occurrences) {
    on.set(o.date, o);
    for (let k = -NEAR_DAYS; k <= NEAR_DAYS; k++) {
      const d = addDaysLocal(o.date, k);
      near.set(d, [...(near.get(d) ?? []), o]);
    }
  }
  const none: readonly Occurrence[] = [];
  return { outsideShift: (date) => on.get(date), outsideShiftsNear: (date) => near.get(date) ?? none };
}

// True if the user has a start date and `date` is before it (not yet onboarded).
export function isBeforeStart(user: User, date: string): boolean {
  return !!user.startDate && date < user.startDate;
}

// True if `date` falls inside any of the user's admin-set away ranges
// (inclusive). Away time blocks scheduling but never costs vacation.
export function isAway(db: Pick<Db, 'awayTime'>, userId: string, date: string): boolean {
  return db.awayTime.some((a) => a.userId === userId && a.start <= date && date <= a.end);
}

// Unaffordable must-off days: in each vacation year the schedule spans, when
// the person's must-off days in the schedule falling in that year outnumber
// their year balance for it, all of that year's must-off days are
// unaffordable. The generator and the live check below share this rule.
export function unaffordableMustOffDays(
  mustOffDates: string[], schedule: { startDate: string; endDate: string }, yearBalanceOf: (year: number) => number
): Set<string> {
  const out = new Set<string>();
  for (const y of vacationYearsOf(schedule)) {
    const inYear = mustOffDates.filter((d) => vacationYearOf(d) === y);
    if (inYear.length > yearBalanceOf(y)) for (const d of inYear) out.add(d);
  }
  return out;
}

// A schedulable day (GLOSSARY.md): a day in the schedule with at least one
// shift, where the person has started, isn't on away time, has no outside
// shift and has no must-off day other than an unaffordable one. The
// generator's look-ahead and the schedule summary's charge warning both count
// days with this.
export function isSchedulableDay(person: User, date: string, facts: DayFacts, hasShift: boolean): boolean {
  if (!hasShift || isBeforeStart(person, date) || facts.isAway(date) || facts.outsideShift(date)) return false;
  const off = facts.mustOff(date);
  return !off || !off.affordable;
}

// A person's outside-shift day facts: each outside shift at its outside shift
// type's times. One whose type is gone protects nothing (deleting a type with
// future outside shifts is refused, so only past ones can be left so).
export function outsideShiftFactsOf(
  db: Pick<Db, 'outsideShifts' | 'outsideShiftTypes'>, userId: string
): OutsideShiftFacts {
  const types = new Map((db.outsideShiftTypes ?? []).map((t) => [t.id, t]));
  const mine: Occurrence[] = [];
  for (const o of db.outsideShifts ?? []) {
    const t = o.userId === userId ? types.get(o.outsideShiftTypeId) : undefined;
    if (t) mine.push(occurrenceOf(o.date, t));
  }
  return outsideShiftFacts(mine);
}

export type FactsSchedule = Pick<Schedule, 'startDate' | 'endDate'> & Partial<Pick<Schedule, 'id' | 'vacationCharges'>>;

// Day facts read straight from the db, for trades and reassign. Affordability
// is recomputed live: year balances from every schedule as they stand now,
// leaving out `schedule`'s own vacation charges (so settling a schedule
// doesn't change which of its must-off days are protected).
export function dbDayFacts(
  db: Pick<Db, 'timeOff' | 'awayTime' | 'schedules' | 'outsideShifts' | 'outsideShiftTypes'>,
  person: Pick<User, 'id' | 'vacationDays'>, schedule: FactsSchedule
): DayFacts {
  const mustOff = new Set(
    db.timeOff.filter((t) => t.userId === person.id && t.type === 'vacation').map((t) => t.date)
  );
  const inSchedule = [...mustOff].filter((d) => schedule.startDate <= d && d <= schedule.endDate);
  const isThis = (s: (typeof db.schedules)[number]) => s === schedule || (schedule.id !== undefined && s.id === schedule.id);
  const others = { schedules: db.schedules.map((s) => (isThis(s) ? { ...s, vacationCharges: [] } : s)) };
  const unaffordable = unaffordableMustOffDays(inSchedule, schedule, (y) => yearBalance(others, person, y).balance);
  return {
    mustOff: (date) => (mustOff.has(date) ? { affordable: !unaffordable.has(date) } : null),
    isAway: (date) => isAway(db, person.id, date),
    ...outsideShiftFactsOf(db, person.id),
  };
}


// How many schedulable days `person` has in `schedule`, whose seats (after
// contractor shifts) fall on `seatDates`: the most shifts they could work in
// it.
export function schedulableDays(
  db: Parameters<typeof dbDayFacts>[0], person: User, schedule: FactsSchedule, seatDates: Set<string>
): number {
  const facts = dbDayFacts(db, person, schedule);
  let n = 0;
  for (let d = schedule.startDate; d <= schedule.endDate; d = addDaysLocal(d, 1))
    if (isSchedulableDay(person, d, facts, seatDates.has(d))) n++;
  return n;
}
