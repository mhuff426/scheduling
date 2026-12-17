// Smoke test: tsx server/outsideShiftTypes.test.ts
// Outside shift type commands (ADR 0003, ADR 0010), against an in-memory Db.
import assert from 'assert';
import { createOutsideShiftType, editOutsideShiftType, deleteOutsideShiftType } from './outsideShiftTypes.js';
import { runCommand, type Mutate } from './outcome.js';
import { normalizeDb } from './db.js';
import { buildSchedule } from './schedules.js';
import { PALETTE } from '../shared/palette.js';
import { isOvernight, shiftBounds } from './eligibility.js';
import { hasRequiredRole } from '../shared/roles.js';
import type { CommandContext, Outcome } from './outcome.js';
import type { Db, User } from '../shared/types.js';

const TODAY = '2050-01-01';
const mkUser = (id: string, roles: string[]): User => ({ id, name: id, roles, vacationDays: 10, color: '#888' });
function mkDb(): Db {
  return {
    users: [mkUser('admin', ['role-employee', 'role-admin']), mkUser('emp', ['role-employee'])],
    roles: [], shiftTypes: [], settings: { maxVacationPerDay: 2 }, timeOff: [], schedules: [],
    trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
    outsideShiftTypes: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusal = (o: Outcome<unknown>) => (o.ok ? { reason: 'ok', message: '' } : { reason: o.refusal.reason, message: o.refusal.message });

const erNight = { name: '  ER night  ', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'] };

// ---- create ----
{
  const db = mkDb();
  const ost = value(createOutsideShiftType(db, as(db, 'admin'), erNight));
  assert.deepEqual(
    { name: ost.name, startTime: ost.startTime, endTime: ost.endTime, allowedRoles: ost.allowedRoles, version: ost.version },
    { name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'], version: 1 });
  assert.deepEqual(db.outsideShiftTypes, [ost]);
  assert.deepEqual(db.shiftTypes, [], 'an outside shift type is not a shift type');
}

{
  // No roles given (or junk among them): open to everyone, including someone
  // with only the Employee role.
  const db = mkDb();
  const open = value(createOutsideShiftType(db, as(db, 'admin'), { name: 'Float', startTime: '07:00', endTime: '19:00' }));
  assert.deepEqual(open.allowedRoles, []);
  assert.equal(hasRequiredRole(db.users[1], open), true, 'no roles = anyone');
  const mixed = value(createOutsideShiftType(db, as(db, 'admin'), { ...erNight, allowedRoles: ['role-er', 7, null] }));
  assert.deepEqual(mixed.allowedRoles, ['role-er']);
  assert.equal(hasRequiredRole(db.users[1], mixed), false, 'roles restrict who can have one');
}
{
  // Validation and permission refusals leave the list unchanged.
  const db = mkDb();
  assert.deepEqual(refusal(createOutsideShiftType(db, as(db, 'admin'), { ...erNight, name: '   ' })),
    { reason: 'invalid', message: 'Outside shift type name is required.' });
  assert.deepEqual(refusal(createOutsideShiftType(db, as(db, 'admin'), { ...erNight, startTime: '7pm' })),
    { reason: 'invalid', message: 'Start and end times are required (HH:MM).' });
  assert.deepEqual(refusal(createOutsideShiftType(db, as(db, 'admin'), { ...erNight, endTime: undefined })),
    { reason: 'invalid', message: 'Start and end times are required (HH:MM).' });
  assert.deepEqual(refusal(createOutsideShiftType(db, as(db, 'admin'), undefined)),
    { reason: 'invalid', message: 'Outside shift type name is required.' });
  assert.deepEqual(refusal(createOutsideShiftType(db, as(db, 'emp'), erNight)),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.deepEqual(db.outsideShiftTypes, []);
}
{
  // Data predating the list: the first create starts it.
  const db = mkDb();
  delete db.outsideShiftTypes;
  value(createOutsideShiftType(db, as(db, 'admin'), erNight));
  assert.deepEqual(db.outsideShiftTypes!.map((o) => o.name), ['ER night']);
}

// ---- edit ----
const seeded = (): Db => {
  const db = mkDb();
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'], version: 1 }];
  return db;
};
{
  // Rename, retime and change roles, in place (so its outside shifts keep the id).
  const db = seeded();
  const ost = value(editOutsideShiftType(db, as(db, 'admin'), {
    id: 'ost-er', expectedVersion: 1, name: ' 4W float ', startTime: '07:00', endTime: '19:30', allowedRoles: [],
  }));
  assert.equal(ost, db.outsideShiftTypes![0], 'edited in place');
  assert.deepEqual(ost, { id: 'ost-er', name: '4W float', startTime: '07:00', endTime: '19:30', allowedRoles: [], version: 2 });
  // No expectedVersion skips the check.
  assert.equal(value(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er' })).version, 3);
}
{
  const db = seeded();
  const before = structuredClone(db.outsideShiftTypes);
  assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', expectedVersion: 4 })),
    { reason: 'stale', message: 'The outside shift type "ER night" was changed by someone else — the view has been refreshed with the latest data. Please retry.' });
  assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'nope' })),
    { reason: 'not_found', message: 'Outside shift type not found.' });
  assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', name: '' })),
    { reason: 'invalid', message: 'Outside shift type name is required.' });
  assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', endTime: '25' })),
    { reason: 'invalid', message: 'Start and end times are required (HH:MM).' });
  assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'emp'), { ...erNight, id: 'ost-er' })),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.deepEqual(db.outsideShiftTypes, before, 'a refused edit changes nothing');
}
{
  // Through the adapter: a stale edit is a 409 version conflict and rolls back.
  let db = seeded();
  const mutate: Mutate = async (fn) => { const draft = structuredClone(db); const r = await fn(draft); db = draft; return r; };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) =>
    editOutsideShiftType(d, ctx, { ...erNight, name: 'Renamed', id: 'ost-er', expectedVersion: 9 }));
  assert.equal(res.status, 409);
  assert.equal((res.body as any).code, 'version_conflict');
  assert.equal(db.outsideShiftTypes![0].name, 'ER night');
}

// ---- delete ----
{
  const db = seeded();
  assert.deepEqual(refusal(deleteOutsideShiftType(db, as(db, 'emp'), { id: 'ost-er' })),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.deepEqual(refusal(deleteOutsideShiftType(db, as(db, 'admin'), { id: 'nope' })),
    { reason: 'not_found', message: 'Outside shift type not found.' });
  assert.equal(db.outsideShiftTypes!.length, 1);
  assert.deepEqual(value(deleteOutsideShiftType(db, as(db, 'admin'), { id: 'ost-er' })), { ok: true });
  assert.deepEqual(db.outsideShiftTypes, []);
  assert.deepEqual(refusal(deleteOutsideShiftType(db, as(db, 'admin'), { id: 'ost-er' })),
    { reason: 'not_found', message: 'Outside shift type not found.' }, 'gone once deleted');
}

// ---- in-use locks: times and delete, while any future outside shift uses the type ----
{
  // A future outside shift (today counts) locks the times; name and roles stay editable.
  for (const date of [TODAY, '2050-02-01']) {
    const db = seeded();
    db.outsideShifts = [{ id: 'os1', userId: 'emp', date, outsideShiftTypeId: 'ost-er', version: 1 }];
    assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', startTime: '20:00' })),
      { reason: 'conflict', message: 'ER night has outside shifts recorded from today on, so its times can\'t change. Make a new outside shift type for the new times.' });
    assert.deepEqual(refusal(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', endTime: '08:00' })),
      { reason: 'conflict', message: 'ER night has outside shifts recorded from today on, so its times can\'t change. Make a new outside shift type for the new times.' });
    const renamed = value(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', name: 'ER nights', allowedRoles: [] }));
    assert.deepEqual([renamed.name, renamed.startTime, renamed.endTime, renamed.allowedRoles], ['ER nights', '19:00', '07:00', []]);
    assert.deepEqual(refusal(deleteOutsideShiftType(db, as(db, 'admin'), { id: 'ost-er' })),
      { reason: 'conflict', message: 'ER nights has outside shifts recorded from today on, so it can\'t be deleted.' });
    assert.equal(db.outsideShiftTypes!.length, 1);
    assert.equal(db.outsideShifts.length, 1);
  }
}
{
  // Only past outside shifts: times change freely, and delete takes those records with it
  // (leaving other types' outside shifts alone).
  const db = seeded();
  db.outsideShiftTypes!.push({ id: 'ost-float', name: 'Float', startTime: '07:00', endTime: '15:00', allowedRoles: [], version: 1 });
  db.outsideShifts = [
    { id: 'os1', userId: 'emp', date: '2049-12-31', outsideShiftTypeId: 'ost-er', version: 1 },
    { id: 'os2', userId: 'emp', date: '2049-12-30', outsideShiftTypeId: 'ost-float', version: 1 },
    { id: 'os3', userId: 'emp', date: '2050-02-01', outsideShiftTypeId: 'ost-float', version: 1 },
  ];
  assert.equal(value(editOutsideShiftType(db, as(db, 'admin'), { ...erNight, id: 'ost-er', startTime: '20:00' })).startTime, '20:00');
  value(deleteOutsideShiftType(db, as(db, 'admin'), { id: 'ost-er' }));
  assert.deepEqual(db.outsideShiftTypes!.map((o) => o.id), ['ost-float']);
  assert.deepEqual(db.outsideShifts.map((o) => o.id), ['os2', 'os3']);
}

// ---- overnight: an end at or before the start rolls to the next day ----
{
  const db = mkDb();
  const night = value(createOutsideShiftType(db, as(db, 'admin'), erNight));
  const day = value(createOutsideShiftType(db, as(db, 'admin'), { name: 'Float', startTime: '07:00', endTime: '19:00' }));
  const allDay = value(createOutsideShiftType(db, as(db, 'admin'), { name: 'Double', startTime: '07:00', endTime: '07:00' }));
  assert.equal(isOvernight(night), true, '19:00-07:00 is overnight');
  assert.equal(isOvernight(allDay), true, 'an end equal to the start is overnight (24 hours)');
  assert.equal(isOvernight(day), false, '07:00-19:00 is not');
  // Its one occurrence ends the next morning: 12 hours long.
  const [start, end] = shiftBounds('2050-03-01', night);
  assert.equal(end - start, 12 * 60);
  const [s2, e2] = shiftBounds('2050-03-01', allDay);
  assert.equal(e2 - s2, 24 * 60);
}

// ---- older data ----
{
  // Loaded data (a JSON import, an e2e reset, a database from before the list)
  // without outside shift types gets an empty list; a type missing its roles
  // or version gets anyone and the initial version.
  const old = mkDb();
  delete old.outsideShiftTypes;
  assert.deepEqual(normalizeDb(old).outsideShiftTypes, []);
  const partial = mkDb();
  partial.outsideShiftTypes = [{ id: 'ost-x', name: 'X', startTime: '07:00', endTime: '19:00' } as any];
  assert.deepEqual(normalizeDb(partial).outsideShiftTypes,
    [{ id: 'ost-x', name: 'X', startTime: '07:00', endTime: '19:00', allowedRoles: [], version: 1 }]);
  // Idempotent: a second load changes nothing.
  assert.deepEqual(normalizeDb(structuredClone(partial)), partial);
}

// ---- never part of a schedule (ADR 0010) ----
{
  // A build seats only shift types: an outside shift type never makes a
  // seat, and can't be asked for as one of the included shift types.
  const db = seeded();
  db.settings.cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks', lengthValue: 1 };
  db.shiftTypes = [{ id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: PALETTE[0] }];
  const people = db.users.map((u) => ({ userId: u.id, requiredShifts: null, shiftMaximum: null }));
  const built = value(buildSchedule(db, as(db, 'admin'), { blockIndex: 0, shiftTypeIds: ['day'], people }));
  assert.deepEqual(built.shiftTypeIds, ['day']);
  assert.deepEqual([...new Set([...built.assignments, ...built.unfilled].map((a) => a.shiftTypeId))], ['day'], 'seats only for the shift type');
  assert.deepEqual(refusal(buildSchedule(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day', 'ost-er'], people })),
    { reason: 'invalid', message: 'A shift type in this schedule no longer exists.' });
}

console.log('outsideShiftTypes tests passed');
