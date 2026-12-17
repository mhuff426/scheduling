// Outside shift commands (ADR 0003, GLOSSARY.md "Outside shift"): record and
// remove. A person manages their own outside shifts; anyone who may manage
// others' time off (today, an admin) manages anyone's. No notification is sent
// either way: the person already knows where they work.
import { newId } from './db.js';
import { ok, refuse, requireCan, type CommandContext, type Outcome, type Refused } from './outcome.js';
import { isDate } from '../shared/blocks.js';
import { hasRequiredRole } from '../shared/roles.js';
import { clashes } from './eligibility.js';
import { occurrenceOf, type Occurrence } from '../shared/dayFacts.js';
import type { Db, OutsideShift, Schedule, ShiftType, User } from '../shared/types.js';

// The list, created on data predating it (normalizeDb fills it in on load).
const list = (db: Db) => (db.outsideShifts ??= []);

// Whose outside shift this is: the actor's own unless another person is
// named, which takes manage others' time off.
function personFor(db: Db, actor: User, userId: unknown, msg: string): Outcome<User> {
  if (userId === undefined || userId === actor.id) return ok(actor);
  const no = requireCan(actor, 'manageOthersTimeOff', msg);
  if (no) return no;
  const person = db.users.find((u) => u.id === userId);
  return person ? ok(person) : refuse('not_found', 'User not found.');
}

// The first shift `userId` holds in any saved schedule that clashes with
// `outside` (an outside shift's occurrence), or null when none does.
export function savedShiftClashing(
  db: Pick<Db, 'schedules' | 'shiftTypes'>, userId: string, outside: Occurrence
): { date: string; shiftType: Db['shiftTypes'][number] } | null {
  const byId = new Map(db.shiftTypes.map((st) => [st.id, st]));
  for (const s of db.schedules)
    for (const a of s.assignments) {
      if (a.userId !== userId) continue;
      const st = byId.get(a.shiftTypeId);
      if (st && clashes(outside, occurrenceOf(a.date, st)))
        return { date: a.date, shiftType: st };
    }
  return null;
}

// The first of `outsideShifts` that a shift held in `schedules` clashes with:
// whose it is (their name), that shift's date and type, and the outside
// shift's date. Null when none clashes. Outside shifts whose type is gone
// protect nothing. The guarantee (#142): no saved schedule ever clashes with
// an outside shift.
export function firstOutsideShiftClash(
  db: Pick<Db, 'users' | 'shiftTypes' | 'outsideShiftTypes'>, schedules: Schedule[], outsideShifts: OutsideShift[],
): { name: string; date: string; shiftType: ShiftType; outsideDate: string } | null {
  const typeById = new Map((db.outsideShiftTypes ?? []).map((t) => [t.id, t]));
  const only = { schedules, shiftTypes: db.shiftTypes };
  for (const o of outsideShifts) {
    const type = typeById.get(o.outsideShiftTypeId);
    if (!type) continue;
    const clashingShift = savedShiftClashing(only, o.userId, occurrenceOf(o.date, type));
    if (!clashingShift) continue;
    const name = db.users.find((u) => u.id === o.userId)?.name ?? o.userId;
    return { name, ...clashingShift, outsideDate: o.date };
  }
  return null;
}

/**
 * Why `schedule` can't be saved alongside these outside shifts: the first
 * assignment that clashes with one of its person's outside shifts (same date,
 * or under 8 hours' rest: eligibility's clashes), naming the person and both
 * dates. Null when none clashes.
 */
export function outsideShiftClash(
  db: Pick<Db, 'users' | 'shiftTypes' | 'outsideShiftTypes'>, schedule: Schedule, outsideShifts: OutsideShift[]
): string | null {
  const clash = firstOutsideShiftClash(db, [schedule], outsideShifts);
  return clash
    ? `${clash.name}'s ${clash.shiftType.name} shift on ${clash.date} clashes with an outside shift on ${clash.outsideDate}. Run the build again to plan around it.`
    : null;
}

// outsideShiftProblem's answer when the only problem is a clash with the
// schedule being rebuilt: a held outside shift (GLOSSARY.md).
export const HELD = 'held';

// Why `person` can't have an outside shift of type `outsideShiftTypeId` on
// `date` (as of `today`), or null. `also` are outside shifts not saved yet
// (held in a rebuild) that count as recorded; `rebuilding` is the schedule a
// rebuild replaces, whose shifts don't count as held: when a clash with it is
// the only problem, the answer is HELD rather than null. `whose` words the
// clash reason ("your" or "Ann's").
export function outsideShiftProblem(
  db: Db, today: string, person: User, input: { date?: unknown; outsideShiftTypeId?: unknown },
  opts: { whose: string; also?: OutsideShift[]; rebuilding?: string },
): Refused | typeof HELD | null {
  const { date } = input;
  if (!isDate(date)) return refuse('invalid', 'Invalid date.');
  if (date < today) return refuse('invalid', "Outside shifts can't be recorded on past dates.");
  const type = (db.outsideShiftTypes ?? []).find((o) => o.id === input.outsideShiftTypeId);
  if (!type) return refuse('not_found', 'Outside shift type not found.');
  // Only on record: a person who later loses the role keeps what's recorded.
  if (!hasRequiredRole(person, type)) return refuse('invalid', `${person.name}'s roles don't allow ${type.name}.`);
  if ([...list(db), ...(opts.also ?? [])].some((o) => o.userId === person.id && o.date === date))
    return refuse('conflict', 'There is already an outside shift on that day. Remove it first.');
  // A date never holds both an outside shift and a must-off or preferred-off
  // request (requestMustOff refuses the reverse). Away time may overlap.
  if (db.timeOff.some((t) => t.userId === person.id && t.date === date))
    return refuse('conflict', 'There is a must-off or preferred-off request on that day. Remove the request first.');
  // No saved schedule may ever clash with an outside shift.
  const outside = occurrenceOf(date, type);
  const others = db.schedules.filter((s) => s.id !== opts.rebuilding);
  const clashingShift = savedShiftClashing({ schedules: others, shiftTypes: db.shiftTypes }, person.id, outside);
  if (clashingShift)
    return refuse('conflict',
      `That clashes with ${opts.whose} ${clashingShift.shiftType.name} shift on ${clashingShift.date}: an outside shift needs the day to itself and 8 hours of rest either side.`);
  const rebuilt = db.schedules.filter((s) => s.id === opts.rebuilding);
  return savedShiftClashing({ schedules: rebuilt, shiftTypes: db.shiftTypes }, person.id, outside) ? HELD : null;
}

// Records an outside shift for the actor, or (with manage others' time off)
// for the person named. Refused on a past date, for a type the person's roles
// don't allow, on a date that already has an outside shift or a must-off or
// preferred-off request, or when it clashes with a shift the person holds in
// a saved schedule (the reason names that shift).
//
// While rebuilding schedule `rebuildingScheduleId` (which takes build
// schedules), one that clashes only with that schedule is held instead
// (#149): returned with `held: true` and not saved. The rebuild carries it
// and saves it with the rebuilt schedule; cancelling the rebuild drops it.
export function recordOutsideShift(
  db: Db, { actor, today }: CommandContext,
  input: { userId?: unknown; date?: unknown; outsideShiftTypeId?: unknown; rebuildingScheduleId?: unknown },
): Outcome<OutsideShift & { held?: true }> {
  const who = personFor(db, actor, input.userId, 'You can only record your own outside shifts.');
  if (!who.ok) return who;
  const person = who.value;
  const whose = person.id === actor.id ? 'your' : `${person.name}'s`;
  let rebuilding: string | undefined;
  if (input.rebuildingScheduleId !== undefined && input.rebuildingScheduleId !== null) {
    const no = requireCan(actor, 'buildSchedules');
    if (no) return no;
    if (!db.schedules.some((s) => s.id === input.rebuildingScheduleId)) return refuse('not_found', 'Schedule not found.');
    rebuilding = input.rebuildingScheduleId as string;
  }
  const problem = outsideShiftProblem(db, today, person, input, { whose, rebuilding });
  if (problem && problem !== HELD) return problem;
  const entry: OutsideShift = {
    id: newId('os'), userId: person.id, date: input.date as string, outsideShiftTypeId: input.outsideShiftTypeId as string, version: 1,
  };
  // Clashes only with the schedule being rebuilt: held, not saved.
  if (problem === HELD) return ok({ ...entry, held: true as const });
  list(db).push(entry);
  return ok(entry);
}

// Removes outside shift `id`: the actor's own, or anyone's with manage others'
// time off. Past ones stay: history isn't rewritten.
export function removeOutsideShift(db: Db, { actor, today }: CommandContext, { id }: { id: string }): Outcome<{ ok: true }> {
  const shifts = list(db);
  const idx = shifts.findIndex((o) => o.id === id);
  if (idx === -1) return refuse('not_found', 'Outside shift not found.');
  const who = personFor(db, actor, shifts[idx].userId, 'You can only remove your own outside shifts.');
  if (!who.ok) return who;
  if (shifts[idx].date < today) return refuse('invalid', "Past outside shifts can't be removed.");
  shifts.splice(idx, 1);
  return ok({ ok: true as const });
}
