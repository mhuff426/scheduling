// The build-schedule modal's draft: everything the admin has chosen so far,
// held in the modal until Run (closing it discards the draft). The steps are
// a list so later steps slot in; each step's problem (if any) disables Next
// with that reason. The server re-validates everything on Run.

import type { Block } from '../../shared/blocks.js';
import { schedulableDays } from '../../shared/dayFacts.js';
import { countFromText, keptMaximum, requiredShifts, schedulePersonValues, usualValues } from '../../shared/settlement.js';
import { retiredAmong, retiredLeftOut, shiftTypesInUse } from '../../shared/shiftTypeLifecycle.js';
import { contractorSeats, contractorShiftsOf, scheduleSlots, withoutContractorShifts } from '../../shared/slots.js';
import type {
  AppState, BuildScheduleRequest, HeldOutsideShift, OutsideShift, PersonValues, RebuildScheduleRequest, Schedule, ShiftType, Slot, User,
} from '../../shared/types.js';

// One person's row in step 2: whether they're included, and their Required
// and Max for this schedule as typed ('' = none), starting from their usual
// values (the roster's).
export interface PersonDraft {
  included: boolean;
  required: string;
  max: string;
}

export type ValueField = 'required' | 'max';
const FIELD_KEY: Record<ValueField, keyof PersonValues> = { required: 'requiredShifts', max: 'shiftMaximum' };

const asText = (n: number | null) => (n === null ? '' : String(n));

// A typed value: none ('' after trimming), a whole number ≥ 0, or undefined
// when it is neither (the shared rule, as the server checks it).
export const parseValue = countFromText;

// A person's row as a new build starts it: included, with their usual values.
export function personDraft(user: User, values: PersonValues = usualValues(user)): PersonDraft {
  return { included: true, required: asText(values.requiredShifts), max: asText(values.shiftMaximum) };
}

// The person's usual value for `field` when the row's value differs from it
// (a Max of 0 is no maximum, the same as blank), else undefined.
export function changedFrom(user: User, row: PersonDraft, field: ValueField): number | null | undefined {
  const usual = usualValues(user)[FIELD_KEY[field]];
  const norm = (v: number | null | undefined) => (field === 'max' && v !== undefined ? keptMaximum(v) : v);
  const typed = parseValue(row[field]);
  return norm(typed) === norm(usual) ? undefined : usual;
}

export const usualText = (user: User, field: ValueField) => asText(usualValues(user)[FIELD_KEY[field]]);

// One contractor shift marked in step 3; `label` is the name field as typed
// (blank shows "Contractor").
export interface ContractorDraft extends Slot {
  label: string;
}

// A block's dates.
export interface DateRange {
  startDate: string;
  endDate: string;
}

export interface BuildDraft {
  blockIndex: number | null; // a Build's block, in the selectable window
  // A Rebuild's block: the schedule's own dates, fixed (a rebuild always
  // replaces the schedule it started from). Not a block of the cadence, so it
  // has no index; blockIndex stays null.
  fixedBlock?: DateRange;
  shiftTypeIds: string[]; // the included shift types
  people: Record<string, PersonDraft>; // keyed by user id, one row per person
  contractorShifts: ContractorDraft[];
  // A Rebuild's held outside shifts (#149): recorded in the Outside shifts
  // step but clashing only with the schedule being rebuilt, so kept here
  // until Run saves them with the rebuilt schedule. Cancel drops them.
  heldOutsideShifts?: HeldOutsideShift[];
}

export type StepId = 'block' | 'people' | 'outside' | 'contractors' | 'confirm';

export const STEPS: { id: StepId; title: string }[] = [
  { id: 'block', title: 'Block and shift types' },
  { id: 'people', title: 'People' },
  { id: 'outside', title: 'Outside shifts' },
  { id: 'contractors', title: 'Contractor shifts' },
  { id: 'confirm', title: 'Confirmation' },
];

export const isBuilt = (db: Pick<AppState, 'schedules'>, block: Block) =>
  db.schedules.some((s) => s.startDate === block.startDate);

// A new build starts on the first block in the window that isn't built yet,
// with every shift type (but retired ones) and everyone included.
export function newDraft(db: Pick<AppState, 'schedules' | 'shiftTypes' | 'users'>, blocks: Block[]): BuildDraft {
  const free = blocks.find((b) => !isBuilt(db, b));
  return {
    blockIndex: free ? free.index : null,
    shiftTypeIds: shiftTypesInUse(db.shiftTypes).map((s) => s.id),
    people: Object.fromEntries(db.users.map((u) => [u.id, personDraft(u)])),
    contractorShifts: [],
  };
}

// The draft's block: a Rebuild's fixed one, or the picked block of the
// window; undefined while none is picked.
export const draftBlock = (draft: BuildDraft, blocks: Block[]): DateRange | undefined =>
  draft.fixedBlock ?? blocks.find((b) => b.index === draft.blockIndex);

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// A Rebuild's draft, pre-filled from the schedule: its included shift types,
// people with the schedule's own Required/Max, and contractor shifts, on its
// fixed block. Shift types and people added since it was built start
// unchecked. Dropped, each with a notice: shift types since retired or
// deleted, people since removed, and contractor shifts that no longer fit (on
// a dropped shift type, beyond a shift's current seat count, or on a day that
// became a closed holiday).
export function rebuildDraft(
  db: Pick<AppState, 'shiftTypes' | 'users' | 'holidays'>, schedule: Schedule
): { draft: BuildDraft; notices: string[] } {
  const included = schedule.shiftTypeIds ?? db.shiftTypes.map((s) => s.id);
  const shiftTypeIds = shiftTypesInUse(db.shiftTypes).filter((s) => included.includes(s.id)).map((s) => s.id);
  const people = Object.fromEntries(db.users.map((u) => [u.id,
    schedule.userIds.includes(u.id)
      ? personDraft(u, schedule.personValues?.[u.id])
      : { ...personDraft(u), included: false },
  ]));
  const fixedBlock = { startDate: schedule.startDate, endDate: schedule.endDate };
  // Keep each contractor shift that still fits a seat of its own (the rule
  // the server checks on Run).
  const fit = contractorSeats(db, { ...fixedBlock, shiftTypeIds });
  const contractorShifts: ContractorDraft[] = contractorShiftsOf(schedule)
    .filter((c) => fit(c) === null)
    .map((c) => ({ date: c.date, shiftTypeId: c.shiftTypeId, label: c.label ?? '' }));
  const retiredTypes = retiredAmong(db.shiftTypes, included).length;
  const goneTypes = included.filter((id) => !db.shiftTypes.some((s) => s.id === id)).length;
  const gonePeople = schedule.userIds.filter((id) => !db.users.some((u) => u.id === id)).length;
  const goneContractors = contractorShiftsOf(schedule).length - contractorShifts.length;
  const notices = [
    ...(retiredTypes ? [retiredLeftOut(retiredTypes)] : []),
    ...(goneTypes ? [`${plural(goneTypes, 'deleted shift type')} left out`] : []),
    ...(gonePeople ? [`${plural(gonePeople, 'removed person', 'removed people')} left out`] : []),
    ...(goneContractors ? [`${removedNotice(goneContractors)} (no seat left for them)`] : []),
  ];
  return { draft: { blockIndex: null, fixedBlock, shiftTypeIds, people, contractorShifts }, notices };
}

// A change in step 1 and how many contractor shifts it removed.
export interface DraftChange {
  draft: BuildDraft;
  removed: number;
}

export const removedNotice = (n: number) => `${n} contractor shift${n === 1 ? '' : 's'} removed`;

// An open draft once the data shows shift types it includes as retired
// (ADR 0009): those types and their contractor shifts dropped, and the notice
// saying so ('' when nothing was retired, and the draft unchanged).
export function withoutRetired(draft: BuildDraft, db: Pick<AppState, 'shiftTypes'>): { draft: BuildDraft; notice: string } {
  const retired = new Set(retiredAmong(db.shiftTypes, draft.shiftTypeIds).map((s) => s.id));
  if (retired.size === 0) return { draft, notice: '' };
  const contractorShifts = draft.contractorShifts.filter((c) => !retired.has(c.shiftTypeId));
  const removed = draft.contractorShifts.length - contractorShifts.length;
  return {
    draft: { ...draft, shiftTypeIds: draft.shiftTypeIds.filter((id) => !retired.has(id)), contractorShifts },
    notice: [retiredLeftOut(retired.size), ...(removed ? [removedNotice(removed)] : [])].join(' · '),
  };
}

// Picking a different block clears every contractor shift: their dates belong
// to the old block.
export function withBlock(draft: BuildDraft, blockIndex: number | null): DraftChange {
  if (blockIndex === draft.blockIndex) return { draft, removed: 0 };
  return { draft: { ...draft, blockIndex, contractorShifts: [] }, removed: draft.contractorShifts.length };
}

// Checking or unchecking a shift type; unchecking drops only that type's
// contractor shifts.
export function withShiftTypeToggled(draft: BuildDraft, shiftTypeId: string): DraftChange {
  if (!draft.shiftTypeIds.includes(shiftTypeId))
    return { draft: { ...draft, shiftTypeIds: [...draft.shiftTypeIds, shiftTypeId] }, removed: 0 };
  const kept = draft.contractorShifts.filter((c) => c.shiftTypeId !== shiftTypeId);
  return {
    draft: { ...draft, shiftTypeIds: draft.shiftTypeIds.filter((id) => id !== shiftTypeId), contractorShifts: kept },
    removed: draft.contractorShifts.length - kept.length,
  };
}

// One shift on one day of the block in step 3, with its seats and the
// contractor shifts marked on them (as indexes into draft.contractorShifts).
export interface DayShift {
  shiftType: ShiftType;
  seats: number;
  contractors: number[];
}

// The block's seats by date, for the included shift types (closed holidays
// have none), in shift-type order.
export function seatsByDate(
  draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'holidays'>, block: DateRange
): Map<string, DayShift[]> {
  const byDate = new Map<string, DayShift[]>();
  const slots = scheduleSlots(db, { startDate: block.startDate, endDate: block.endDate, shiftTypeIds: draft.shiftTypeIds });
  for (const slot of slots) {
    const day = byDate.get(slot.date) ?? [];
    byDate.set(slot.date, day);
    let shift = day.find((d) => d.shiftType.id === slot.shiftTypeId);
    if (!shift) {
      shift = { shiftType: db.shiftTypes.find((s) => s.id === slot.shiftTypeId)!, seats: 0, contractors: [] };
      day.push(shift);
    }
    shift.seats++;
  }
  draft.contractorShifts.forEach((c, i) => {
    byDate.get(c.date)?.find((d) => d.shiftType.id === c.shiftTypeId)?.contractors.push(i);
  });
  return byDate;
}

export const withContractor = (draft: BuildDraft, seat: Slot): BuildDraft => ({
  ...draft, contractorShifts: [...draft.contractorShifts, { date: seat.date, shiftTypeId: seat.shiftTypeId, label: '' }],
});
export const withoutContractor = (draft: BuildDraft, index: number): BuildDraft => ({
  ...draft, contractorShifts: draft.contractorShifts.filter((_, i) => i !== index),
});
export const withContractorLabel = (draft: BuildDraft, index: number, label: string): BuildDraft => ({
  ...draft, contractorShifts: draft.contractorShifts.map((c, i) => (i === index ? { ...c, label } : c)),
});

export const includedUserIds = (draft: BuildDraft) =>
  Object.entries(draft.people).filter(([, p]) => p.included).map(([id]) => id);

// One included person's line in the Outside shifts step.
export interface OutsideShiftLine {
  user: User;
  outsideShifts: number; // their outside shifts in the block, whoever recorded them
  required: string; // Required as typed on the People step (read-only here)
  owed: number; // the shifts they owe: Required, lowered to their Max
  // Days in the block with a seat of the included shift types left after
  // contractor shifts, less away, must-off and outside-shift days.
  schedulableDays: number;
  short: boolean; // fewer schedulable days than shifts owed: they can't be given them all
}

// A held outside shift as the step shows it: an id of its own (never sent).
export type ShownOutsideShift = OutsideShift & { held?: true };

// The saved outside shifts, then the draft's held ones marked held.
export function outsideShiftsWithHeld(draft: BuildDraft, db: Pick<AppState, 'outsideShifts'>): ShownOutsideShift[] {
  return [
    ...(db.outsideShifts ?? []),
    ...(draft.heldOutsideShifts ?? []).map((h) => ({ ...h, id: `held:${h.userId}:${h.date}`, held: true as const })),
  ];
}

// The Outside shifts step's lines: the included people in roster order.
// Held outside shifts count as recorded.
export function outsideShiftSummary(draft: BuildDraft, saved: AppState, block: DateRange): OutsideShiftLine[] {
  const db = { ...saved, outsideShifts: outsideShiftsWithHeld(draft, saved) };
  const seats = withoutContractorShifts(
    scheduleSlots(db, { ...block, shiftTypeIds: draft.shiftTypeIds }), draft.contractorShifts);
  const seatDates = new Set(seats.map((s) => s.date));
  return db.users.filter((u) => draft.people[u.id]?.included).map((user) => {
    const row = draft.people[user.id];
    const owed = requiredShifts({ requiredShifts: parseValue(row.required) ?? null, maxShiftsOverride: parseValue(row.max) ?? null });
    const schedulable = schedulableDays(db, user, block, seatDates);
    return {
      user,
      outsideShifts: (db.outsideShifts ?? []).filter((o) =>
        o.userId === user.id && block.startDate <= o.date && o.date <= block.endDate).length,
      required: row.required,
      owed,
      schedulableDays: schedulable,
      short: schedulable < owed,
    };
  });
}

// Why the admin can't move on from `step` yet, or null when they can.
export function stepProblem(step: StepId, draft: BuildDraft, db: Pick<AppState, 'shiftTypes'>): string | null {
  if (step === 'block') {
    if (!draft.fixedBlock && draft.blockIndex === null) return 'Pick a schedule block.';
    if (shiftTypesInUse(db.shiftTypes).length === 0) return 'Add a shift type first.';
    if (draft.shiftTypeIds.length === 0) return 'Check at least one shift type.';
  }
  if (step === 'people') {
    const ids = includedUserIds(draft);
    if (ids.length === 0) return 'Check at least one person.';
    const bad = (t: string) => parseValue(t) === undefined;
    if (ids.some((id) => bad(draft.people[id].required) || bad(draft.people[id].max)))
      return 'Required and Max must be whole numbers of 0 or more, or blank.';
  }
  return null;
}

// A Rebuild's Run request: the draft's choices, the version it pre-filled
// from, whether the admin ticked "I understand", and the held outside shifts.
export function rebuildRequest(
  draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'users'>, expectedVersion: number, acknowledgedDiscards: boolean
): RebuildScheduleRequest {
  const { blockIndex: _, ...choices } = buildRequest(draft, db);
  return { ...choices, expectedVersion, acknowledgedDiscards, heldOutsideShifts: draft.heldOutsideShifts ?? [] };
}

// The Run request for a draft whose steps all pass.
export function buildRequest(draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'users'>): BuildScheduleRequest {
  return {
    blockIndex: draft.blockIndex!,
    // Shift-type and roster order, whatever order the admin ticked them in.
    shiftTypeIds: db.shiftTypes.filter((s) => draft.shiftTypeIds.includes(s.id)).map((s) => s.id),
    people: db.users.filter((u) => draft.people[u.id]?.included).map((u) => ({
      userId: u.id,
      // Valid once the people step passes; the server refuses anything else.
      ...(schedulePersonValues(parseValue(draft.people[u.id].required), parseValue(draft.people[u.id].max))
        ?? { requiredShifts: null, shiftMaximum: null }),
    })),
    contractorShifts: [...draft.contractorShifts]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((c) => ({ date: c.date, shiftTypeId: c.shiftTypeId, label: c.label.trim() || null })),
  };
}
