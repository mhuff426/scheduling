// Smoke test: tsx server/outsideShifts.test.ts
// Recording and removing outside shifts (ADR 0003, GLOSSARY.md "Outside
// shift"), against an in-memory Db.
import assert from 'assert';
import { recordOutsideShift, removeOutsideShift } from './outsideShifts.js';
import { normalizeDb } from './db.js';
import { removePerson } from './people.js';
import type { CommandContext, Outcome } from './outcome.js';
import type { Db, OutsideShift, OutsideShiftType, User } from '../shared/types.js';

const TODAY = '2050-01-01';
const mkUser = (id: string, roles: string[]): User => ({ id, name: id, roles, vacationDays: 10, color: '#888' });
const erNight: OutsideShiftType = { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'], version: 1 };
const float: OutsideShiftType = { id: 'ost-float', name: 'Float 4W', startTime: '07:00', endTime: '15:00', allowedRoles: [], version: 1 };
function mkDb(): Db {
  return {
    users: [
      mkUser('admin', ['role-employee', 'role-admin']),
      mkUser('ann', ['role-employee', 'role-er']),
      mkUser('bob', ['role-employee']),
    ],
    roles: [], shiftTypes: [], settings: { maxVacationPerDay: 2 }, timeOff: [], schedules: [],
    trades: [], notifications: [], awayTime: [], holidays: [], meta: { rotationCursor: 0 },
    outsideShiftTypes: [erNight, float], outsideShifts: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusal = (o: Outcome<unknown>) => (o.ok ? { reason: 'ok', message: '' } : { reason: o.refusal.reason, message: o.refusal.message });
const shapeOf = (o: OutsideShift) => ({ userId: o.userId, date: o.date, outsideShiftTypeId: o.outsideShiftTypeId });

// ---- an employee records their own outside shift ----
{
  const db = mkDb();
  const o = value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
  assert.deepEqual(shapeOf(o), { userId: 'ann', date: '2050-01-05', outsideShiftTypeId: 'ost-er' });
  assert.equal(o.version, 1);
  assert.deepEqual(db.outsideShifts, [o]);
}

// ---- an admin records for anyone; an employee only for themselves ----
{
  const db = mkDb();
  const o = value(recordOutsideShift(db, as(db, 'admin'), { userId: 'bob', date: '2050-01-05', outsideShiftTypeId: 'ost-float' }));
  assert.deepEqual(shapeOf(o), { userId: 'bob', date: '2050-01-05', outsideShiftTypeId: 'ost-float' });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'bob'), { userId: 'ann', date: '2050-01-06', outsideShiftTypeId: 'ost-float' })),
    { reason: 'forbidden', message: 'You can only record your own outside shifts.' });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'admin'), { userId: 'ghost', date: '2050-01-06', outsideShiftTypeId: 'ost-float' })),
    { reason: 'not_found', message: 'User not found.' });
  assert.equal(db.outsideShifts!.length, 1);
}

// ---- valid future dates only; today counts as not past ----
{
  const db = mkDb();
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'ann'), { date: 'Jan 5', outsideShiftTypeId: 'ost-er' })),
    { reason: 'invalid', message: 'Invalid date.' });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'ann'), { date: '2049-12-31', outsideShiftTypeId: 'ost-er' })),
    { reason: 'invalid', message: "Outside shifts can't be recorded on past dates." });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'admin'), { userId: 'ann', date: '2049-12-31', outsideShiftTypeId: 'ost-er' })),
    { reason: 'invalid', message: "Outside shifts can't be recorded on past dates." }, 'admins too');
  value(recordOutsideShift(db, as(db, 'ann'), { date: TODAY, outsideShiftTypeId: 'ost-er' }));
}

// ---- the type must exist and the person's roles must allow it ----
{
  const db = mkDb();
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-gone' })),
    { reason: 'not_found', message: 'Outside shift type not found.' });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'bob'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' })),
    { reason: 'invalid', message: "bob's roles don't allow ER night." });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'admin'), { userId: 'bob', date: '2050-01-05', outsideShiftTypeId: 'ost-er' })),
    { reason: 'invalid', message: "bob's roles don't allow ER night." }, 'admins too');
  value(recordOutsideShift(db, as(db, 'bob'), { date: '2050-01-05', outsideShiftTypeId: 'ost-float' }));
  assert.equal(db.outsideShifts!.length, 1);
}

// ---- at most one outside shift per person per date ----
{
  const db = mkDb();
  value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-float' })),
    { reason: 'conflict', message: 'There is already an outside shift on that day. Remove it first.' });
  value(recordOutsideShift(db, as(db, 'bob'), { date: '2050-01-05', outsideShiftTypeId: 'ost-float' }), );
  assert.equal(db.outsideShifts!.length, 2, 'another person may have one the same day');
}

// ---- a must-off or preferred-off request on the date: remove the request first ----
for (const type of ['vacation', 'preferred'] as const) {
  const db = mkDb();
  db.timeOff.push({ id: 't1', userId: 'ann', date: '2050-01-05', type });
  assert.deepEqual(refusal(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' })),
    { reason: 'conflict', message: 'There is a must-off or preferred-off request on that day. Remove the request first.' });
  value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-06', outsideShiftTypeId: 'ost-er' }));
}

// ---- away time may overlap ----
{
  const db = mkDb();
  db.awayTime.push({ id: 'aw1', userId: 'ann', start: '2050-01-04', end: '2050-01-08', version: 1 });
  value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
}

// ---- a clash with a shift the person holds in a saved schedule is refused, naming it ----
// Day 08:00-16:00, Night 20:00-08:00. A schedule holds ann's shifts; any
// saved schedule counts, including one whose last day is right before.
{
  const mkScheduled = () => {
    const db = mkDb();
    db.shiftTypes = [
      { id: 's-day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', staffRequired: 1 } as Db['shiftTypes'][number],
      { id: 's-night', name: 'Night', startTime: '20:00', endTime: '08:00', frequency: 'daily', staffRequired: 1 } as Db['shiftTypes'][number],
    ];
    const sched = (id: string, assignments: { date: string; shiftTypeId: string; userId: string }[]) =>
      ({ id, startDate: '2050-01-01', endDate: '2050-01-14', assignments, unfilled: [], createdAt: '', version: 1 }) as unknown as Db['schedules'][number];
    db.schedules = [
      sched('sc1', [{ date: '2050-01-10', shiftTypeId: 's-day', userId: 'ann' }, { date: '2050-01-12', shiftTypeId: 's-night', userId: 'bob' }]),
      sched('sc2', [{ date: '2050-01-20', shiftTypeId: 's-night', userId: 'ann' }]),
    ];
    return db;
  };
  const tryRecord = (db: Db, date: string, outsideShiftTypeId: string, actor = 'ann') =>
    refusal(recordOutsideShift(db, as(db, actor), { userId: 'ann', date, outsideShiftTypeId }));
  const clash = (who: string, shift: string) => ({
    reason: 'conflict',
    message: `That clashes with ${who} ${shift}: an outside shift needs the day to itself and 8 hours of rest either side.`,
  });

  // Same day, even with plenty of rest (Float 07:00-15:00 vs Day 08:00-16:00 overlap anyway; ER night 19:00 starts 3h after Day ends).
  assert.deepEqual(tryRecord(mkScheduled(), '2050-01-10', 'ost-float'), clash('your', 'Day shift on 2050-01-10'));
  assert.deepEqual(tryRecord(mkScheduled(), '2050-01-10', 'ost-er'), clash('your', 'Day shift on 2050-01-10'));
  // The admin's refusal names whose shift it is.
  assert.deepEqual(tryRecord(mkScheduled(), '2050-01-10', 'ost-float', 'admin'), clash("ann's", 'Day shift on 2050-01-10'));
  // ER night on the 9th ends 07:00 on the 10th, an hour before Day: under 8 hours of rest.
  assert.deepEqual(tryRecord(mkScheduled(), '2050-01-09', 'ost-er'), clash('your', 'Day shift on 2050-01-10'));
  // Night on the 20th (in another schedule) ends 08:00 on the 21st; Float starts 07:00 that day.
  assert.deepEqual(tryRecord(mkScheduled(), '2050-01-21', 'ost-float'), clash('your', 'Night shift on 2050-01-20'));

  // Enough rest either side is fine: Float on the 11th starts 07:00, 15 hours after Day ends on the 10th;
  // ER night on the 19th ends 07:00 on the 20th, 13 hours before Night.
  for (const [date, type] of [['2050-01-11', 'ost-float'], ['2050-01-11', 'ost-er'], ['2050-01-19', 'ost-er'], ['2050-01-22', 'ost-float']] as const) {
    const db = mkScheduled();
    value(recordOutsideShift(db, as(db, 'ann'), { date, outsideShiftTypeId: type }));
  }
  // Someone else's shift never clashes with ann's outside shift.
  const db = mkScheduled();
  value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-12', outsideShiftTypeId: 'ost-float' }));
}

// ---- remove: the person's own, or anyone's for an admin; never a past one ----
{
  const db = mkDb();
  db.outsideShifts = [
    { id: 'os1', userId: 'ann', date: '2050-01-05', outsideShiftTypeId: 'ost-er', version: 1 },
    { id: 'os2', userId: 'ann', date: '2050-01-06', outsideShiftTypeId: 'ost-er', version: 1 },
    { id: 'os3', userId: 'ann', date: '2049-12-31', outsideShiftTypeId: 'ost-er', version: 1 },
  ];
  assert.deepEqual(refusal(removeOutsideShift(db, as(db, 'bob'), { id: 'os1' })),
    { reason: 'forbidden', message: 'You can only remove your own outside shifts.' });
  assert.deepEqual(refusal(removeOutsideShift(db, as(db, 'ann'), { id: 'os-gone' })),
    { reason: 'not_found', message: 'Outside shift not found.' });
  assert.deepEqual(refusal(removeOutsideShift(db, as(db, 'ann'), { id: 'os3' })),
    { reason: 'invalid', message: "Past outside shifts can't be removed." });
  value(removeOutsideShift(db, as(db, 'ann'), { id: 'os1' }));
  value(removeOutsideShift(db, as(db, 'admin'), { id: 'os2' }));
  assert.deepEqual(db.outsideShifts.map((o) => o.id), ['os3']);
}

// ---- a person who loses the role keeps what's recorded, and can still remove it ----
{
  const db = mkDb();
  const o = value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
  db.users.find((u) => u.id === 'ann')!.roles = ['role-employee'];
  assert.deepEqual(db.outsideShifts, [o]);
  value(removeOutsideShift(db, as(db, 'ann'), { id: o.id }));
  assert.deepEqual(db.outsideShifts, []);
}

// ---- no notification is sent either way ----
{
  const db = mkDb();
  const o = value(recordOutsideShift(db, as(db, 'admin'), { userId: 'ann', date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
  value(removeOutsideShift(db, as(db, 'admin'), { id: o.id }));
  assert.deepEqual(db.notifications, []);
}

// ---- older data loads with no outside shifts; a record missing its version gets the first ----
{
  const old = mkDb();
  delete old.outsideShifts;
  assert.deepEqual(normalizeDb(old).outsideShifts, []);
  const partial = mkDb();
  partial.outsideShifts = [{ id: 'os1', userId: 'ann', date: '2050-01-05', outsideShiftTypeId: 'ost-er' }];
  assert.deepEqual(normalizeDb(partial).outsideShifts, [{ id: 'os1', userId: 'ann', date: '2050-01-05', outsideShiftTypeId: 'ost-er', version: 1 }]);
  assert.deepEqual(normalizeDb(structuredClone(partial)), partial, 'idempotent');
}

// ---- removing a person removes their outside shifts ----
{
  const db = mkDb();
  value(recordOutsideShift(db, as(db, 'ann'), { date: '2050-01-05', outsideShiftTypeId: 'ost-er' }));
  const bobs = value(recordOutsideShift(db, as(db, 'bob'), { date: '2050-01-05', outsideShiftTypeId: 'ost-float' }));
  value(removePerson(db, as(db, 'admin'), { id: 'ann' }));
  assert.deepEqual(db.outsideShifts, [bobs]);
}

console.log('outsideShifts tests passed');
