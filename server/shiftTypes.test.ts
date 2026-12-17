// Smoke test: tsx server/shiftTypes.test.ts
import assert from 'assert';
import { createShiftType, editShiftType, deleteShiftType, retireShiftType } from './shiftTypes.js';
import { generateSchedule } from './scheduler.js';
import { normalizeDb } from './db.js';
import { runCommand, type CommandContext, type Mutate, type Outcome } from './outcome.js';
import { PALETTE } from '../shared/palette.js';
import type { Db, Schedule, ShiftType, User } from '../shared/types.js';

const TODAY = '2050-01-01';
const mkUser = (id: string, roles: string[]): User => ({ id, name: id, roles, vacationDays: 10, color: '#888' });
const day = (): ShiftType => ({ id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: PALETTE[0] });
function mkDb(): Db {
  return {
    users: [mkUser('admin', ['role-employee', 'role-admin']), mkUser('emp', ['role-employee'])],
    roles: [], shiftTypes: [day()], settings: { maxVacationPerDay: 2 }, timeOff: [], schedules: [],
    trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusal = (o: Outcome<unknown>) => (o.ok ? { reason: 'ok', message: '' } : { reason: o.refusal.reason, message: o.refusal.message });

const valid = { name: '  Night  ', startTime: '22:00', endTime: '06:00' };

// ---- create ----
{
  const db = mkDb();
  const st = value(createShiftType(db, as(db, 'admin'), valid));
  assert.equal(st.name, 'Night');
  assert.ok(st.id.startsWith('s-'));
  assert.deepEqual(db.shiftTypes.map((s) => s.name), ['Day', 'Night']);
  // Defaults: daily, staff 1, run 1..none, counting, anyone.
  assert.equal(st.frequency, 'daily');
  assert.equal(st.dayOfWeek, null);
  assert.equal(st.staffRequired, 1);
  assert.equal(st.minRun, 1);
  assert.equal(st.maxRun, null);
  assert.equal(st.standby, false, 'a new shift type is counting by default');
  assert.deepEqual(st.allowedRoles, []);
}
{
  // Clamps: weekly day 0..6, max run never below min run; standby kept.
  const db = mkDb();
  const st = value(createShiftType(db, as(db, 'admin'), {
    ...valid, frequency: 'weekly', dayOfWeek: 9, staffRequired: 0, minRun: 3, maxRun: 2, standby: true,
    allowedRoles: ['role-a', 7],
  }));
  assert.equal(st.dayOfWeek, 6);
  assert.equal(st.staffRequired, 1);
  assert.equal(st.minRun, 3);
  assert.equal(st.maxRun, 3);
  assert.equal(st.standby, true, 'standby round-trips on create');
  assert.deepEqual(st.allowedRoles, ['role-a']);
}
{
  const db = mkDb();
  assert.deepEqual(refusal(createShiftType(db, as(db, 'admin'), { ...valid, name: '   ' })),
    { reason: 'invalid', message: 'Shift name is required.' });
  assert.deepEqual(refusal(createShiftType(db, as(db, 'admin'), { ...valid, startTime: '8am' })),
    { reason: 'invalid', message: 'Start and end times are required (HH:MM).' });
  assert.deepEqual(refusal(createShiftType(db, as(db, 'admin'), { ...valid, endTime: undefined })),
    { reason: 'invalid', message: 'Start and end times are required (HH:MM).' });
  assert.deepEqual(refusal(createShiftType(db, as(db, 'emp'), valid)),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.equal(db.shiftTypes.length, 1);
}

{
  // Standby is yes/no: anything other than true is counting, and an incoming
  // weight is ignored (weight 0 no longer means standby).
  const db = mkDb();
  for (const standby of ['true', 1, 'yes', null, undefined]) {
    assert.equal(value(createShiftType(db, as(db, 'admin'), { ...valid, standby })).standby, false, `standby ${standby} is counting`);
  }
  const st = value(createShiftType(db, as(db, 'admin'), { ...valid, weight: 0 }));
  assert.equal(st.standby, false, 'weight 0 does not make it standby');
  assert.ok(!('weight' in st), 'weight is not stored');
}

// ---- edit ----
{
  const db = mkDb();
  const st = value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', expectedVersion: 1 }));
  assert.equal(st, db.shiftTypes[0], 'edited in place so schedules keep the id');
  assert.equal(st.id, 'day');
  assert.equal(st.name, 'Night');
  assert.equal(st.version, 2);
  // No expectedVersion skips the check.
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day' })).version, 3);
}
{
  // Standby round-trips on edit, both ways; an incoming weight is ignored.
  const db = mkDb();
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', standby: true })).standby, true);
  assert.equal(db.shiftTypes[0].standby, true);
  const st = value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', standby: false, weight: 0 }));
  assert.equal(st.standby, false);
  assert.ok(!('weight' in st), 'weight is not stored');
}
{
  const db = mkDb();
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', expectedVersion: 5 })),
    { reason: 'stale', message: 'The shift type "Day" was changed by someone else — the view has been refreshed with the latest data. Please retry.' });
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'nope' })),
    { reason: 'not_found', message: 'Shift type not found.' });
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', name: '' })),
    { reason: 'invalid', message: 'Shift name is required.' });
  assert.deepEqual(refusal(editShiftType(db, as(db, 'emp'), { ...valid, id: 'day' })),
    { reason: 'forbidden', message: 'Admin access required.' });
}

// ---- standby is locked once the shift type is scheduled (ADR 0005) ----
const backup = (): ShiftType => ({ ...day(), id: 'backup', name: 'Backup', standby: true });
const savedSchedule = (assignments: Schedule['assignments'], unfilled: Schedule['unfilled'] = []): Schedule => ({
  id: 'sch-1', startDate: '2026-06-01', endDate: '2026-06-07', userIds: ['emp'], createdAt: '2026-05-01T00:00:00Z', version: 1,
  assignments, unfilled,
});
{
  // Someone holds a Backup shift in a saved schedule: changing standby is
  // refused, and the shift type is unchanged.
  const db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  const before = structuredClone(db.shiftTypes);
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'backup', standby: false })),
    { reason: 'conflict', message: 'Backup is already scheduled; make a new shift type to change standby.' });
  assert.deepEqual(db.shiftTypes, before, 'a refused edit leaves the shift type unchanged');
  // The same holds the other way: a counting type can't become standby.
  db.schedules[0].assignments.push({ date: '2026-06-03', shiftTypeId: 'day', userId: 'emp' });
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', name: 'Day', standby: true })),
    { reason: 'conflict', message: 'Day is already scheduled; make a new shift type to change standby.' });
  assert.equal(db.shiftTypes[0].standby, false);
}
{
  // Through the adapter: refused with 409 conflict and rolled back.
  let db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  const mutate: Mutate = async (fn) => { const draft = structuredClone(db); const r = await fn(draft); db = draft; return r; };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) =>
    editShiftType(d, ctx, { ...valid, id: 'backup', standby: false }));
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'Backup is already scheduled; make a new shift type to change standby.', code: 'conflict' });
  assert.equal(db.shiftTypes[1].name, 'Backup');
  assert.equal(db.shiftTypes[1].standby, true);
}
{
  // Not scheduled yet: standby changes freely on a type that was never
  // scheduled, one with only unfilled slots, and one held only in a generated
  // schedule that hasn't been saved.
  const db = mkDb();
  db.shiftTypes.push(backup());
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'backup', standby: false })).standby, false,
    'never scheduled');

  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }],
    [{ date: '2026-06-02', shiftTypeId: 'backup' }]));
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'backup', standby: true })).standby, true,
    'only unfilled slots');

  db.schedules = [];
  const unsaved = generateSchedule(db, { startDate: '2026-06-01', endDate: '2026-06-03' });
  assert.ok(unsaved.assignments.some((a) => a.shiftTypeId === 'backup'), 'the generated schedule holds a Backup shift');
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'backup', standby: false })).standby, false,
    'only in an unsaved generated schedule');
}
{
  // Every other field stays editable on a scheduled type while standby is
  // left as it is: rename, retime, staffing, runs, allowed roles.
  const db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  const st = value(editShiftType(db, as(db, 'admin'), {
    id: 'backup', name: 'On call', startTime: '20:00', endTime: '04:00', frequency: 'weekly', dayOfWeek: 2,
    staffRequired: 2, minRun: 2, maxRun: 4, allowedRoles: ['role-a'], standby: true,
  }));
  assert.deepEqual(
    { name: st.name, startTime: st.startTime, endTime: st.endTime, frequency: st.frequency, dayOfWeek: st.dayOfWeek,
      staffRequired: st.staffRequired, minRun: st.minRun, maxRun: st.maxRun, allowedRoles: st.allowedRoles, standby: st.standby },
    { name: 'On call', startTime: '20:00', endTime: '04:00', frequency: 'weekly', dayOfWeek: 2,
      staffRequired: 2, minRun: 2, maxRun: 4, allowedRoles: ['role-a'], standby: true });
  // A scheduled counting type renames fine too.
  db.schedules[0].assignments.push({ date: '2026-06-03', shiftTypeId: 'day', userId: 'emp' });
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: 'day', standby: false })).name, 'Night');
}

// ---- colour (#135) ----
{
  // No colour given: the first palette colour no other shift type uses.
  const db = mkDb(); // Day is PALETTE[0]
  db.shiftTypes.push({ ...day(), id: 'eve', color: PALETTE[2] });
  assert.equal(value(createShiftType(db, as(db, 'admin'), valid)).color, PALETTE[1]);
  assert.equal(value(createShiftType(db, as(db, 'admin'), valid)).color, PALETTE[3]);
}

{
  // Create and edit take a palette colour (any case); anything else is refused.
  const db = mkDb();
  const st = value(createShiftType(db, as(db, 'admin'), { ...valid, color: PALETTE[5].toUpperCase() }));
  assert.equal(st.color, PALETTE[5]);
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: st.id, color: PALETTE[7] })).color, PALETTE[7]);
  const offPalette = { reason: 'invalid', message: 'Pick the shift type colour from the palette.' };
  for (const color of ['#123456', 'red', 7, '']) {
    assert.deepEqual(refusal(createShiftType(db, as(db, 'admin'), { ...valid, color })), offPalette, `create refuses ${color}`);
    assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: st.id, color })), offPalette, `edit refuses ${color}`);
  }
  assert.equal(db.shiftTypes.length, 2);
  assert.equal(st.color, PALETTE[7]);
  // An edit that leaves the colour out keeps it.
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: st.id, name: 'Late' })).color, PALETTE[7]);
}
{
  // A colour another shift type already has can be chosen on purpose.
  const db = mkDb();
  assert.equal(value(createShiftType(db, as(db, 'admin'), { ...valid, color: PALETTE[0] })).color, PALETTE[0]);
  const eve = value(createShiftType(db, as(db, 'admin'), valid));
  assert.equal(value(editShiftType(db, as(db, 'admin'), { ...valid, id: eve.id, color: PALETTE[0] })).color, PALETTE[0]);
  assert.deepEqual(db.shiftTypes.map((s) => s.color), [PALETTE[0], PALETTE[0], PALETTE[0]]);
}

{
  // Loaded data (a seed, a JSON import, an e2e reset) whose shift types have
  // no colour: each gets one by the palette rule, in definition order; a
  // colour already there is kept.
  const db = mkDb();
  const { color: _, ...noColor } = day();
  db.shiftTypes = [{ ...noColor, id: 'a' }, { ...day(), id: 'b', color: PALETTE[1] }, { ...noColor, id: 'c' }] as ShiftType[];
  assert.deepEqual(normalizeDb(db).shiftTypes.map((s) => s.color), [PALETTE[0], PALETTE[1], PALETTE[2]]);
}

// ---- delete ----
{
  const db = mkDb();
  assert.deepEqual(refusal(deleteShiftType(db, as(db, 'emp'), { id: 'day' })),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.deepEqual(refusal(deleteShiftType(db, as(db, 'admin'), { id: 'nope' })),
    { reason: 'not_found', message: 'Shift type not found.' });
  assert.deepEqual(value(deleteShiftType(db, as(db, 'admin'), { id: 'day' })), { ok: true });
  assert.equal(db.shiftTypes.length, 0);
}
{
  // A scheduled shift type (ADR 0005's meaning) can't be deleted (ADR 0009):
  // refused as a conflict naming the type, and nothing changes.
  const db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  const before = structuredClone(db);
  assert.deepEqual(refusal(deleteShiftType(db, as(db, 'admin'), { id: 'backup' })),
    { reason: 'conflict', message: "Backup is already scheduled, so it can't be deleted. Retire it instead." });
  assert.deepEqual(db, before, 'a refused delete changes nothing');
}
{
  // Through the adapter: refused with 409 conflict and the type is kept.
  let db = mkDb();
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }]));
  const mutate: Mutate = async (fn) => { const draft = structuredClone(db); const r = await fn(draft); db = draft; return r; };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) => deleteShiftType(d, ctx, { id: 'day' }));
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: "Day is already scheduled, so it can't be deleted. Retire it instead.", code: 'conflict' });
  assert.deepEqual(db.shiftTypes.map((s) => s.id), ['day']);
}
{
  // Not scheduled: a type only in unfilled seats, only in contractor shifts,
  // or only in a generated schedule that hasn't been saved still deletes.
  const unfilledOnly = mkDb();
  unfilledOnly.shiftTypes.push(backup());
  unfilledOnly.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }],
    [{ date: '2026-06-02', shiftTypeId: 'backup' }]));
  assert.deepEqual(value(deleteShiftType(unfilledOnly, as(unfilledOnly, 'admin'), { id: 'backup' })), { ok: true }, 'only unfilled seats');
  assert.deepEqual(unfilledOnly.shiftTypes.map((s) => s.id), ['day']);

  const contractorOnly = mkDb();
  contractorOnly.shiftTypes.push(backup());
  contractorOnly.schedules.push({ ...savedSchedule([]), contractorShifts: [{ date: '2026-06-02', shiftTypeId: 'backup', label: 'Acme' }] });
  assert.deepEqual(value(deleteShiftType(contractorOnly, as(contractorOnly, 'admin'), { id: 'backup' })), { ok: true }, 'only contractor shifts');

  const unsavedOnly = mkDb();
  unsavedOnly.shiftTypes.push(backup());
  const unsaved = generateSchedule(unsavedOnly, { startDate: '2026-06-01', endDate: '2026-06-03' });
  assert.ok(unsaved.assignments.some((a) => a.shiftTypeId === 'backup'), 'the generated schedule holds a Backup shift');
  assert.deepEqual(value(deleteShiftType(unsavedOnly, as(unsavedOnly, 'admin'), { id: 'backup' })), { ok: true }, 'only an unsaved generated schedule');
}

// ---- retire (ADR 0009) ----
{
  // Only whoever can configure scheduling retires, and only a scheduled type:
  // a never-scheduled one is deleted instead.
  const db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  const before = structuredClone(db);
  assert.deepEqual(refusal(retireShiftType(db, as(db, 'emp'), { id: 'backup' })),
    { reason: 'forbidden', message: 'Admin access required.' });
  assert.deepEqual(refusal(retireShiftType(db, as(db, 'admin'), { id: 'nope' })),
    { reason: 'not_found', message: 'Shift type not found.' });
  assert.deepEqual(refusal(retireShiftType(db, as(db, 'admin'), { id: 'day' })),
    { reason: 'conflict', message: 'Day was never scheduled, so delete it instead.' });
  assert.deepEqual(db, before, 'a refused retire changes nothing');

  const retired = value(retireShiftType(db, as(db, 'admin'), { id: 'backup' }));
  assert.equal(retired.retired, true);
  assert.deepEqual(db.shiftTypes.map((s) => [s.id, !!s.retired]), [['day', false], ['backup', true]],
    'kept, retired, so the schedules holding it still find it');
}
{
  // A retired type is gone from the admin's reach: it can't be retired
  // again, edited or deleted, and a new type may reuse its name.
  const db = mkDb();
  db.shiftTypes.push(backup());
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'backup', userId: 'emp' }]));
  value(retireShiftType(db, as(db, 'admin'), { id: 'backup' }));
  const gone = { reason: 'not_found', message: 'Shift type not found.' };
  assert.deepEqual(refusal(retireShiftType(db, as(db, 'admin'), { id: 'backup' })), gone);
  assert.deepEqual(refusal(editShiftType(db, as(db, 'admin'), { ...valid, id: 'backup' })), gone);
  assert.deepEqual(refusal(deleteShiftType(db, as(db, 'admin'), { id: 'backup' })), gone);
  assert.equal(value(createShiftType(db, as(db, 'admin'), { ...valid, name: 'Backup' })).name, 'Backup');
}
{
  // Deleting a scheduled type is refused pointing at Retire.
  const db = mkDb();
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }]));
  assert.deepEqual(refusal(deleteShiftType(db, as(db, 'admin'), { id: 'day' })),
    { reason: 'conflict', message: "Day is already scheduled, so it can't be deleted. Retire it instead." });
}
{
  // Through the adapter: stored, version bumped.
  let db = mkDb();
  db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }]));
  const mutate: Mutate = async (fn) => { const draft = structuredClone(db); const r = await fn(draft); db = draft; return r; };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) => retireShiftType(d, ctx, { id: 'day' }));
  assert.equal(res.status, 200);
  assert.equal(db.shiftTypes[0].retired, true);
  assert.equal(db.shiftTypes[0].version, 2);
}

// ---- edit: new times never make a saved shift clash with an outside shift ----
{
  // emp holds Day (08:00–16:00) on 2026-06-02 and works an outside 14:00–22:00
  // the evening before: 10 hours of rest. Starting Day at 05:00 leaves 7.
  const mkClashDb = () => {
    const db = mkDb();
    db.schedules.push(savedSchedule([{ date: '2026-06-02', shiftTypeId: 'day', userId: 'emp' }]));
    db.outsideShiftTypes = [{ id: 'ost-late', name: 'Late 4W', startTime: '14:00', endTime: '22:00', allowedRoles: [], version: 1 }];
    db.outsideShifts = [{ id: 'os-1', userId: 'emp', date: '2026-06-01', outsideShiftTypeId: 'ost-late', version: 1 }];
    return db;
  };
  const db = mkClashDb();
  const res = refusal(editShiftType(db, as(db, 'admin'), { name: 'Day', startTime: '05:00', endTime: '13:00', id: 'day' }));
  assert.equal(res.reason, 'conflict');
  assert.match(res.message, /emp/, 'the refusal names the person');
  assert.match(res.message, /2026-06-02/, 'the refusal names the shift date');
  assert.match(res.message, /2026-06-01/, 'the refusal names the outside shift date');
  assert.equal(db.shiftTypes[0].startTime, '08:00', 'a refused edit leaves the times alone');

  // Times that still leave 8 hours of rest (9 here) go through.
  const db2 = mkClashDb();
  const st = value(editShiftType(db2, as(db2, 'admin'), { name: 'Day', startTime: '07:00', endTime: '15:00', id: 'day' }));
  assert.equal(st.startTime, '07:00');
}

// ---- through the adapter: a refused edit leaves the data unchanged ----
{
  let db = mkDb();
  const mutate: Mutate = async (fn) => { const draft = structuredClone(db); const r = await fn(draft); db = draft; return r; };
  const res = await runCommand(mutate, 'admin', TODAY, (d, ctx) =>
    editShiftType(d, ctx, { ...valid, id: 'day', expectedVersion: 9 }));
  assert.equal(res.status, 409);
  assert.equal((res.body as any).code, 'version_conflict');
  assert.equal(db.shiftTypes[0].name, 'Day');
}

console.log('shiftTypes tests passed');
