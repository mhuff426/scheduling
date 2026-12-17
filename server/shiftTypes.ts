// Shift-type commands (ADR 0003): create, edit, delete and retire (ADR 0009),
// for whoever can configure scheduling. A retired type is out of the admin's
// reach: none of these find it.
import { newId } from './db.js';
import { ok, refuse, requireCan, type CommandContext, type Outcome } from './outcome.js';
import { staleRefusal, bumpVersion } from './staleness.js';
import { deleteLock, isInUse, retireLock, standbyLock } from '../shared/shiftTypeLifecycle.js';
import { PALETTE, pickColor } from '../shared/palette.js';
import { firstOutsideShiftClash } from './outsideShifts.js';
import type { Db, ShiftType } from '../shared/types.js';

const isTime = (s: unknown) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

const NOT_FOUND = 'Shift type not found.';

// The shift type the admin can still reach (not retired), or undefined.
const findInUse = (db: Db, id: string) => db.shiftTypes.find((s) => s.id === id && isInUse(s));
const OFF_PALETTE = 'Pick the shift type colour from the palette.';

// The palette colour asked for (#135), shaped like parseShiftType's result:
// { error } when it isn't one of the palette's colours, else { color }, which
// is undefined when none was given.
function parseColor(input: unknown): { error: string; color?: undefined } | { error?: undefined; color: string | undefined } {
  const asked = (input as any)?.color;
  if (asked == null) return { color: undefined };
  const c = typeof asked === 'string' ? asked.toLowerCase() : '';
  return PALETTE.includes(c) ? { color: c } : { error: OFF_PALETTE };
}

// Validate and normalize the shift-type fields shared by create and edit.
// Returns { error } on failure or { fields } on success.
export function parseShiftType(body: any): { error: string; fields?: undefined } | { error?: undefined; fields: Omit<ShiftType, 'id' | 'color'> } {
  const { name, startTime, endTime, frequency, dayOfWeek, staffRequired, minRun, maxRun, standby, allowedRoles } = body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) return { error: 'Shift name is required.' };
  if (!isTime(startTime) || !isTime(endTime))
    return { error: 'Start and end times are required (HH:MM).' };
  const freq = frequency === 'weekly' ? 'weekly' : 'daily';
  // Run target: a person stays on this shift type between minRun and maxRun
  // consecutive days. Blank = no grouping (min 1, no max).
  const min = Math.max(1, Number(minRun) || 1);
  const maxNum = Number(maxRun);
  const max = Number.isFinite(maxNum) && maxNum >= 1 ? Math.max(min, maxNum) : null;
  return {
    fields: {
      // Standby shifts don't count toward required shifts or the shift
      // maximum. Anything other than true means counting.
      standby: standby === true,
      name: name.trim(),
      startTime,
      endTime,
      frequency: freq,
      dayOfWeek: freq === 'weekly' ? Math.min(6, Math.max(0, Number(dayOfWeek) || 0)) : null,
      staffRequired: Math.max(1, Number(staffRequired) || 1),
      minRun: min,
      maxRun: max,
      allowedRoles: Array.isArray(allowedRoles) ? allowedRoles.filter((r: any) => typeof r === 'string') : [],
    },
  };
}

export function createShiftType(db: Db, { actor }: CommandContext, input: unknown): Outcome<ShiftType> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const { error, fields } = parseShiftType(input);
  if (error) return refuse('invalid', error);
  const asked = parseColor(input);
  if (asked.error) return refuse('invalid', asked.error);
  // No colour given: the palette rule, from the colours other shift types use.
  const color = asked.color ?? pickColor(db.shiftTypes.map((s) => s.color));
  const st: ShiftType = { id: newId('s'), ...fields!, color };
  db.shiftTypes.push(st);
  return ok(st);
}

export function editShiftType(
  db: Db, { actor }: CommandContext, input: { id: string; expectedVersion?: unknown; [field: string]: unknown }
): Outcome<ShiftType> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const st = findInUse(db, input.id);
  if (!st) return refuse('not_found', NOT_FOUND);
  const stale = staleRefusal(st, input.expectedVersion, `The shift type "${st.name}"`);
  if (stale) return stale;
  const { error, fields } = parseShiftType(input);
  if (error) return refuse('invalid', error);
  const { error: colorError, color } = parseColor(input);
  if (colorError) return refuse('invalid', colorError);
  // Standby is locked once the type is scheduled (ADR 0005); every other
  // field stays editable.
  const locked = fields!.standby !== st.standby ? standbyLock(db, st) : null;
  if (locked) return refuse('conflict', locked);
  // Mutating in place moves every saved shift of this type, so new times
  // must not put any of them within 8 hours of (or on the date of) its
  // person's outside shift: no saved schedule ever clashes with one (#142).
  if (fields!.startTime !== st.startTime || fields!.endTime !== st.endTime) {
    const edited = db.shiftTypes.map((s) => (s === st ? { ...st, ...fields! } : s));
    const clash = firstOutsideShiftClash({ ...db, shiftTypes: edited }, db.schedules, db.outsideShifts ?? []);
    if (clash)
      return refuse('conflict',
        `Those times would make ${clash.name}'s ${clash.shiftType.name} shift on ${clash.date} clash with their outside shift on ${clash.outsideDate}: an outside shift needs the day to itself and 8 hours of rest either side.`);
  }
  // Mutate in place so existing schedules keep referencing the same id.
  Object.assign(st, fields!, color ? { color } : {});
  bumpVersion(st);
  return ok(st);
}

export function deleteShiftType(db: Db, { actor }: CommandContext, { id }: { id: string }): Outcome<{ ok: true }> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const st = findInUse(db, id);
  if (!st) return refuse('not_found', NOT_FOUND);
  // A scheduled type can't be deleted (ADR 0009): its shifts would silently
  // stop counting in the schedules that hold it.
  const locked = deleteLock(db, st);
  if (locked) return refuse('conflict', locked);
  db.shiftTypes.splice(db.shiftTypes.indexOf(st), 1);
  return ok({ ok: true as const });
}

// Retire a scheduled shift type (ADR 0009): kept for the saved schedules that
// hold it, which go on showing, counting and trading it, but left out of
// every schedule built from then on and hidden from the admin. Not undone
// here. A never-scheduled type is deleted instead.
export function retireShiftType(db: Db, { actor }: CommandContext, { id }: { id: string }): Outcome<ShiftType> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const st = findInUse(db, id);
  if (!st) return refuse('not_found', NOT_FOUND);
  const never = retireLock(db, st);
  if (never) return refuse('conflict', never);
  st.retired = true;
  bumpVersion(st);
  return ok(st);
}
