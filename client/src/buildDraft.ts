// The build-schedule modal's draft: everything the admin has chosen so far,
// held in the modal until Run (closing it discards the draft). The steps are
// a list so later steps slot in; each step's problem (if any) disables Next
// with that reason. The server re-validates everything on Run.

import type { Block } from '../../shared/blocks.js';
import type { AppState, BuildScheduleRequest } from '../../shared/types.js';

// One person's row in step 2.
export interface PersonDraft {
  included: boolean;
}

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
    people: Object.fromEntries(db.users.map((u) => [u.id, { included: true }])),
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
  if (step === 'people' && includedUserIds(draft).length === 0) return 'Check at least one person.';
  return null;
}

// The Run request for a draft whose steps all pass.
export function buildRequest(draft: BuildDraft, db: Pick<AppState, 'shiftTypes' | 'users'>): BuildScheduleRequest {
  return {
    blockIndex: draft.blockIndex!,
    // Shift-type and roster order, whatever order the admin ticked them in.
    shiftTypeIds: db.shiftTypes.filter((s) => draft.shiftTypeIds.includes(s.id)).map((s) => s.id),
    people: db.users.filter((u) => draft.people[u.id]?.included).map((u) => ({ userId: u.id })),
  };
}
