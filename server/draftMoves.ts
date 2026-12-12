// Moves on an unsaved draft (ADR 0007): the agent pass reworks a generator
// draft by proposing moves, and every move is checked here with the hard
// rules and the generator's eligibility policy (ADR 0001) before it lands on
// the agent version. Pure: nothing is saved, settled or announced, and a
// blocked move changes nothing. Terms follow GLOSSARY.md (Generator draft,
// Agent version, Blocking reason).

import { personOnSchedule } from '../shared/settlement.js';
import { contractorShiftsOf } from '../shared/slots.js';
import { checkEligibility, dbDayFacts, GENERATOR_POLICY, scheduleHeldShifts } from './eligibility.js';
import type { Assignment, Db, ScheduleDraft, SeatHolder, ShiftType, Slot, User } from '../shared/types.js';

// A schedule-shaped value that hasn't been saved: the generator draft, or an
// agent version made from it. `id` is set only when it carries the id of the
// schedule a Rebuild replaces.
export type DraftVersion = Pick<
  ScheduleDraft,
  'startDate' | 'endDate' | 'userIds' | 'shiftTypeIds' | 'personValues' | 'assignments' | 'unfilled'
  | 'contractorShifts' | 'vacationCharges' | 'extraElections'
> & { id?: string };

export interface DraftContext {
  // The data as the build read it.
  db: Db;
  // The generator draft the version was made from: someone it had on an
  // unaffordable must-off day may be kept there, never newly put on one.
  generatorDraft: DraftVersion;
  // The saved schedule a Rebuild replaces, if any: its charges and
  // assignments don't count, as the generator didn't count them.
  replaces?: string;
  // How blocking reasons name a person: their name unless told otherwise
  // (the agent sees people only by opaque id, ADR 0007).
  name?: (person: User) => string;
}

export type DraftMove =
  // Reassign a seat: from a person, or open, to another person.
  | { kind: 'reassign'; date: string; shiftTypeId: string; from: SeatHolder; to: SeatHolder }
  // Swap two assignments between the two people holding them.
  | { kind: 'swap'; first: Assignment; second: Assignment };

export type MoveResult =
  | { ok: true; version: DraftVersion }
  // The blocking reason; the version is unchanged.
  | { ok: false; reason: string };

const blocked = (reason: string): MoveResult => ({ ok: false, reason });
const CONTRACTOR = "Contractor shifts can't be moved.";

// The data a draft is judged against: every saved schedule but the one a
// Rebuild replaces.
export function draftData(ctx: Pick<DraftContext, 'db' | 'replaces'>): Db {
  const { db, replaces } = ctx;
  return replaces === undefined ? db : { ...db, schedules: db.schedules.filter((s) => s.id !== replaces) };
}

/**
 * Applies one move to `version` if it passes, returning the new version;
 * `version` itself is never changed. Checking a move is applying it and
 * keeping the result or not.
 */
export function applyDraftMove(ctx: DraftContext, version: DraftVersion, move: DraftMove): MoveResult {
  return move.kind === 'reassign' ? reassign(ctx, version, move) : swap(ctx, version, move);
}

function reassign(ctx: DraftContext, version: DraftVersion, move: Extract<DraftMove, { kind: 'reassign' }>): MoveResult {
  const { date, shiftTypeId, from, to } = move;
  if (from.kind === 'contractor' || to.kind === 'contractor') return blocked(CONTRACTOR);
  if (to.kind !== 'person') return blocked('A seat can only be reassigned to a person.');
  if (from.kind === 'person' && from.userId === to.userId) return blocked(`${nameOf(ctx, to.userId)} already holds that shift.`);
  const shift = shiftLabel(ctx.db, shiftTypeId, date);
  const onSeat = (s: Slot) => s.date === date && s.shiftTypeId === shiftTypeId;

  let assignments: Assignment[];
  let unfilled = version.unfilled;
  if (from.kind === 'open') {
    const idx = version.unfilled.findIndex(onSeat);
    if (idx === -1) return blocked(`There's no open ${shift}.`);
    unfilled = version.unfilled.filter((_, i) => i !== idx);
    assignments = [...version.assignments, { date, shiftTypeId, userId: to.userId }];
  } else {
    const moving = version.assignments.find((a) => onSeat(a) && a.userId === from.userId);
    if (!moving) return blocked(`${nameOf(ctx, from.userId)} doesn't hold the ${shift}.`);
    // A hand-over keeps its place.
    assignments = version.assignments.map((a) => (a === moving ? { ...a, userId: to.userId } : a));
  }
  const why = takes(ctx, version, { date, shiftTypeId }, to.userId, []);
  if (why) return blocked(why);
  return { ok: true, version: { ...version, assignments, unfilled } };
}

function swap(ctx: DraftContext, version: DraftVersion, move: Extract<DraftMove, { kind: 'swap' }>): MoveResult {
  const find = (x: Assignment) =>
    version.assignments.find((a) => a.date === x.date && a.shiftTypeId === x.shiftTypeId && a.userId === x.userId);
  // Why a named assignment isn't on the version: a contractor holds that
  // shift, or the person simply doesn't.
  const missing = (x: Assignment) =>
    contractorShiftsOf(version).some((c) => c.date === x.date && c.shiftTypeId === x.shiftTypeId)
      ? CONTRACTOR
      : `${nameOf(ctx, x.userId)} doesn't hold the ${shiftLabel(ctx.db, x.shiftTypeId, x.date)}.`;
  const first = find(move.first);
  if (!first) return blocked(missing(move.first));
  const second = find(move.second);
  if (!second) return blocked(missing(move.second));
  if (first.userId === second.userId) return blocked('A swap needs two different people.');
  if (first.date === second.date && first.shiftTypeId === second.shiftTypeId)
    return blocked('Those two hold the same shift: swapping changes nothing.');

  // Each takes the other's shift as if their own were already handed over.
  const why = takes(ctx, version, second, first.userId, [first]) ?? takes(ctx, version, first, second.userId, [second]);
  if (why) return blocked(why);
  const assignments = version.assignments.map((a) =>
    a === first ? { ...first, userId: second.userId } : a === second ? { ...second, userId: first.userId } : a
  );
  return { ok: true, version: { ...version, assignments } };
}

// Why `userId` may not take `slot` on `version` (judged as if `givingUp` were
// already handed over), or null when they may: the hard rules and the
// generator's policy, plus the agent pass's must-off rule.
function takes(ctx: DraftContext, version: DraftVersion, slot: Slot, userId: string, givingUp: Assignment[]): string | null {
  const user = ctx.db.users.find((u) => u.id === userId);
  if (!user) return `There's no person ${userId}.`;
  const name = nameOf(ctx, userId);
  if (Array.isArray(version.userIds) && !version.userIds.includes(userId)) return `${name} isn't included in this schedule.`;
  const shiftTypes: Record<string, ShiftType> = Object.fromEntries(ctx.db.shiftTypes.map((s) => [s.id, s]));
  const shiftType = shiftTypes[slot.shiftTypeId];
  if (!shiftType) return 'That shift type no longer exists.';
  // Must-off days are worked out as the generator did: affordability from
  // year balances before this block.
  const facts = dbDayFacts(draftData(ctx), user, version);
  const r = checkEligibility({
    person: personOnSchedule(version, user), date: slot.date, shiftType, shiftTypes, name,
    held: scheduleHeldShifts(version.assignments, userId, shiftTypes, givingUp),
    facts, policy: GENERATOR_POLICY,
  });
  if (!r.eligible) return r.reason;
  // The generator's policy lets it schedule over an unaffordable must-off
  // day; a move may only keep someone on one where the generator draft had
  // them, never put anyone newly on one (ADR 0007).
  const keptByDraft = ctx.generatorDraft.assignments.some((a) => a.userId === userId && a.date === slot.date);
  if (facts.mustOff(slot.date) && !keptByDraft) return `${slot.date} is one of ${name}'s must-off days.`;
  return null;
}

function nameOf(ctx: DraftContext, userId: string): string {
  const user = ctx.db.users.find((u) => u.id === userId);
  return user ? (ctx.name ?? ((u: User) => u.name))(user) : `person ${userId}`;
}

function shiftLabel(db: Db, shiftTypeId: string, date: string): string {
  const st = db.shiftTypes.find((s) => s.id === shiftTypeId);
  return `${st ? st.name : shiftTypeId} shift on ${date}`;
}
