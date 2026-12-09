// The build-schedule modal's draft: everything the admin has chosen so far,
// held in the modal until Run (closing it discards the draft). The steps are
// a list so later steps slot in; each step's problem (if any) disables Next
// with that reason. The server re-validates everything on Run.

import type { Block } from '../../shared/blocks.js';
import { usualValues } from '../../shared/settlement.js';
import type { AppState, BuildScheduleRequest, PersonValues, User } from '../../shared/types.js';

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

export interface BuildDraft {
  blockIndex: number | null;
  shiftTypeIds: string[]; // the included shift types
  people: Record<string, PersonDraft>; // keyed by user id, one row per person
}

export type StepId = 'block' | 'people' | 'confirm';

export const STEPS: { id: StepId; title: string }[] = [
  { id: 'block', title: 'Block and shift types' },
  { id: 'people', title: 'People' },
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
  };
}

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
  };
}
