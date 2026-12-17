// Moves on an unsaved draft (#122): tsx server/draftMoves.test.ts
import assert from 'assert';
import { applyDraftMove, type DraftMove, type DraftVersion, type MoveResult } from './draftMoves.js';
import type { Assignment, Db, ShiftType, User } from '../shared/types.js';

const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const night: ShiftType = { id: 'night', name: 'Night', startTime: '20:00', endTime: '06:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };

const mkUser = (id: string, name: string, extra: Partial<User> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', ...extra,
});

function mkDb(extra: Partial<Db> = {}): Db {
  return {
    users: [mkUser('a', 'Ann'), mkUser('b', 'Ben'), mkUser('c', 'Cal')],
    roles: [],
    shiftTypes: [day, night],
    settings: { maxVacationPerDay: 2 },
    timeOff: [],
    schedules: [],
    trades: [],
    notifications: [],
    awayTime: [],
    holidays: [],
    meta: { rotationCursor: 0 },
    ...extra,
  };
}

const D1 = '2050-01-01', D2 = '2050-01-02', D3 = '2050-01-03', D4 = '2050-01-04';
const at = (date: string, shiftTypeId: string, userId: string): Assignment => ({ date, shiftTypeId, userId });

// A generator draft over four days for Ann, Ben and Cal, each owing every
// day (so no move is held back by required shifts) unless `extra` says
// otherwise.
function mkDraft(assignments: Assignment[], extra: Partial<DraftVersion> = {}): DraftVersion {
  return {
    startDate: D1, endDate: D4, userIds: ['a', 'b', 'c'], shiftTypeIds: ['day', 'night'],
    personValues: {
      a: { requiredShifts: 4, shiftMaximum: null },
      b: { requiredShifts: 4, shiftMaximum: null },
      c: { requiredShifts: 4, shiftMaximum: null },
    },
    assignments, unfilled: [], contractorShifts: [], vacationCharges: [], extraElections: {},
    ...extra,
  };
}

// Reasons worded with opaque ids, as the agent sees people.
const byId = (u: Pick<User, 'id'>) => `person ${u.id}`;

function moved(r: MoveResult): DraftVersion {
  if (!r.ok) assert.fail(`unexpected block: ${r.reason}`);
  return r.version;
}
const reasonOf = (r: MoveResult) => (r.ok ? 'ok' : r.reason);

// ---- reassign: a seat moves from one person to another ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'day', 'a'), at(D2, 'day', 'b')]);
  const move: DraftMove = { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'person', userId: 'a' }, to: { kind: 'person', userId: 'c' } };
  const after = moved(applyDraftMove({ db, generatorDraft: draft }, draft, move));
  assert.deepStrictEqual(after.assignments, [at(D1, 'day', 'c'), at(D2, 'day', 'b')]);
  assert.deepStrictEqual(draft.assignments, [at(D1, 'day', 'a'), at(D2, 'day', 'b')], 'the draft passed in is untouched');
}

// ---- reassign: an open shift goes to a person ----
{
  const db = mkDb();
  const draft = mkDraft([at(D2, 'day', 'b')], { unfilled: [{ date: D1, shiftTypeId: 'day' }] });
  const move: DraftMove = { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'open' }, to: { kind: 'person', userId: 'c' } };
  const after = moved(applyDraftMove({ db, generatorDraft: draft }, draft, move));
  assert.deepStrictEqual(after.unfilled, []);
  assert.deepStrictEqual(after.assignments, [at(D2, 'day', 'b'), at(D1, 'day', 'c')]);
}

// ---- swap: two people trade assignments ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'day', 'a'), at(D2, 'day', 'b')]);
  const move: DraftMove = { kind: 'swap', first: at(D1, 'day', 'a'), second: at(D2, 'day', 'b') };
  const after = moved(applyDraftMove({ db, generatorDraft: draft }, draft, move));
  assert.deepStrictEqual(after.assignments, [at(D1, 'day', 'b'), at(D2, 'day', 'a')]);
  assert.deepStrictEqual(draft.assignments, [at(D1, 'day', 'a'), at(D2, 'day', 'b')], 'the draft passed in is untouched');
}

// Records ER nights (19:00 to 07:00) for Cal on `dates`.
const erNights = (db: Db, dates: string[]) => {
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }];
  db.outsideShifts = dates.map((date, i) => ({ id: `os-${i}`, userId: 'c', date, outsideShiftTypeId: 'ost-er' }));
};

// ---- each hard rule and each blocking limit, for both kinds of move ----
// Cal (c) takes a seat Ann holds on D2: by reassign, or by swapping his
// standby shift on D4 for it. Each case sets up the one rule that stops him;
// reasons name people by id.
{
  const standby: ShiftType = { ...day, id: 'sb', name: 'Standby', standby: true };
  type Case = { rule: string; seat?: string; db?: (db: Db) => void; cal?: Assignment[]; required?: number; reason: string };
  const cases: Case[] = [
    { rule: 'role', db: (db) => { db.shiftTypes[0].allowedRoles = ['role-nurse']; db.users[0].roles.push('role-nurse'); },
      reason: "person c doesn't have a role allowed for that shift." },
    { rule: 'not started', db: (db) => { db.users[2].startDate = D3; }, reason: `person c hasn't started yet (starts ${D3}).` },
    { rule: 'away', db: (db) => { db.awayTime.push({ id: 'aw', userId: 'c', start: D2, end: D2 } as Db['awayTime'][number]); },
      reason: 'person c is on away time that day.' },
    { rule: 'one shift a day', cal: [at(D2, 'night', 'c')], reason: 'person c already works a shift that day.' },
    { rule: '8 hours rest', cal: [at(D1, 'night', 'c')], reason: 'person c would have less than 8 hours of rest around that shift.' },
    { rule: 'affordable must-off day', db: (db) => { db.timeOff.push({ id: 't', userId: 'c', date: D2, type: 'vacation' }); },
      reason: `${D2} is one of person c's must-off days.` },
    { rule: 'unaffordable must-off day, newly', db: (db) => { db.users[2].vacationDays = 0; db.timeOff.push({ id: 't', userId: 'c', date: D2, type: 'vacation' }); },
      reason: `${D2} is one of person c's must-off days.` },
    { rule: 'consecutive-night limit', seat: 'night', cal: [at(D1, 'night', 'c')],
      db: (db) => { db.users[2].maxConsecutiveNights = 1; },
      reason: 'person c would exceed their 1-night limit on consecutive overnight shifts.' },
    // Outside shifts (Cal's ER nights, 19:00-07:00) are hard rules, worded
    // like our own shifts and never naming the outside shift type.
    { rule: 'outside shift that day', db: (db) => erNights(db, [D2]), reason: 'person c already works a shift that day.' },
    { rule: 'rest after an outside shift', db: (db) => erNights(db, [D1]), reason: 'person c would have less than 8 hours of rest around that shift.' },
    { rule: 'consecutive nights with an outside night', seat: 'night', db: (db) => { erNights(db, [D1]); db.users[2].maxConsecutiveNights = 1; },
      reason: 'person c would exceed their 1-night limit on consecutive overnight shifts.' },
    // No one goes past their required shifts (ADR 0012); Cal's standby
    // shift doesn't count toward them.
    { rule: 'required shifts', cal: [at(D3, 'day', 'c')], required: 1,
      reason: 'person c already has their 1 required shift for this schedule.' },
  ];
  for (const { rule, seat = 'day', db: tweak, cal = [], required = 4, reason } of cases) {
    const db = mkDb({ shiftTypes: [{ ...day }, { ...night }, standby] }); // copies: cases change them
    tweak?.(db);
    const draft = mkDraft([at(D2, seat, 'a'), at(D4, 'sb', 'c'), ...cal], {
      shiftTypeIds: ['day', 'night', 'sb'],
      personValues: { a: { requiredShifts: 4, shiftMaximum: null }, b: { requiredShifts: 4, shiftMaximum: null }, c: { requiredShifts: required, shiftMaximum: null } },
    });
    const ctx = { db, generatorDraft: draft, name: byId };
    const moves: DraftMove[] = [
      { kind: 'reassign', date: D2, shiftTypeId: seat, from: { kind: 'person', userId: 'a' }, to: { kind: 'person', userId: 'c' } },
      { kind: 'swap', first: at(D2, seat, 'a'), second: at(D4, 'sb', 'c') },
    ];
    for (const move of moves) {
      const before = JSON.stringify(draft);
      assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, move)), reason, `${move.kind}: ${rule}`);
      assert.strictEqual(JSON.stringify(draft), before, `${move.kind}: ${rule} changes nothing`);
    }
  }
}

// ---- blocking reasons use names unless told otherwise ----
{
  const db = mkDb({ awayTime: [{ id: 'aw', userId: 'c', start: D1, end: D1 } as Db['awayTime'][number]] });
  const draft = mkDraft([at(D1, 'day', 'a')]);
  const move: DraftMove = { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'person', userId: 'a' }, to: { kind: 'person', userId: 'c' } };
  assert.strictEqual(reasonOf(applyDraftMove({ db, generatorDraft: draft }, draft, move)), 'Cal is on away time that day.');
}

// ---- an unaffordable must-off day: kept where the generator draft had them ----
{
  const db = mkDb({ timeOff: [{ id: 't', userId: 'c', date: D2, type: 'vacation' }] });
  db.users[2].vacationDays = 0; // one must-off day, no balance: unaffordable
  const draft = mkDraft([at(D2, 'day', 'c'), at(D2, 'night', 'a')]);
  const ctx = { db, generatorDraft: draft, name: byId };
  // Cal moves to the overnight shift the same day: still on the day the draft had him.
  const swapped = moved(applyDraftMove(ctx, draft, { kind: 'swap', first: at(D2, 'day', 'c'), second: at(D2, 'night', 'a') }));
  assert.deepStrictEqual(swapped.assignments, [at(D2, 'day', 'a'), at(D2, 'night', 'c')]);
  // Moved off it, then given it back.
  const off = moved(applyDraftMove(ctx, draft, { kind: 'reassign', date: D2, shiftTypeId: 'day', from: { kind: 'person', userId: 'c' }, to: { kind: 'person', userId: 'b' } }));
  const back = moved(applyDraftMove(ctx, off, { kind: 'reassign', date: D2, shiftTypeId: 'day', from: { kind: 'person', userId: 'b' }, to: { kind: 'person', userId: 'c' } }));
  assert.deepStrictEqual(back.assignments, draft.assignments);
}

// ---- contractor shifts can't be moved ----
{
  const db = mkDb();
  const draft = mkDraft([at(D2, 'day', 'a')], { contractorShifts: [{ date: D1, shiftTypeId: 'day', label: 'Acme' }] });
  const ctx = { db, generatorDraft: draft };
  const no = "Contractor shifts can't be moved.";
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'contractor' }, to: { kind: 'person', userId: 'c' } })), no);
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D2, shiftTypeId: 'day', from: { kind: 'person', userId: 'a' }, to: { kind: 'contractor', label: 'Acme' } })), no);
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'swap', first: at(D2, 'day', 'a'), second: at(D1, 'day', 'b') })), no);
  assert.deepStrictEqual(draft.contractorShifts, [{ date: D1, shiftTypeId: 'day', label: 'Acme' }]);
}

// ---- moves that name nothing real, or go nowhere ----
{
  const db = mkDb();
  const draft = mkDraft([at(D1, 'day', 'a'), at(D2, 'day', 'b')], { userIds: ['a', 'b'] });
  const ctx = { db, generatorDraft: draft, name: byId };
  const to = (userId: string) => ({ kind: 'person' as const, userId });
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'person', userId: 'a' }, to: { kind: 'open' } })),
    'A seat can only be reassigned to a person.');
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D1, shiftTypeId: 'day', from: { kind: 'open' }, to: to('b') })),
    `There's no open Day shift on ${D1}.`);
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D1, shiftTypeId: 'day', from: to('b'), to: to('a') })),
    `person b doesn't hold the Day shift on ${D1}.`);
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'reassign', date: D1, shiftTypeId: 'day', from: to('a'), to: to('c') })),
    "person c isn't included in this schedule.");
  assert.strictEqual(reasonOf(applyDraftMove(ctx, draft, { kind: 'swap', first: at(D1, 'day', 'a'), second: at(D1, 'day', 'a') })),
    'A swap needs two different people.');
}

console.log('draftMoves tests passed');
