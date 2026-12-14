// A shift type's lifecycle (ADR 0005, ADR 0009): once scheduled, its standby
// setting is fixed and it can't be deleted, only retired; a retired type is
// out of use, left out of every schedule built from then on (see GLOSSARY.md,
// "Retired shift type"). Pure and shared by the server and the browser, so
// the two can't drift apart. Each function takes only the slice of state it
// reads, so the browser's per-tab data satisfies it.

import type { Assignment, ShiftType } from './types.js';

// The data the locks read: the saved schedules (only saved ones: a generated
// schedule that hasn't been saved doesn't schedule anything).
export type SavedSchedules = { schedules: { assignments: Assignment[] }[] };

// Whether a shift type is scheduled: any saved schedule (past, current or
// future) has a person on a shift of that type (ADR 0005). Unfilled slots and
// contractor shifts don't count. The standby lock, the delete refusal and the
// retire refusal all rest on this one check.
export function isShiftTypeScheduled(data: SavedSchedules, st: Pick<ShiftType, 'id'>): boolean {
  return data.schedules.some((s) => s.assignments.some((a) => a.shiftTypeId === st.id && !!a.userId));
}

// Whether a shift type's standby setting is locked: the reason it can't
// change, or null when it can. It locks once the shift type is scheduled, so
// past schedules keep meaning what they meant when they were worked (ADR 0005).
export function standbyLock(data: SavedSchedules, st: Pick<ShiftType, 'id' | 'name'>): string | null {
  return isShiftTypeScheduled(data, st) ? `${st.name} is already scheduled; make a new shift type to change standby.` : null;
}

// Why a shift type can't be deleted, or null when it can: a scheduled type is
// retired instead (ADR 0009), since its shifts would stop counting.
export function deleteLock(data: SavedSchedules, st: Pick<ShiftType, 'id' | 'name'>): string | null {
  return isShiftTypeScheduled(data, st) ? `${st.name} is already scheduled, so it can't be deleted. Retire it instead.` : null;
}

// Why a shift type can't be retired, or null when it can: only a scheduled
// type is retired; one never scheduled is deleted instead (ADR 0009).
export function retireLock(data: SavedSchedules, st: Pick<ShiftType, 'id' | 'name'>): string | null {
  return isShiftTypeScheduled(data, st) ? null : `${st.name} was never scheduled, so delete it instead.`;
}

// Whether a shift type is in use: not retired.
export const isInUse = (st: Pick<ShiftType, 'retired'>): boolean => !st.retired;

// The shift types in use: the ones a new schedule can include.
export const shiftTypesInUse = <T extends Pick<ShiftType, 'retired'>>(shiftTypes: T[]): T[] =>
  shiftTypes.filter(isInUse);

// The retired shift types among `ids` (ids of deleted types aren't among
// them), in shift-type order.
export const retiredAmong = <T extends Pick<ShiftType, 'id' | 'retired'>>(shiftTypes: T[], ids: readonly string[]): T[] =>
  shiftTypes.filter((s) => !isInUse(s) && ids.includes(s.id));

// The note for retired shift types a draft or agent pass left out.
export const retiredLeftOut = (n: number) => `${n} retired shift type${n === 1 ? '' : 's'} left out`;
