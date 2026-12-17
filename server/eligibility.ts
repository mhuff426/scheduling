// Shift eligibility: may this person take this shift? One check, used by the
// generator, admin reassign and trades, each passing its own policy (ADR 0001).
// Terms follow GLOSSARY.md, "Eligibility".

import { addDaysLocal } from '../shared/blocks.js';
import { hasRequiredRole } from '../shared/roles.js';
import {
  isCountingShiftType, personOnSchedule, settleSchedule, shiftMaximum, vacationYearOf, vacationYearsOf, yearBalance,
  type Settlement,
} from '../shared/settlement.js';
import type { Assignment, Db, Schedule, ShiftType, Slot, User } from '../shared/types.js';
import type { EligibilityWarning } from '../shared/confirmation.js';

export type LimitAction = 'block' | 'warn' | 'ignore';

// What a policy does with each limit. Hard rules always block and aren't
// part of a policy.
export interface EligibilityPolicy {
  affordableMustOff: LimitAction;
  unaffordableMustOff: LimitAction;
  consecutiveNightLimit: LimitAction;
  shiftMaximum: LimitAction;
}

// The generator may schedule over an unaffordable must-off day (and honours it
// where coverage allows, through its own ranking).
export const GENERATOR_POLICY: EligibilityPolicy = {
  affordableMustOff: 'block',
  unaffordableMustOff: 'ignore',
  consecutiveNightLimit: 'block',
  shiftMaximum: 'block',
};
// An admin may do anything the generator could have done: an unaffordable
// must-off day is open to them, after confirming. An affordable one stays the
// person's own. An admin overriding the generator may go past its limits,
// after confirming.
export const ADMIN_REASSIGN_POLICY: EligibilityPolicy = {
  affordableMustOff: 'block',
  unaffordableMustOff: 'warn',
  consecutiveNightLimit: 'warn',
  shiftMaximum: 'warn',
};
// In a trade the person taking the shift decides: their own must-off day only
// warns them (they confirm), and the generator's limits don't apply. Picked-up
// shifts are "extra" by design.
export const TRADE_POLICY: EligibilityPolicy = {
  affordableMustOff: 'warn',
  unaffordableMustOff: 'warn',
  consecutiveNightLimit: 'ignore',
  shiftMaximum: 'ignore',
};

// What a person holds, as the check sees it. Adapters decide where it comes
// from (a schedule's assignments, or the generator's live indexes).
export interface HeldShifts {
  // The shift held on `date`, if any.
  on(date: string): Assignment | undefined;
  // Every shift the person holds (the rest check skips the far ones).
  all(): Iterable<Assignment>;
  // How many counting shifts (standby excluded) the person holds.
  countingShifts(): number;
}

export interface DayFacts {
  mustOff(date: string): { affordable: boolean } | null;
  isAway(date: string): boolean;
}

export interface EligibilityInput {
  person: User;
  date: string;
  shiftType: ShiftType;
  held: HeldShifts;
  facts: DayFacts;
  shiftTypes: Record<string, ShiftType>;
  policy: EligibilityPolicy;
  // How blocking reasons and warnings name the person: their name, unless the
  // caller words them otherwise (the agent pass sees people only by opaque
  // id, ADR 0007).
  name?: string;
}

export type Eligibility =
  | { eligible: true; warnings: EligibilityWarning[] }
  | { eligible: false; reason: string };

// Confirmation contract (../shared/confirmation.ts): a mutation that produces
// warnings is refused until the request confirms every warning it now
// triggers, by message. Checked afresh on every request, so a warning that
// appeared since (even one of a kind already confirmed) is refused again.
export function needsConfirmation(warnings: EligibilityWarning[], confirmedWarnings: string[]): boolean {
  return warnings.some((w) => !confirmedWarnings.includes(w.message));
}

// A request body's `confirmedWarnings`, read once at the route: the messages
// it confirms (anything that isn't a list of strings confirms nothing).
export function parseConfirmedWarnings(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string') : [];
}

// True if the user holds a role allowed to fill this shift type (shared with
// the browser, which offers outside shift types by the same rule).
export { hasRequiredRole };

// True if the user has a start date and `date` is before it (not yet onboarded).
export function isBeforeStart(user: User, date: string): boolean {
  return !!user.startDate && date < user.startDate;
}

// True if `date` falls inside any of the user's admin-set away ranges
// (inclusive). Away time blocks scheduling but never costs vacation.
export function isAway(db: Pick<Db, 'awayTime'>, userId: string, date: string): boolean {
  return db.awayTime.some((a) => a.userId === userId && a.start <= date && date <= a.end);
}

const REST_MINUTES = 8 * 60;

// What the time rules read of a shift type or an outside shift type.
type Timed = Pick<ShiftType, 'startTime' | 'endTime'>;

// A shift is "overnight" when it crosses midnight into sleeping hours. A shift
// ending exactly at midnight (e.g. 16:00–00:00) is late, but not overnight.
// Shift types and outside shift types alike: anything with its times.
export function isOvernight(st: Timed) {
  return st.endTime <= st.startTime && st.endTime !== '00:00';
}

// Concrete start/end of one occurrence, in epoch minutes (local clock).
export function shiftBounds(date: string, st: Timed): number[] {
  const start = new Date(`${date}T${st.startTime}:00`).getTime() / 60000;
  let end = new Date(`${date}T${st.endTime}:00`).getTime() / 60000;
  if (st.endTime <= st.startTime) end += 24 * 60;
  return [start, end];
}

// One occurrence of something timed: a shift type's or an outside shift
// type's times on a date.
export type Occurrence = Timed & { date: string };

// True when two occurrences leave less than REST_MINUTES between them, in
// either order (overlapping ones leave none).
export function tooLittleRest(a: Occurrence, b: Occurrence): boolean {
  const [s, e] = shiftBounds(a.date, a);
  const [s2, e2] = shiftBounds(b.date, b);
  return !(s >= e2 + REST_MINUTES || e + REST_MINUTES <= s2);
}

// The outside-shift rule (GLOSSARY.md "Outside shift"): one of our shifts and
// an outside shift of the same person clash when they fall on the same date,
// or leave less than 8 hours of rest either side. The one test every path
// shares: recording an outside shift, eligibility, and saving a schedule.
export function clashes(a: Occurrence, b: Occurrence): boolean {
  return a.date === b.date || tooLittleRest(a, b);
}

// True when a new occurrence of `st` on `date` leaves at least REST_MINUTES
// on both sides of every shift the user already holds.
export function restOk(heldAssignments: Iterable<Assignment>, shiftById: Record<string, ShiftType>, date: string, st: ShiftType): boolean {
  for (const a of heldAssignments) {
    const held = shiftById[a.shiftTypeId];
    if (!held) continue;
    if (tooLittleRest({ date, startTime: st.startTime, endTime: st.endTime }, { date: a.date, startTime: held.startTime, endTime: held.endTime }))
      return false;
  }
  return true;
}

const prevDay = (date: string) => addDaysLocal(date, -1);

// Consecutive days held on ANY overnight shift, ending the day before `date`.
function overnightRunBefore(held: Pick<HeldShifts, 'on'>, shiftById: Record<string, ShiftType>, date: string) {
  let len = 0;
  let cur = prevDay(date);
  for (;;) {
    const a = held.on(cur);
    if (!a) break;
    const st = shiftById[a.shiftTypeId];
    if (!st || !isOvernight(st)) break;
    len++;
    cur = prevDay(cur);
  }
  return len;
}

// Would `st` on `date` keep the person within their consecutive-night limit
// (all overnight types counted together)?
export function withinConsecutiveNightLimit(person: User, held: Pick<HeldShifts, 'on'>, shiftById: Record<string, ShiftType>, date: string, st: ShiftType) {
  if (!isOvernight(st)) return true;
  const limit = Number(person.maxConsecutiveNights);
  if (!Number.isFinite(limit) || limit <= 0) return true;
  return overnightRunBefore(held, shiftById, date) + 1 <= limit;
}

const blocked = (reason: string): Eligibility => ({ eligible: false, reason });

export function checkEligibility(input: EligibilityInput): Eligibility {
  const { person, date, shiftType, held, facts, shiftTypes, policy } = input;
  // Messages name the person as the caller asked.
  const name = input.name ?? person.name;
  const warnings: EligibilityWarning[] = [];
  // A limit the policy blocks on returns its reason; `warn` collects it.
  const limit = (action: LimitAction, kind: EligibilityWarning['kind'], message: string): Eligibility | null => {
    if (action === 'block') return blocked(message);
    if (action === 'warn') warnings.push({ kind, message });
    return null;
  };

  if (!hasRequiredRole(person, shiftType))
    return blocked(`${name} doesn't have a role allowed for that shift.`);
  const off = facts.mustOff(date);
  if (off) {
    const action = off.affordable ? policy.affordableMustOff : policy.unaffordableMustOff;
    // Blocked or warned, the message names the day.
    const r = limit(action, 'must-off day', `${date} is one of ${name}'s must-off days.`);
    if (r) return r;
  }
  if (isBeforeStart(person, date))
    return blocked(`${name} hasn't started yet (starts ${person.startDate}).`);
  if (facts.isAway(date)) return blocked(`${name} is on away time that day.`);
  if (held.on(date)) return blocked(`${name} already works a shift that day.`);
  if (!restOk(held.all(), shiftTypes, date, shiftType))
    return blocked(`${name} would have less than 8 hours of rest around that shift.`);
  if (!withinConsecutiveNightLimit(person, held, shiftTypes, date, shiftType)) {
    const r = limit(policy.consecutiveNightLimit, 'consecutive-night limit',
      `${name} would exceed their ${person.maxConsecutiveNights}-night limit on consecutive overnight shifts.`);
    if (r) return r;
  }
  // Only counting shifts count toward the shift maximum.
  const max = shiftMaximum(person);
  if (isCountingShiftType(shiftType) && held.countingShifts() + 1 > max) {
    const r = limit(policy.shiftMaximum, 'shift maximum',
      `${name} is already at their maximum of ${max} shifts for this schedule.`);
    if (r) return r;
  }
  return { eligible: true, warnings };
}

// Held-shifts view over a schedule's assignments, leaving out `givingUp` (the
// shifts the person hands over in the same move). Used by trades and reassign.
export function scheduleHeldShifts(
  assignments: Assignment[], userId: string, shiftTypes: Record<string, ShiftType>, givingUp: Assignment[] = []
): HeldShifts {
  const mine = assignments.filter((a) => a.userId === userId && !givingUp.includes(a));
  const byDate = new Map(mine.map((a) => [a.date, a]));
  return {
    on: (date) => byDate.get(date),
    all: () => mine,
    countingShifts: () => mine.filter((a) => isCountingShiftType(shiftTypes[a.shiftTypeId])).length,
  };
}

// The generator's live per-person indexes, keyed by person id. Read on every
// call, so the view follows the schedule as it fills in.
interface Lookup<V> { get(key: string): V | undefined }
export interface HeldShiftIndexes {
  list: Lookup<Assignment[]>;
  byDate: Lookup<Lookup<Assignment>>;
  counts: Lookup<number>;
}

// Held-shifts view over the generator's indexes: O(1) per question, so the
// generator keeps its speed.
export function indexedHeldShifts(userId: string, { list, byDate, counts }: HeldShiftIndexes): HeldShifts {
  return {
    on: (date) => byDate.get(userId)?.get(date),
    all: () => list.get(userId) ?? [],
    countingShifts: () => counts.get(userId) ?? 0,
  };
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
// shift, where the person has started, isn't on away time and has no must-off
// day other than an unaffordable one. The generator's look-ahead and the
// schedule summary's charge warning both count days with this.
export function isSchedulableDay(person: User, date: string, facts: DayFacts, hasShift: boolean): boolean {
  if (!hasShift || isBeforeStart(person, date) || facts.isAway(date)) return false;
  const off = facts.mustOff(date);
  return !off || !off.affordable;
}

type FactsSchedule = Pick<Schedule, 'startDate' | 'endDate'> & Partial<Pick<Schedule, 'id' | 'vacationCharges'>>;

// Day facts read straight from the db, for trades and reassign. Affordability
// is recomputed live: year balances from every schedule as they stand now,
// leaving out `schedule`'s own vacation charges (so settling a schedule
// doesn't change which of its must-off days are protected).
export function dbDayFacts(
  db: Pick<Db, 'timeOff' | 'awayTime' | 'schedules'>, person: Pick<User, 'id' | 'vacationDays'>, schedule: FactsSchedule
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
  };
}

// May `person` take `slot` in `schedule`, judged as if the shifts in
// `givingUp` were already handed over? The shift maximum is the schedule's.
export function scheduleEligibility(
  db: Db, schedule: FactsSchedule & Pick<Schedule, 'assignments' | 'personValues'>, slot: Slot, person: User,
  policy: EligibilityPolicy, givingUp: Assignment[] = []
): Eligibility {
  person = personOnSchedule(schedule, person);
  const shiftTypes: Record<string, ShiftType> = Object.fromEntries(db.shiftTypes.map((s) => [s.id, s]));
  const shiftType = shiftTypes[slot.shiftTypeId];
  if (!shiftType) return blocked('That shift type no longer exists.');
  return checkEligibility({
    person, date: slot.date, shiftType, shiftTypes, policy,
    held: scheduleHeldShifts(schedule.assignments, person.id, shiftTypes, givingUp),
    facts: dbDayFacts(db, person, schedule),
  });
}

// Overdrawn years (GLOSSARY.md) a change to `schedule` would cause: a dry-run
// settle of the schedule as it would stand with `assignments` (ADR 0004).
// Admin reassign confirms these; trades are refused on them.
export function dryRunOverdrawWarnings(db: Db, schedule: Schedule, assignments: Assignment[]): EligibilityWarning[] {
  return settlementOverdrawWarnings(db, settleSchedule(db, { ...schedule, assignments }));
}

// A settlement's overdrawn years, one warning per person and year, naming
// them: often the person giving a shift up, whose election is trimmed, rather
// than the one taking it.
export function settlementOverdrawWarnings(db: Pick<Db, 'users'>, { people }: Pick<Settlement, 'people'>): EligibilityWarning[] {
  return db.users.flatMap((u) => (people[u.id]?.overdrawnYears ?? []).map((year) => ({
    kind: 'overdrawn year' as const,
    message: `This would overdraw ${u.name}'s ${year} vacation year: it takes back elected vacation days already used.`,
  })));
}
