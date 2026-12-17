// Outside shifts and outside shift types (GLOSSARY.md, ADR 0010): the rules
// both the server and the browser read, so the two can't drift apart. Each
// function takes only the slice of state it reads, so the browser's per-tab
// data satisfies it.

import { hasRequiredRole } from './roles.js';
import type { OutsideShift, OutsideShiftType, User } from './types.js';

type RecordedOutsideShifts = { outsideShifts?: Pick<OutsideShift, 'date' | 'outsideShiftTypeId'>[] };

// Whether any outside shift dated `today` or later uses the type. Past ones
// don't: they've been worked, so their times no longer protect anything.
export function hasFutureOutsideShifts(data: RecordedOutsideShifts, type: Pick<OutsideShiftType, 'id'>, today: string): boolean {
  return (data.outsideShifts ?? []).some((o) => o.outsideShiftTypeId === type.id && o.date >= today);
}

// Why an outside shift type's times can't change, or null when they can:
// protected hours never move under a recorded outside shift, so another
// unit's new hours mean a new outside shift type.
export function outsideShiftTypeTimesLock(
  data: RecordedOutsideShifts, type: Pick<OutsideShiftType, 'id' | 'name'>, today: string
): string | null {
  return hasFutureOutsideShifts(data, type, today)
    ? `${type.name} has outside shifts recorded from today on, so its times can't change. Make a new outside shift type for the new times.`
    : null;
}

// Why an outside shift type can't be deleted, or null when it can (deleting
// it takes its past outside shifts with it).
export function outsideShiftTypeDeleteLock(
  data: RecordedOutsideShifts, type: Pick<OutsideShiftType, 'id' | 'name'>, today: string
): string | null {
  return hasFutureOutsideShifts(data, type, today)
    ? `${type.name} has outside shifts recorded from today on, so it can't be deleted.`
    : null;
}

// The outside shift types that can be recorded for `person`: the ones their
// roles allow, in list order.
export const outsideShiftTypesFor = <T extends Pick<OutsideShiftType, 'allowedRoles'>>(person: Pick<User, 'roles'>, types: T[]): T[] =>
  types.filter((t) => hasRequiredRole(person, t));
