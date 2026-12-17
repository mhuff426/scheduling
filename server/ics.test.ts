// Smoke test: tsx server/ics.test.ts
// What a person's calendar export of a schedule contains (#151).
import assert from 'assert';
import { scheduleIcs } from './ics.js';
import type { Db, Schedule } from '../shared/types.js';

function fixture(): Db {
  return {
    users: [
      { id: 'u-bea', name: 'Bea', email: 'bea@x.test', roles: ['role-employee'], vacationDays: 10, color: '#222222', requiredShifts: null },
      { id: 'u-cy', name: 'Cy', email: 'cy@x.test', roles: ['role-employee'], vacationDays: 10, color: '#333333', requiredShifts: null },
    ],
    roles: [{ id: 'role-employee', name: 'Employee', system: true }],
    shiftTypes: [{ id: 's-day', name: 'Day', startTime: '08:00', endTime: '16:00' } as any],
    settings: { maxVacationPerDay: 2, cadence: null, holidaysRequiredPerYear: 0 },
    timeOff: [],
    schedules: [{
      id: 'sch1', createdAt: '2050-01-01', version: 1, startDate: '2050-01-01', endDate: '2050-01-14',
      userIds: ['u-bea', 'u-cy'], assignments: [
        { date: '2050-01-03', shiftTypeId: 's-day', userId: 'u-bea' },
        { date: '2050-01-03', shiftTypeId: 's-day', userId: 'u-cy' },
      ], unfilled: [],
    } as unknown as Schedule],
    trades: [],
    notifications: [],
    awayTime: [],
    holidays: [],
    meta: { rotationCursor: 0 },
    outsideShiftTypes: [
      { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [], version: 1 },
      { id: 'ost-float', name: 'Float, 4W', startTime: '09:00', endTime: '17:00', allowedRoles: [], version: 1 },
    ],
    outsideShifts: [
      { id: 'os-bea-er', userId: 'u-bea', date: '2050-01-06', outsideShiftTypeId: 'ost-er', version: 1 },
      { id: 'os-bea-float', userId: 'u-bea', date: '2050-01-10', outsideShiftTypeId: 'ost-float', version: 1 },
      { id: 'os-bea-later', userId: 'u-bea', date: '2050-01-20', outsideShiftTypeId: 'ost-er', version: 1 },
      { id: 'os-cy', userId: 'u-cy', date: '2050-01-08', outsideShiftTypeId: 'ost-float', version: 1 },
    ],
  } as Db;
}

// Each VEVENT as its fields, DTSTAMP (the export time) left out.
function events(ics: string): Record<string, string>[] {
  return ics.split('BEGIN:VEVENT\r\n').slice(1).map((block) => {
    const ev: Record<string, string> = {};
    for (const line of block.split('\r\n')) {
      const i = line.indexOf(':');
      if (i > 0 && !['END', 'DTSTAMP'].includes(line.slice(0, i))) ev[line.slice(0, i)] = line.slice(i + 1);
    }
    return ev;
  });
}

const person = (db: Db, id: string) => db.users.find((u) => u.id === id)!;

// ---- a person's export holds their shifts and their outside shifts in the
// schedule's dates, each outside shift labelled with its type's name and
// times (an overnight one ends the next morning) ----
{
  const db = fixture();
  const evs = events(scheduleIcs(db, db.schedules[0], person(db, 'u-bea')));
  assert.deepStrictEqual(evs.map((e) => [e.SUMMARY, e.DTSTART, e.DTEND]), [
    ['Day', '20500103T080000', '20500103T160000'],
    ['ER night', '20500106T190000', '20500107T070000'],
    ['Float\\, 4W', '20500110T090000', '20500110T170000'],
  ]);
  assert.strictEqual(new Set(evs.map((e) => e.UID)).size, evs.length, 'every event has its own UID');
}

// ---- nobody's export includes anyone else's outside shifts ----
{
  const db = fixture();
  const cy = scheduleIcs(db, db.schedules[0], person(db, 'u-cy'));
  assert.deepStrictEqual(events(cy).map((e) => [e.SUMMARY, e.DTSTART]), [
    ['Day', '20500103T080000'],
    ['Float\\, 4W', '20500108T090000'],
  ]);
  assert.ok(!cy.includes('ER night'), "never Bea's outside shifts");
}

// ---- an outside shift whose type is gone is left out; data without outside
// shifts exports the shifts alone ----
{
  const db = fixture();
  db.outsideShiftTypes = db.outsideShiftTypes!.filter((t) => t.id !== 'ost-er');
  assert.deepStrictEqual(events(scheduleIcs(db, db.schedules[0], person(db, 'u-bea'))).map((e) => e.SUMMARY), ['Day', 'Float\\, 4W']);
  delete db.outsideShifts;
  delete db.outsideShiftTypes;
  assert.deepStrictEqual(events(scheduleIcs(db, db.schedules[0], person(db, 'u-bea'))).map((e) => e.SUMMARY), ['Day']);
}

console.log('ics tests passed');
