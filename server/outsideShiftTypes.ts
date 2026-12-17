// Outside shift type commands (ADR 0003, ADR 0010): create, edit and delete,
// for whoever can configure scheduling. Outside shift types are their own
// list, never shift types: nothing here touches db.shiftTypes, so no schedule
// can include one or seat anyone on it.
import { newId } from './db.js';
import { ok, refuse, requireCan, type CommandContext, type Outcome } from './outcome.js';
import { staleRefusal, bumpVersion } from './staleness.js';
import { outsideShiftTypeDeleteLock, outsideShiftTypeTimesLock } from '../shared/outsideShifts.js';
import type { Db, OutsideShiftType } from '../shared/types.js';

const isTime = (s: unknown) => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

const NOT_FOUND = 'Outside shift type not found.';

type Fields = Omit<OutsideShiftType, 'id' | 'version'>;

// Validate and normalize the fields shared by create and edit: { error } on
// failure, { fields } on success. No roles = open to everyone.
function parseOutsideShiftType(body: any): { error: string; fields?: undefined } | { error?: undefined; fields: Fields } {
  const { name, startTime, endTime, allowedRoles } = body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) return { error: 'Outside shift type name is required.' };
  if (!isTime(startTime) || !isTime(endTime)) return { error: 'Start and end times are required (HH:MM).' };
  return {
    fields: {
      name: name.trim(),
      startTime,
      endTime,
      allowedRoles: Array.isArray(allowedRoles) ? allowedRoles.filter((r: unknown) => typeof r === 'string') : [],
    },
  };
}

// The list, created on data predating it (normalizeDb fills it in on load).
const list = (db: Db) => (db.outsideShiftTypes ??= []);

export function createOutsideShiftType(db: Db, { actor }: CommandContext, input: unknown): Outcome<OutsideShiftType> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const { error, fields } = parseOutsideShiftType(input);
  if (error) return refuse('invalid', error);
  const ost: OutsideShiftType = { id: newId('ost'), ...fields!, version: 1 };
  list(db).push(ost);
  return ok(ost);
}

// Name, times and roles all change in place, so the type keeps its id. The
// times are locked while any outside shift from today on uses the type.
export function editOutsideShiftType(
  db: Db, { actor, today }: CommandContext, input: { id: string; expectedVersion?: unknown; [field: string]: unknown }
): Outcome<OutsideShiftType> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const ost = list(db).find((o) => o.id === input.id);
  if (!ost) return refuse('not_found', NOT_FOUND);
  const stale = staleRefusal(ost, input.expectedVersion, `The outside shift type "${ost.name}"`);
  if (stale) return stale;
  const { error, fields } = parseOutsideShiftType(input);
  if (error) return refuse('invalid', error);
  if (fields!.startTime !== ost.startTime || fields!.endTime !== ost.endTime) {
    const locked = outsideShiftTypeTimesLock(db, ost, today);
    if (locked) return refuse('conflict', locked);
  }
  Object.assign(ost, fields!);
  bumpVersion(ost);
  return ok(ost);
}

export function deleteOutsideShiftType(db: Db, { actor, today }: CommandContext, { id }: { id: string }): Outcome<{ ok: true }> {
  const no = requireCan(actor, 'configureScheduling');
  if (no) return no;
  const types = list(db);
  const ost = types.find((o) => o.id === id);
  if (!ost) return refuse('not_found', NOT_FOUND);
  const locked = outsideShiftTypeDeleteLock(db, ost, today);
  if (locked) return refuse('conflict', locked);
  types.splice(types.indexOf(ost), 1);
  // Its past outside shifts go with it (no cross-collection foreign keys).
  if (db.outsideShifts) db.outsideShifts = db.outsideShifts.filter((o) => o.outsideShiftTypeId !== id);
  return ok({ ok: true as const });
}
