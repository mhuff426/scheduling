// The build-schedule modal's draft: everything the admin has chosen so far,
// held in the modal until Run (closing it discards the draft). The steps are
// a list so later steps slot in; each step's problem (if any) disables Next
// with that reason. The server re-validates everything on Run.

import type { Block } from '../../shared/blocks.js';
import { usualValues } from '../../shared/settlement.js';
import { scheduleSlots } from '../../shared/slots.js';
import type { AppState, BuildScheduleRequest, PersonValues, ShiftType, Slot, User } from '../../shared/types.js';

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
// when it is neither.
export function parseValue(text: string): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  return /^\d+$/.test(t) ? Number(t) : undefined;
}

// A person's row as a new build starts it: included, with their usual values.
export function personDraft(user: User, values: PersonValues = usualValues(user)): PersonDraft {
  return { included: true, required: asText(values.requiredShifts), max: asText(values.shiftMaximum) };
}

// The person's usual value for `field` when the row's value differs from it
// (a Max of 0 is no maximum, the same as blank), else undefined.
export function changedFrom(user: User, row: PersonDraft, field: ValueField): number | null | undefined {
  const usual = usualValues(user)[FIELD_KEY[field]];
  const norm = (v: number | null | undefined) => (field === 'max' && v === 0 ? null : v);
  const typed = parseValue(row[field]);
  return norm(typed) === norm(usual) ? undefined : usual;
}

export const usualText = (user: User, field: ValueField) => asText(usualValues(user)[FIELD_KEY[field]]);

// One contractor shift marked in step 3; `label` is the name field as typed
// (blank shows "Contractor").
export interface ContractorDraft extends Slot {
  label: string;
}

export interface BuildDraft {
  blockIndex: number | null;
  shiftTypeIds: string[]; // the included shift types
  people: Record<string, PersonDraft>; // keyed by user id, one row per person
  contractorShifts: ContractorDraft[];
}

export type StepId = 'block' | 'people' | 'contractors' | 'confirm';

export const STEPS: { id: StepId; title: string }[] = [
  { id: 'block', title: 'Block and shift types' },
  { id: 'people', title: 'People' },
  { id: 'contractors', title: 'Contractor shifts' },
  { id: 'confirm', title: 'Confirmation' },
];

export const isBuilt = (db: Pick<AppState, 'schedules'>, block: Block) =>
  db.schedules.some((s) => s.startDate === block.startDate);

// A new build starts on the first block in the window that isn't built yet,
// with every shift type and everyone included.
export function newDraft(db: Pick<AppState, 'schedules' | 'shiftTypes' | 'users'>, blocks: Block[]): BuildDraft {
  const free = blocks.find((b) => !isBuilt(db, b));
  return {
    blockIndex: free ? free.index : null,
    shiftTypeIds: db.shiftTypes.map((s) => s.id),
    people: Object.fromEntries(db.users.map((u) => [u.id, personDraft(u)])),
    contractorShifts: [],
  };
}

// A change in step 1 and how many contractor shifts it removed.
export interface DraftChange {
  draft: BuildDraft;
  removed: number;
}

export const removedNotice = (n: number) => `${n} contractor shift${n === 1 ? '' : 's'} removed`;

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
  draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'holidays'>, block: Block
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

// Why the admin can't move on from `step` yet, or null when they can.
export function stepProblem(step: StepId, draft: BuildDraft, db: Pick<AppState, 'shiftTypes'>): string | null {
  if (step === 'block') {
    if (draft.blockIndex === null) return 'Pick a schedule block.';
    if (db.shiftTypes.length === 0) return 'Add a shift type first.';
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

// The Run request for a draft whose steps all pass.
export function buildRequest(draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'users'>): BuildScheduleRequest {
  return {
    blockIndex: draft.blockIndex!,
    // Shift-type and roster order, whatever order the admin ticked them in.
    shiftTypeIds: db.shiftTypes.filter((s) => draft.shiftTypeIds.includes(s.id)).map((s) => s.id),
    people: db.users.filter((u) => draft.people[u.id]?.included).map((u) => ({
      userId: u.id,
      requiredShifts: parseValue(draft.people[u.id].required) ?? null,
      shiftMaximum: parseValue(draft.people[u.id].max) ?? null,
    })),
    contractorShifts: [...draft.contractorShifts]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((c) => ({ date: c.date, shiftTypeId: c.shiftTypeId, label: c.label.trim() || null })),
  };
}
