// Schedule commands: build a schedule for a schedule block, rebuild one,
// reassign one of its shifts, delete it. All need the build-schedules
// capability.
//
// Each command takes the data, a context of { actor, today } and its input,
// and returns an Outcome (./outcome.ts, ADR 0003). Commands mutate the passed
// db but never persist: the route adapter runs them in a transaction, and a
// refusal rolls it back.

import { newId } from './db.js';
import { bumpVersion, staleRefusal } from './staleness.js';
import { applySummary, generateSchedule, resettle, summarizeSchedule } from './scheduler.js';
import { contractorSeats, contractorShiftsOf, includedShiftTypes } from '../shared/slots.js';
import {
  ADMIN_REASSIGN_POLICY, needsConfirmation, dryRunOverdrawWarnings, parseConfirmedWarnings, scheduleEligibility,
} from './eligibility.js';
import { ok, refuse, requireCan, unconfirmed, type CommandContext, type Outcome, type Refused } from './outcome.js';
import { selectableBlocks } from '../shared/blocks.js';
import { schedulePersonValues } from '../shared/settlement.js';
import { retiredAmong, shiftTypesInUse } from '../shared/shiftTypeLifecycle.js';
import { notifySettlementChanges } from './notifications.js';
import { blockHasStarted, discardsAnything, rebuildDiscards } from '../shared/rebuild.js';
import { draftFingerprint, STALE_DRAFT, type GeneratorDraft } from './generatorDraft.js';
import { agentRunFor, RUN_PENDING } from './agentRuns.js';
import { dropScheduleLogs } from './agentRunLog.js';
import { outsideShiftProblem, savedShiftClashing } from './outsideShifts.js';
import { occurrenceOf } from '../shared/dayFacts.js';
import type {
  Assignment, BuildPerson, BuildScheduleRequest, Cadence, ContractorShift, Db, OutsideShift, PersonValues, RebuildScheduleRequest,
  Schedule, SeatHolder,
} from '../shared/types.js';
import type { EligibilityWarning } from '../shared/confirmation.js';

// A BuildScheduleRequest as it comes off the wire: every part unchecked until
// buildSchedule validates it.
export type BuildInput = { [K in keyof BuildScheduleRequest]: unknown };

// A Rebuild's input: the schedule, and a RebuildScheduleRequest off the wire.
export type RebuildInput = { id: string } & { [K in keyof RebuildScheduleRequest]: unknown };

// The choices a Build or Rebuild makes for its block, once checked.
interface BuildChoices {
  shiftTypeIds: string[];
  userIds: string[];
  personValues: Record<string, PersonValues>;
  contractorShifts: ContractorShift[];
}

/**
 * Checks the choices for a schedule over `range`: at least one shift type and
 * one person, all existing (each listed at least once) and no shift type
 * retired; each person's required shifts and shift maximum given, each a
 * whole number ≥ 0 or none (null); and the contractor shifts (see
 * parseContractorShifts). Returns them, or the refusal.
 */
function parseBuildChoices(
  db: Db, range: { startDate: string; endDate: string },
  input: Pick<BuildInput, 'shiftTypeIds' | 'people' | 'contractorShifts'>
): BuildChoices | Refused {
  const { shiftTypeIds: typesIn, people } = input;
  if (!Array.isArray(typesIn) || typesIn.length === 0) return refuse('invalid', 'Include at least one shift type.');
  if (!typesIn.every((id) => db.shiftTypes.some((s) => s.id === id)))
    return refuse('invalid', 'A shift type in this schedule no longer exists.');
  // A retired type is left out of every schedule built from then on (ADR 0009).
  const [retired] = retiredAmong(db.shiftTypes, typesIn);
  if (retired) return refuse('invalid', `${retired.name} is retired, so it can't be in a new schedule.`);
  const shiftTypeIds = [...new Set(typesIn as string[])];
  if (!Array.isArray(people) || people.length === 0) return refuse('invalid', 'Include at least one person in the block.');
  const isPerson = (p: unknown): p is BuildPerson =>
    !!p && typeof p === 'object' && db.users.some((u) => u.id === (p as BuildPerson).userId);
  if (!people.every(isPerson)) return refuse('invalid', 'A person in this schedule no longer exists.');
  const userIds = [...new Set(people.map((p) => p.userId))];
  // Each person's required shifts and shift maximum for this schedule: both
  // always given (none is null), so a stale client can't quietly fall back to
  // the roster's. A listed-twice person keeps the first.
  if (!people.every((p) => p.requiredShifts !== undefined && p.shiftMaximum !== undefined))
    return refuse('invalid', "Give each person's required shifts and shift maximum for this schedule (null for none).");
  const personValues: Record<string, PersonValues> = {};
  for (const p of people) {
    if (personValues[p.userId]) continue;
    const values = schedulePersonValues(p.requiredShifts, p.shiftMaximum);
    if (!values) return refuse('invalid', 'Required shifts and shift maximum must be whole numbers of 0 or more, or blank.');
    personValues[p.userId] = values;
  }
  const contractorShifts = parseContractorShifts(db, { ...range, shiftTypeIds }, input.contractorShifts);
  if (typeof contractorShifts === 'string') return refuse('invalid', contractorShifts);
  return { shiftTypeIds, userIds, personValues, contractorShifts };
}

const isRefused = <T extends object>(x: T | Refused): x is Refused => 'ok' in x;

// The cadence a Build or Rebuild takes its blocks from, or why no schedule
// can be built yet.
function cadenceToBuild(db: Db): Cadence | Refused {
  const cadence = db.settings.cadence;
  if (!cadence) return refuse('invalid', 'Configure a schedule cadence in Settings first.');
  if (shiftTypesInUse(db.shiftTypes).length === 0) return refuse('invalid', 'Configure at least one shift type first.');
  // (No "empty roster" check: the actor is always on the roster.)
  return cadence;
}

// A Build or Rebuild only works on a block of the selectable window.
const outsideWindow = () => refuse('invalid', 'That block is outside the selectable window.');

// Runs the generator over the range with these choices: the new schedule
// (unsaved, version 1) and where the rotation cursor moves to.
function generate(db: Db, range: { startDate: string; endDate: string }, choices: BuildChoices) {
  const { nextRotationCursor, ...result } = generateSchedule(db, { ...range, ...choices });
  const schedule: Schedule = {
    id: newId('sch'),
    ...range,
    userIds: choices.userIds,
    shiftTypeIds: choices.shiftTypeIds,
    personValues: choices.personValues,
    createdAt: new Date().toISOString(),
    version: 1,
    extraElections: {},
    contractorShifts: choices.contractorShifts,
    ...result,
  };
  return { schedule, nextRotationCursor };
}

/**
 * Build: makes the generator draft for schedule block `blockIndex` and saves
 * it in one go (makeBuildDraft, then saveDraft).
 */
export function buildSchedule(db: Db, ctx: CommandContext, input: BuildInput): Outcome<Schedule> {
  const draft = makeBuildDraft(db, ctx, input);
  return draft.ok ? saveDraft(db, ctx, draft.value) : draft;
}

/**
 * Makes the generator draft for schedule block `blockIndex`, which must be in
 * the selectable window and not already have a schedule or an agent pass
 * pending (./agentRuns.ts), with the included
 * shift types and people and the contractor shifts (see parseBuildChoices),
 * whose seats the generator leaves alone. Touches no data: saveDraft stores
 * it and moves the rotation cursor forward.
 */
export function makeBuildDraft(db: Db, { actor, today }: CommandContext, input: BuildInput): Outcome<GeneratorDraft> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const cadence = cadenceToBuild(db);
  if (isRefused(cadence)) return cadence;
  const blockIndex = Number(input.blockIndex);
  if (!Number.isInteger(blockIndex) || blockIndex < 0) return refuse('invalid', 'Pick a schedule block.');
  const block = selectableBlocks(cadence, today).find((b) => b.index === blockIndex);
  if (!block) return outsideWindow();
  const { startDate, endDate } = block;
  const range = { startDate, endDate };
  // Checked again on save (the fingerprint covers the schedules) under the
  // transaction's lock (plus a UNIQUE(start_date) backstop in the schema), so
  // two admins building the same block can't both win.
  if (db.schedules.some((s) => s.startDate === startDate))
    return refuse('invalid', 'A schedule for this block already exists — use Rebuild to redo it.');
  if (agentRunFor(db, startDate)) return refuse('conflict', RUN_PENDING);
  const choices = parseBuildChoices(db, range, input);
  if (isRefused(choices)) return choices;

  const { schedule, nextRotationCursor } = generate(db, range, choices);
  return ok({ schedule, replaces: null, nextRotationCursor, fingerprint: draftFingerprint(db) });
}

const STALE_REBUILD = 'This schedule changed since you started rebuilding — review and run again';
const BLOCK_STARTED = "This schedule's block has started — it can't be rebuilt.";

/**
 * Rebuild (GLOSSARY.md): replaces a schedule whose block hasn't started with
 * a newly built one for the same block, from the same choices a Build takes.
 * Makes the generator draft and saves it in one go (makeRebuildDraft, then
 * saveDraft).
 */
export function rebuildSchedule(db: Db, ctx: CommandContext, input: RebuildInput): Outcome<Schedule> {
  const draft = makeRebuildDraft(db, ctx, input);
  return draft.ok ? saveDraft(db, ctx, draft.value) : draft;
}

/**
 * Makes a Rebuild's generator draft. Refused as stale when the schedule
 * changed since the modal pre-filled from `expectedVersion`, and invalid when
 * it would discard trades, extra-day elections or giveaway charges (see
 * rebuildDiscards) without `acknowledgedDiscards`. The generator runs as if
 * what Delete discards (the schedule, with its elections and charges) and the
 * schedule's trades were already gone, so nothing of the old schedule shapes
 * the new one (year balances, preference standings). The draft keeps the old
 * schedule's id, one version on. Touches no data: saveDraft replaces the old
 * schedule and moves the rotation cursor forward, as Build does.
 */
export function makeRebuildDraft(db: Db, { actor, today }: CommandContext, input: RebuildInput): Outcome<GeneratorDraft> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const old = db.schedules.find((s) => s.id === input.id);
  if (!old) return refuse('not_found', 'Schedule not found.');
  if (blockHasStarted(old, today)) return refuse('invalid', BLOCK_STARTED);
  if (agentRunFor(db, old.startDate)) return refuse('conflict', RUN_PENDING);
  // Anything Build refuses for the block: no cadence or shift types, or a
  // block that isn't (or, since a cadence change, is no longer) in the window.
  const cadence = cadenceToBuild(db);
  if (isRefused(cadence)) return cadence;
  if (!inWindow(cadence, today, old)) return outsideWindow();
  const stale = staleRefusal(old, input.expectedVersion, 'This schedule', STALE_REBUILD);
  if (stale) return stale;
  const range = { startDate: old.startDate, endDate: old.endDate };
  const choices = parseBuildChoices(db, range, input);
  if (isRefused(choices)) return choices;
  if (discardsAnything(rebuildDiscards(db, old)) && input.acknowledgedDiscards !== true)
    return refuse('invalid', 'This rebuild discards trades, extra-day elections or giveaway charges — tick "I understand" to run it.');

  const held = parseHeldOutsideShifts(db, today, old.id, input.heldOutsideShifts);
  if (isRefused(held)) return held;

  const { schedule, nextRotationCursor } = generate(withHeld(withoutSchedule(db, old.id), held), range, choices);
  schedule.id = old.id;
  schedule.version = old.version + 1;
  return ok({
    schedule, replaces: { id: old.id, version: old.version }, nextRotationCursor, fingerprint: draftFingerprint(db),
    ...(held.length ? { heldOutsideShifts: held } : {}),
  });
}

/**
 * Saves a generator draft (or a version made from one): a Build's is added,
 * a Rebuild's replaces the old schedule and drops its trades. Refused as
 * stale when anything the build read has changed since the draft was made
 * (see draftFingerprint), and refused as Build or Rebuild would be when the
 * block has since started or left the selectable window. Moves the rotation
 * cursor and settles the schedule (ADR 0004): for an unchanged generator
 * draft that gives back the charges it was built with. The schedule's counts
 * and warnings are the draft's own, so whoever changes its assignments
 * re-summarizes it. Refused too when any assignment clashes with an outside
 * shift (see outsideShiftClash): one recorded after the build isn't in the
 * fingerprint, so it gets its own refusal naming the person and date rather
 * than "stale". Build and Rebuild announce nothing.
 */
export function saveDraft(db: Db, { actor, today }: CommandContext, draft: GeneratorDraft): Outcome<Schedule> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  if (draftFingerprint(db) !== draft.fingerprint) return refuse('stale', STALE_DRAFT);
  const schedule: Schedule = structuredClone(draft.schedule);
  if (draft.replaces && blockHasStarted(schedule, today)) return refuse('invalid', BLOCK_STARTED);
  const cadence = cadenceToBuild(db);
  if (isRefused(cadence)) return cadence;
  if (!inWindow(cadence, today, schedule)) return outsideWindow();
  // Held outside shifts are checked again as if recorded now (one may have
  // been recorded on the same date since), then saved with the schedule.
  const held = draft.replaces ? draft.heldOutsideShifts ?? [] : [];
  const heldProblem = checkHeld(db, today, draft.replaces?.id, held);
  if (heldProblem) return heldProblem;
  const clash = outsideShiftClash(db, schedule, [...(db.outsideShifts ?? []), ...held]);
  if (clash) return refuse('conflict', clash);

  if (draft.replaces) {
    const { id } = draft.replaces;
    const idx = db.schedules.findIndex((s) => s.id === id);
    db.schedules.splice(idx, 1, schedule);
    db.trades = db.trades.filter((t) => t.scheduleId !== id);
  } else {
    db.schedules.push(schedule);
  }
  if (held.length) (db.outsideShifts ??= []).push(...structuredClone(held));
  db.meta.rotationCursor = draft.nextRotationCursor;
  resettle(db, schedule);
  return ok(schedule);
}

/**
 * Why `schedule` can't be saved alongside these outside shifts: the first
 * assignment that clashes with one of its person's outside shifts (same date,
 * or under 8 hours' rest: eligibility's clashes), naming the person and both
 * dates. Null when none clashes. Outside shifts whose type is gone protect
 * nothing. The guarantee (#142): no saved schedule ever clashes with an
 * outside shift.
 */
export function outsideShiftClash(
  db: Pick<Db, 'users' | 'shiftTypes' | 'outsideShiftTypes'>, schedule: Schedule, outsideShifts: OutsideShift[]
): string | null {
  const typeById = new Map((db.outsideShiftTypes ?? []).map((t) => [t.id, t]));
  const only = { schedules: [schedule], shiftTypes: db.shiftTypes };
  for (const o of outsideShifts) {
    const type = typeById.get(o.outsideShiftTypeId);
    if (!type) continue;
    const held = savedShiftClashing(only, o.userId, occurrenceOf(o.date, type));
    if (!held) continue;
    const name = db.users.find((u) => u.id === o.userId)?.name ?? o.userId;
    return `${name}'s ${held.shiftType.name} shift on ${held.date} clashes with an outside shift on ${o.date}. Run the build again to plan around it.`;
  }
  return null;
}

// Is the block from startDate to endDate in the selectable window as of today?
const inWindow = (cadence: Cadence, today: string, block: { startDate: string; endDate: string }) =>
  selectableBlocks(cadence, today).some((b) => b.startDate === block.startDate && b.endDate === block.endDate);

// The data as a Rebuild's generator sees it: without the schedule it
// replaces or that schedule's trades. Shallow: the generator only reads.
const withoutSchedule = (db: Db, id: string): Db => ({
  ...db,
  schedules: db.schedules.filter((s) => s.id !== id),
  trades: db.trades.filter((t) => t.scheduleId !== id),
});

/** The data with a rebuild's held outside shifts added, as if recorded. Shallow: for reading only. */
export const withHeld = (db: Db, held: OutsideShift[] | undefined): Db =>
  held?.length ? { ...db, outsideShifts: [...(db.outsideShifts ?? []), ...held] } : db;

// Each held outside shift as if it were recorded now, alongside the ones
// before it, except that the schedule being rebuilt (`replaces`) doesn't
// count: the first refusal, or none.
function checkHeld(db: Db, today: string, replaces: string | undefined, held: OutsideShift[]): Refused | null {
  for (let i = 0; i < held.length; i++) {
    const person = db.users.find((u) => u.id === held[i].userId);
    if (!person) return refuse('invalid', 'A person with a held outside shift no longer exists.');
    const problem = outsideShiftProblem(db, today, person, held[i], { whose: `${person.name}'s`, also: held.slice(0, i), except: replaces });
    if (problem) return problem as Refused;
  }
  return null;
}

// A Rebuild's held outside shifts off the wire (see RebuildScheduleRequest),
// checked as if recorded now: as outside shifts, or why not.
function parseHeldOutsideShifts(db: Db, today: string, replaces: string, input: unknown): OutsideShift[] | Refused {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return refuse('invalid', 'Held outside shifts must be a list.');
  const held: OutsideShift[] = input.map((h) => {
    const { userId, date, outsideShiftTypeId } = (h ?? {}) as Record<string, unknown>;
    return { id: newId('os'), userId: userId as string, date: date as string, outsideShiftTypeId: outsideShiftTypeId as string, version: 1 };
  });
  return checkHeld(db, today, replaces, held) ?? held;
}

// The longest contractor name kept.
const MAX_CONTRACTOR_LABEL = 80;

/**
 * Checks the contractor shifts asked for on a schedule over `range` with
 * these included shift types: each on an included shift type, on a date in
 * the range, and fitting a seat (contractorSeats: not on a closed holiday,
 * and no shift with more contractor shifts than seats). Returns them with
 * blank labels as none, or why not.
 */
function parseContractorShifts(
  db: Db, range: { startDate: string; endDate: string; shiftTypeIds: string[] }, input: unknown
): ContractorShift[] | string {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return 'Contractor shifts must be a list.';
  const { startDate, endDate, shiftTypeIds } = range;
  const fit = contractorSeats(db, range);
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
    const miss = fit({ date, shiftTypeId });
    if (miss?.closed) return `A contractor shift on ${date} falls on a closed holiday.`;
    if (miss) return `${st.name} on ${date} has more contractor shifts than seats (${miss.seats}).`;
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
 * takes an optional name. Every move re-settles the whole schedule (ADR 0004)
 * and then re-summarizes its counts and warnings; a move that would overdraw
 * anyone's vacation year warns the admin first, whoever takes the seat.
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
  const contractorShifts = contractorShiftsOf(schedule);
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

  const confirming: EligibilityWarning[] = [];
  if (to.kind === 'person') {
    const person = db.users.find((u) => u.id === to.userId);
    if (!person) return refuse('not_found', 'Employee not found.');
    const r = scheduleEligibility(db, schedule, { date, shiftTypeId }, person, ADMIN_REASSIGN_POLICY, moving ? [moving] : []);
    if (!r.eligible) return refuse('invalid', r.reason);
    confirming.push(...r.warnings);
  }
  // A move that would overdraw anyone's vacation year (most often the person
  // giving the seat up, whose election is trimmed) warns the admin too.
  const assignmentsAfter = schedule.assignments.filter((a) => a !== moving);
  if (to.kind === 'person') assignmentsAfter.push({ date, shiftTypeId, userId: to.userId });
  confirming.push(...dryRunOverdrawWarnings(db, schedule, assignmentsAfter));
  if (needsConfirmation(confirming, confirmedWarnings)) return unconfirmed(confirming);

  if (moving && to.kind === 'person') {
    moving.userId = to.userId; // a person-to-person hand-over keeps its place
  } else {
    take();
    if (to.kind === 'person') schedule.assignments.push({ date, shiftTypeId, userId: to.userId });
    else if (to.kind === 'contractor') (schedule.contractorShifts ??= []).push({ date, shiftTypeId, label: label as string | null });
    else schedule.unfilled.push({ date, shiftTypeId });
  }
  // Every move is a change on the schedule: a Rebuild pre-filled before it is stale.
  bumpVersion(schedule);

  // Re-settle the whole schedule from its new assignments (ADR 0004):
  // shortfall charges follow who now works what, and elections that no
  // longer fit are trimmed. Giveaway and legacy charges stay. Everyone whose
  // settlement changed is told, the admin aside.
  const settled = resettle(db, schedule);
  notifySettlementChanges(db, schedule, settled, { actorId: actor.id, because: 'an admin reassigned a shift' });

  applySummary(schedule, summarizeSchedule(db, schedule));
  return ok(schedule);
}

/** Removes a schedule. */
export function deleteSchedule(db: Db, { actor }: CommandContext, { id }: { id: string }): Outcome<{ ok: true }> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const idx = db.schedules.findIndex((s) => s.id === id);
  if (idx === -1) return refuse('not_found', 'Schedule not found.');
  db.schedules.splice(idx, 1);
  dropScheduleLogs(db, id);
  return ok({ ok: true });
}
