// Shift eligibility: may this person take this shift? One check, used by the
// generator, admin reassign and trades, each passing its own policy (ADR 0001).
// Terms follow GLOSSARY.md, "Eligibility".

import { addDaysLocal } from '../shared/blocks.js';
import {
  dbDayFacts, isBeforeStart, occurrenceOf, type DayFacts, type FactsSchedule, type Occurrence, type OutsideShiftFacts, type Timed,
} from '../shared/dayFacts.js';
import { hasRequiredRole } from '../shared/roles.js';
import {
  isCountingShiftType, personOnSchedule, requiredShifts, settleSchedule, type Settlement,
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
  // The generator's own limit (ADR 0012): no counting shift once the person
  // holds their required shifts. Admin reassign and trades have none.
  requiredShifts: 'block' | 'ignore';
  // The generator's pacing limit (GLOSSARY.md "Pacing"): no counting shift
  // that would put the person ahead of their pace. Only the greedy pass
  // blocks on it (GREEDY_PASS_POLICY); left out, it is ignored.
  pacing?: 'block' | 'ignore';
}

// The generator may schedule over an unaffordable must-off day (and honours it
// where coverage allows, through its own ranking). It gives no one more than
// their required shifts (ADR 0012).
export const GENERATOR_POLICY: EligibilityPolicy = {
  affordableMustOff: 'block',
  unaffordableMustOff: 'ignore',
  consecutiveNightLimit: 'block',
  requiredShifts: 'block',
};
// The generator's greedy pass also keeps everyone to their pace. Repair,
// rescue chains and the open-shift retry use GENERATOR_POLICY, which doesn't.
export const GREEDY_PASS_POLICY: EligibilityPolicy = { ...GENERATOR_POLICY, pacing: 'block' };
// An admin may do anything the generator could have done: an unaffordable
// must-off day is open to them, after confirming. An affordable one stays the
// person's own. An admin overriding the generator may go past its limits,
// after confirming.
export const ADMIN_REASSIGN_POLICY: EligibilityPolicy = {
  affordableMustOff: 'block',
  unaffordableMustOff: 'warn',
  consecutiveNightLimit: 'warn',
  requiredShifts: 'ignore',
};
// In a trade the person taking the shift decides: their own must-off day only
// warns them (they confirm), and the generator's limits don't apply. Picked-up
// shifts are "extra" by design.
export const TRADE_POLICY: EligibilityPolicy = {
  affordableMustOff: 'warn',
  unaffordableMustOff: 'warn',
  consecutiveNightLimit: 'ignore',
  requiredShifts: 'ignore',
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

export interface EligibilityInput {
  person: User;
  date: string;
  shiftType: ShiftType;
  held: HeldShifts;
  facts: DayFacts;
  shiftTypes: Record<string, ShiftType>;
  policy: EligibilityPolicy;
  // Pacing: the most counting shifts the person may hold through a date
  // (GeneratorFigures.pacing). Left out, nothing is paced.
  countingCeilingThrough?: (date: string) => number;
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

const REST_MINUTES = 8 * 60;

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

// True when `other` starts while `standby` is running (its start counts, its
// end doesn't).
function startsDuring(standby: Occurrence, other: Occurrence): boolean {
  const [s, e] = shiftBounds(standby.date, standby);
  const [start] = shiftBounds(other.date, other);
  return start >= s && start < e;
}

// How a new occurrence of `st` on `date` breaks the rest rule against the
// shifts the person already holds, if it does (ADR 0011): two shifts where
// neither is standby need REST_MINUTES either side; next to a standby shift
// the only rule is that no shift starts during it.
type RestBreak =
  | { kind: 'too little rest' }
  | { kind: 'starts during standby'; standby: ShiftType }
  | { kind: 'standby contains a start'; held: ShiftType };
function restBreak(heldAssignments: Iterable<Assignment>, shiftById: Record<string, ShiftType>, date: string, st: ShiftType): RestBreak | null {
  const ours = occurrenceOf(date, st);
  for (const a of heldAssignments) {
    const held = shiftById[a.shiftTypeId];
    if (!held) continue;
    const theirs = occurrenceOf(a.date, held);
    if (held.standby && startsDuring(theirs, ours)) return { kind: 'starts during standby', standby: held };
    if (st.standby && startsDuring(ours, theirs)) return { kind: 'standby contains a start', held };
    if (st.standby || held.standby) continue;
    if (tooLittleRest(ours, theirs)) return { kind: 'too little rest' };
  }
  return null;
}

// True when a new occurrence of `st` on `date` keeps the rest rule against
// every shift the person already holds.
export function restOk(heldAssignments: Iterable<Assignment>, shiftById: Record<string, ShiftType>, date: string, st: ShiftType): boolean {
  return !restBreak(heldAssignments, shiftById, date, st);
}

// True when `st` on `date` clashes with none of the person's outside shifts.
function clearOfOutsideShifts(facts: Pick<DayFacts, 'outsideShiftsNear'>, date: string, st: Timed): boolean {
  const near = facts.outsideShiftsNear(date);
  if (!near.length) return true;
  const ours = occurrenceOf(date, st);
  return !near.some((outside) => clashes(ours, outside));
}

const noOutsideShifts: OutsideShiftFacts = { outsideShift: () => undefined, outsideShiftsNear: () => [] };
const noHeld: Pick<HeldShifts, 'on'> = { on: () => undefined };

// Is the person on an overnight on `date`: one of ours they hold, or an
// outside shift that crosses midnight?
function nightOn(held: Pick<HeldShifts, 'on'>, shiftById: Record<string, ShiftType>, outside: Pick<DayFacts, 'outsideShift'>, date: string) {
  const a = held.on(date);
  const st = a ? shiftById[a.shiftTypeId] : outside.outsideShift(date);
  return !!st && isOvernight(st);
}

// Would `st` on `date` keep the person within their consecutive-night limit
// (all overnight types counted together, outside shifts included)? The run
// counts the nights in a row before `date`, ours or outside, and the outside
// nights straight after it: those are known ahead, while our own later
// nights are judged when they're assigned.
export function withinConsecutiveNightLimit(
  person: User, held: Pick<HeldShifts, 'on'>, shiftById: Record<string, ShiftType>, date: string, st: ShiftType,
  outside: OutsideShiftFacts = noOutsideShifts
) {
  if (!isOvernight(st)) return true;
  const limit = Number(person.maxConsecutiveNights);
  if (!Number.isFinite(limit) || limit <= 0) return true;
  let run = 1;
  for (let cur = addDaysLocal(date, -1); nightOn(held, shiftById, outside, cur); cur = addDaysLocal(cur, -1)) run++;
  if (outside.outsideShiftsNear(date).length)
    for (let cur = addDaysLocal(date, 1); nightOn(noHeld, shiftById, outside, cur); cur = addDaysLocal(cur, 1)) run++;
  return run <= limit;
}

const blocked = (reason: string): Eligibility => ({ eligible: false, reason });

// True when `st` on `date` continues a run of it the person holds that is
// still shorter than its minimum run: pacing never cuts a run short.
function continuesShortRun(held: Pick<HeldShifts, 'on'>, date: string, st: ShiftType): boolean {
  const min = Math.max(1, Number(st.minRun) || 1);
  let run = 0;
  for (let cur = addDaysLocal(date, -1); run < min && held.on(cur)?.shiftTypeId === st.id; cur = addDaysLocal(cur, -1)) run++;
  return run >= 1 && run < min;
}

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
  // An outside shift is worded like one of ours: coworkers and the agent pass
  // see this reason, and outside shifts are private (ADR 0002).
  if (held.on(date) || facts.outsideShift(date)) return blocked(`${name} already works a shift that day.`);
  const rest = restBreak(held.all(), shiftTypes, date, shiftType);
  if (rest?.kind === 'starts during standby')
    return blocked(`That shift would start while ${name} is on their ${rest.standby.name} standby shift.`);
  if (rest?.kind === 'standby contains a start')
    return blocked(`${name}'s ${rest.held.name} shift would start during that ${shiftType.name} standby shift.`);
  if (rest || !clearOfOutsideShifts(facts, date, shiftType))
    return blocked(`${name} would have less than 8 hours of rest around that shift.`);
  if (policy.pacing === 'block' && input.countingCeilingThrough && isCountingShiftType(shiftType)
    && held.countingShifts() >= input.countingCeilingThrough(date)
    && !continuesShortRun(held, date, shiftType))
    return blocked(`${name} is ahead of their pace for this schedule.`);
  if (!withinConsecutiveNightLimit(person, held, shiftTypes, date, shiftType, facts)) {
    const r = limit(policy.consecutiveNightLimit, 'consecutive-night limit',
      `${name} would exceed their ${person.maxConsecutiveNights}-night limit on consecutive overnight shifts.`);
    if (r) return r;
  }
  // Only counting shifts count toward required shifts.
  const required = requiredShifts(person);
  if (policy.requiredShifts === 'block' && isCountingShiftType(shiftType) && held.countingShifts() >= required)
    return blocked(`${name} already has their ${required} required shift${required === 1 ? '' : 's'} for this schedule.`);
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

// May `person` take `slot` in `schedule`, judged as if the shifts in
// `givingUp` were already handed over? Required shifts are the schedule's.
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
