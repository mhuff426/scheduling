// Schedule commands: build a schedule for a schedule block, reassign one of
// its shifts, delete it. All three need the build-schedules capability.
//
// Each command takes the data, a context of { actor, today } and its input,
// and returns an Outcome (./outcome.ts, ADR 0003). Commands mutate the passed
// db but never persist: the route adapter runs them in a transaction, and a
// refusal rolls it back.

import { newId } from './db.js';
import { generateSchedule, summarizeSchedule } from './scheduler.js';
import { includedShiftTypes, scheduleSlots } from '../shared/slots.js';
import { holidayDatesInRange } from '../shared/holidays.js';
import { ADMIN_REASSIGN_POLICY, needsConfirmation, parseConfirmedWarnings, scheduleEligibility } from './eligibility.js';
import { ok, refuse, requireCan, unconfirmed, type CommandContext, type Outcome } from './outcome.js';
import { blockRange, currentBlockIndex } from '../shared/blocks.js';
import { usualValues } from '../shared/settlement.js';
import type {
  Assignment, BuildPerson, BuildScheduleRequest, ContractorShift, Db, PersonValues, Schedule, SeatHolder,
} from '../shared/types.js';

// A required shifts or shift maximum value: a whole number ≥ 0, or none.
const isCountOrNone = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);

// How many blocks the selectable window offers: the current one and the next 4.
const SELECTABLE_BLOCKS = 5;

// A BuildScheduleRequest as it comes off the wire: every part unchecked until
// buildSchedule validates it.
export type BuildInput = { [K in keyof BuildScheduleRequest]: unknown };

/**
 * Builds the schedule for schedule block `blockIndex`, which must be in the
 * selectable window and not already have a schedule, with the included shift
 * types and people (each listed at least once, all existing), and the
 * contractor shifts (see parseContractorShifts), whose seats the generator
 * leaves alone. Moves the rotation cursor forward.
 */
export function buildSchedule(db: Db, { actor, today }: CommandContext, input: BuildInput): Outcome<Schedule> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const cadence = db.settings.cadence;
  if (!cadence) return refuse('invalid', 'Configure a schedule cadence in Settings first.');
  if (db.shiftTypes.length === 0) return refuse('invalid', 'Configure at least one shift type first.');
  // (No "empty roster" check: the actor is always on the roster.)
  const blockIndex = Number(input.blockIndex);
  if (!Number.isInteger(blockIndex) || blockIndex < 0) return refuse('invalid', 'Pick a schedule block.');
  const firstBlock = currentBlockIndex(cadence, today);
  if (blockIndex < firstBlock || blockIndex >= firstBlock + SELECTABLE_BLOCKS)
    return refuse('invalid', 'That block is outside the selectable window.');
  const { startDate, endDate } = blockRange(cadence, blockIndex);
  // Checked under the transaction's lock (plus a UNIQUE(start_date) backstop in
  // the schema), so two admins building the same block can't both win.
  if (db.schedules.some((s) => s.startDate === startDate))
    return refuse('invalid', 'A schedule for this block already exists — delete it first to regenerate.');

  const { shiftTypeIds: typesIn, people } = input;
  if (!Array.isArray(typesIn) || typesIn.length === 0) return refuse('invalid', 'Include at least one shift type.');
  if (!typesIn.every((id) => db.shiftTypes.some((s) => s.id === id)))
    return refuse('invalid', 'A shift type in this schedule no longer exists.');
  const shiftTypeIds = [...new Set(typesIn as string[])];
  if (!Array.isArray(people) || people.length === 0) return refuse('invalid', 'Include at least one person in the block.');
  const isPerson = (p: unknown): p is BuildPerson =>
    !!p && typeof p === 'object' && db.users.some((u) => u.id === (p as BuildPerson).userId);
  if (!people.every(isPerson)) return refuse('invalid', 'A person in this schedule no longer exists.');
  const userIds = [...new Set(people.map((p) => p.userId))];
  // Each person's required shifts and shift maximum for this schedule, from
  // their usual values when left out. A listed-twice person keeps the first.
  const personValues: Record<string, PersonValues> = {};
  for (const p of people) {
    if (personValues[p.userId]) continue;
    const usual = usualValues(db.users.find((u) => u.id === p.userId)!);
    const requiredShifts = p.requiredShifts === undefined ? usual.requiredShifts : p.requiredShifts;
    const shiftMaximum = p.shiftMaximum === undefined ? usual.shiftMaximum : p.shiftMaximum;
    if (!isCountOrNone(requiredShifts) || !isCountOrNone(shiftMaximum))
      return refuse('invalid', 'Required shifts and shift maximum must be whole numbers of 0 or more, or blank.');
    // A maximum of 0 is no maximum (as in the roster), so store it as none.
    personValues[p.userId] = { requiredShifts, shiftMaximum: shiftMaximum || null };
  }
  const contractorShifts = parseContractorShifts(db, { startDate, endDate, shiftTypeIds }, input.contractorShifts);
  if (typeof contractorShifts === 'string') return refuse('invalid', contractorShifts);

  const { nextRotationCursor, ...result } =
    generateSchedule(db, { startDate, endDate, userIds, shiftTypeIds, personValues, contractorShifts });
  const schedule: Schedule = {
    id: newId('sch'),
    startDate,
    endDate,
    userIds,
    shiftTypeIds,
    personValues,
    createdAt: new Date().toISOString(),
    extraElections: {},
    contractorShifts,
    ...result,
  };
  db.schedules.push(schedule);
  db.meta.rotationCursor = nextRotationCursor;
  return ok(schedule);
}

// The longest contractor name kept.
const MAX_CONTRACTOR_LABEL = 80;

/**
 * Checks the contractor shifts asked for on a schedule over `range` with
 * these included shift types: each on an included shift type, on a date in
 * the range that isn't a closed holiday, and no shift with more contractor
 * shifts than seats. Returns them with blank labels as none, or why not.
 */
export function parseContractorShifts(
  db: Db, range: { startDate: string; endDate: string; shiftTypeIds: string[] }, input: unknown
): ContractorShift[] | string {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return 'Contractor shifts must be a list.';
  const { startDate, endDate, shiftTypeIds } = range;
  const closed = new Set(
    holidayDatesInRange((db.holidays || []).filter((h) => !h.workable), startDate, endDate).map((o) => o.date)
  );
  const keyOf = (s: { date: string; shiftTypeId: string }) => `${s.date}|${s.shiftTypeId}`;
  const seats = new Map<string, number>();
  for (const slot of scheduleSlots(db, range)) seats.set(keyOf(slot), (seats.get(keyOf(slot)) ?? 0) + 1);
  const taken = new Map<string, number>();
  const out: ContractorShift[] = [];
  for (const c of input) {
    const { date, shiftTypeId, label } = (c ?? {}) as Record<string, unknown>;
    if (typeof date !== 'string' || typeof shiftTypeId !== 'string')
      return 'A contractor shift needs a date and a shift type.';
    const name = parseContractorLabel(label);
    if (typeof name === 'object' && name) return name.error;
    const st = db.shiftTypes.find((s) => s.id === shiftTypeId);
    if (!st || !shiftTypeIds.includes(shiftTypeId))
      return `A contractor shift on ${date} is on a shift type this schedule leaves out.`;
    if (date < startDate || date > endDate) return `A contractor shift on ${date} is outside the block.`;
    if (closed.has(date)) return `A contractor shift on ${date} falls on a closed holiday.`;
    const key = keyOf({ date, shiftTypeId });
    const n = (taken.get(key) ?? 0) + 1;
    const max = seats.get(key) ?? 0;
    if (n > max)
      return `${st.name} on ${date} has more contractor shifts than seats (${max}).`;
    taken.set(key, n);
    out.push({ date, shiftTypeId, label: name });
  }
  return out;
}

// A contractor's name as given: trimmed, blank or missing as none, or why it
// can't be kept.
function parseContractorLabel(label: unknown): string | null | { error: string } {
  if (label !== undefined && label !== null && typeof label !== 'string')
    return { error: "A contractor's name must be text." };
  const name = typeof label === 'string' ? label.trim() : '';
  if (name.length > MAX_CONTRACTOR_LABEL)
    return { error: `A contractor's name can be at most ${MAX_CONTRACTOR_LABEL} characters.` };
  return name || null;
}

const isSeatHolder = (h: unknown): h is SeatHolder => {
  const { kind, userId } = (h ?? {}) as Record<string, unknown>;
  return kind === 'open' || kind === 'contractor' || (kind === 'person' && typeof userId === 'string');
};

export interface ReassignInput {
  id: string;                  // the schedule
  date: string;
  shiftTypeId: string;
  from: SeatHolder;            // who holds the seat now
  to: SeatHolder;              // who takes it
  confirmedWarnings?: unknown; // the warning messages the admin confirmed
}

/**
 * Manual seat editing: moves one seat of a shift from its holder (a person, a
 * contractor or open) to another. Moving it to a person is checked with the
 * admin reassign policy (ADR 0001): hard rules and affordable must-off days
 * block; an unaffordable must-off day, the shift maximum and the
 * consecutive-night limit warn the admin, who confirms. A contractor shift
 * takes an optional name. Re-summarizes the schedule's counts and warnings, so
 * a person losing a seat to a contractor is re-settled as for any reassign.
 */
export function reassignShift(db: Db, { actor }: CommandContext, input: ReassignInput): Outcome<Schedule> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const schedule = db.schedules.find((s) => s.id === input.id);
  if (!schedule) return refuse('not_found', 'Schedule not found.');
  const { date, shiftTypeId, from, to } = input;
  if (!isSeatHolder(from) || !isSeatHolder(to)) return refuse('invalid', 'Pick who holds the shift and who takes it.');
  const confirmedWarnings = parseConfirmedWarnings(input.confirmedWarnings);
  if (!db.shiftTypes.some((s) => s.id === shiftTypeId)) return refuse('invalid', 'Shift type no longer exists.');
  if (!includedShiftTypes(db, schedule).some((s) => s.id === shiftTypeId))
    return refuse('invalid', "That shift type isn't included in this schedule.");
  if (from.kind === 'open' && to.kind === 'open') return refuse('invalid', 'Pick who takes the open shift.');
  const label = to.kind === 'contractor' ? parseContractorLabel(to.label) : null;
  if (typeof label === 'object' && label) return refuse('invalid', label.error);

  // The seat being moved, found before anything changes.
  const onSeat = (s: { date: string; shiftTypeId: string }) => s.date === date && s.shiftTypeId === shiftTypeId;
  const contractorShifts = schedule.contractorShifts ?? [];
  let take: () => void;
  let moving: Assignment | undefined;
  if (from.kind === 'open') {
    const idx = schedule.unfilled.findIndex(onSeat);
    if (idx === -1) return refuse('not_found', 'Open shift not found.');
    take = () => schedule.unfilled.splice(idx, 1);
  } else if (from.kind === 'person') {
    moving = schedule.assignments.find((x) => onSeat(x) && x.userId === from.userId);
    if (!moving) return refuse('not_found', 'Assignment not found.');
    const a = moving;
    take = () => schedule.assignments.splice(schedule.assignments.indexOf(a), 1);
  } else {
    // A source label names which contractor shift on the seat; left out, any.
    const c = contractorShifts.find((x) => onSeat(x) && (!('label' in from) || x.label === (from.label ?? null)));
    if (!c) return refuse('not_found', 'Contractor shift not found.');
    take = () => contractorShifts.splice(contractorShifts.indexOf(c), 1);
  }

  if (to.kind === 'person') {
    const person = db.users.find((u) => u.id === to.userId);
    if (!person) return refuse('not_found', 'Employee not found.');
    const r = scheduleEligibility(db, schedule, { date, shiftTypeId }, person, ADMIN_REASSIGN_POLICY, moving ? [moving] : []);
    if (!r.eligible) return refuse('invalid', r.reason);
    if (needsConfirmation(r.warnings, confirmedWarnings)) return unconfirmed(r.warnings);
  }

  if (moving && to.kind === 'person') {
    moving.userId = to.userId; // a person-to-person hand-over keeps its place
  } else {
    take();
    if (to.kind === 'person') schedule.assignments.push({ date, shiftTypeId, userId: to.userId });
    else if (to.kind === 'contractor') (schedule.contractorShifts ??= []).push({ date, shiftTypeId, label: label as string | null });
    else schedule.unfilled.push({ date, shiftTypeId });
  }

  const { counts, warnings } = summarizeSchedule(db, schedule);
  schedule.counts = counts;
  schedule.warnings = warnings;
  return ok(schedule);
}

/** Removes a schedule. */
export function deleteSchedule(db: Db, { actor }: CommandContext, { id }: { id: string }): Outcome<{ ok: true }> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const idx = db.schedules.findIndex((s) => s.id === id);
  if (idx === -1) return refuse('not_found', 'Schedule not found.');
  db.schedules.splice(idx, 1);
  return ok({ ok: true });
}
