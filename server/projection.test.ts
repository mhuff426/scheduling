// Smoke test: tsx server/projection.test.ts
// What a viewer receives for each read (ADR 0002), against an in-memory Db.
import assert from 'assert';
import { project, tradeSeenBy } from './projection.js';
import type { Db, Trade } from '../shared/types.js';
import { extraDays, vacationCharged, yearBalance } from '../shared/settlement.js';

function fixture(): Db {
  return {
    users: [
      { id: 'u-admin', name: 'Ada Admin', firstName: 'Ada', lastName: 'Admin', email: 'ada@x.test', roles: ['role-admin', 'role-employee'], vacationDays: 15, color: '#111111', requiredShifts: null },
      { id: 'u-emp', name: 'Eve Employee', firstName: 'Eve', lastName: 'Employee', email: 'eve@x.test', roles: ['role-employee'], vacationDays: 10, color: '#222222', requiredShifts: null },
    ],
    roles: [
      { id: 'role-admin', name: 'Admin', system: true },
      { id: 'role-employee', name: 'Employee', system: true },
    ],
    shiftTypes: [],
    settings: { maxVacationPerDay: 2, cadence: null, holidaysRequiredPerYear: 0 },
    timeOff: [{ id: 't1', userId: 'u-emp', date: '2026-12-01', type: 'vacation' } as any],
    schedules: [],
    trades: [],
    notifications: [],
    awayTime: [{ id: 'a1', userId: 'u-emp', start: '2026-12-10', end: '2026-12-12', label: 'Away', memo: 'admin note' } as any],
    holidays: [],
    meta: { rotationCursor: 0 },
  };
}

// ---- an anonymous viewer is refused the full dump ----
{
  const r = project(fixture(), null, { kind: 'state' });
  assert.deepStrictEqual(r, { refused: 'unauthenticated' });
}

// ---- an anonymous viewer is refused every named tab and the user list ----
{
  for (const tab of ['schedule', 'preferences', 'trades', 'admin']) {
    assert.deepStrictEqual(project(fixture(), null, { kind: 'tab', tab }), { refused: 'unauthenticated' }, tab);
  }
  assert.deepStrictEqual(project(fixture(), null, { kind: 'users', registered: {} }), { refused: 'unauthenticated' });
}

// ---- a session for a user who no longer exists counts as nobody signed in ----
{
  assert.deepStrictEqual(project(fixture(), 'u-deleted', { kind: 'tab', tab: 'schedule' }), { refused: 'unauthenticated' });
}

// ---- an employee is refused the admin tab and the full dump ----
{
  assert.deepStrictEqual(project(fixture(), 'u-emp', { kind: 'state' }), { refused: 'forbidden' });
  assert.deepStrictEqual(project(fixture(), 'u-emp', { kind: 'tab', tab: 'admin' }), { refused: 'forbidden' });
}

// ---- an unknown tab is not found ----
{
  assert.deepStrictEqual(project(fixture(), 'u-admin', { kind: 'tab', tab: 'nope' }), { refused: 'not_found' });
}

// ---- an admin gets the full dump, away memos and preference standings included ----
{
  const r = project(fixture(), 'u-admin', { kind: 'state' });
  assert.ok('state' in r);
  assert.strictEqual(r.state.users.length, 2);
  assert.strictEqual((r.state.awayTime[0] as any).memo, 'admin note');
  assert.strictEqual(r.state.timeOff.length, 1);
  assert.ok(r.state.preferenceStandings, 'standings present');
}

// ---- an admin gets the admin tab with standings ----
{
  const r = project(fixture(), 'u-admin', { kind: 'tab', tab: 'admin' });
  assert.ok('state' in r);
  assert.strictEqual(r.state.roles.length, 2);
  assert.strictEqual((r.state.awayTime[0] as any).memo, 'admin note');
  assert.ok(r.state.preferenceStandings, 'standings present');
}

// ---- an employee's other tab reads carry only that tab's collections ----
{
  const r = project(fixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.strictEqual(r.state.timeOff.length, 1, 'own must-off day');
  assert.strictEqual(r.state.awayTime.length, 1, 'own away time');
  assert.deepStrictEqual(r.state.users, [], 'users come from the user list, not the tab');
  assert.deepStrictEqual(r.state.roles, [], 'roles are not on this tab');
  assert.strictEqual(r.state.preferenceStandings, undefined, 'no standings');

  const t = project(fixture(), 'u-emp', { kind: 'tab', tab: 'trades' });
  assert.ok('state' in t);
  assert.deepStrictEqual(t.state.timeOff, [], 'must-off days are not on the trades tab');
  assert.strictEqual(t.state.settings.maxVacationPerDay, 2, 'unrequested settings are the defaults');
}

// ---- away time (#56): an employee sees only their own, with its label and without any away memo ----
function awayFixture(): Db {
  const db = fixture();
  db.awayTime = [
    { id: 'a-own', userId: 'u-emp', start: '2026-12-10', end: '2026-12-12', label: 'Training', memo: 'own memo' },
    { id: 'a-own-bare', userId: 'u-emp', start: '2027-01-05', end: '2027-01-05' },
    { id: 'a-other', userId: 'u-admin', start: '2026-12-20', end: '2026-12-24', label: 'Conference', memo: 'other memo' },
  ];
  return db;
}
{
  for (const tab of ['preferences', 'schedule', 'trades']) {
    const r = project(awayFixture(), 'u-emp', { kind: 'tab', tab });
    assert.ok('state' in r, tab);
    assert.ok(r.state.awayTime.every((a) => a.userId === 'u-emp'), `${tab}: only own away time`);
    assert.ok(!JSON.stringify(r).includes('memo'), `${tab}: no away memo anywhere in the response`);
  }
  const r = project(awayFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.awayTime, [
    { id: 'a-own', userId: 'u-emp', start: '2026-12-10', end: '2026-12-12', label: 'Training' },
    { id: 'a-own-bare', userId: 'u-emp', start: '2027-01-05', end: '2027-01-05' },
  ], 'own away time keeps its label, loses its memo');
}

// ---- away time (#56): an admin sees every person's away time with its memo ----
{
  for (const request of [{ kind: 'state' } as const, { kind: 'tab', tab: 'admin' } as const, { kind: 'tab', tab: 'preferences' } as const]) {
    const r = project(awayFixture(), 'u-admin', request);
    assert.ok('state' in r);
    assert.deepStrictEqual(r.state.awayTime, awayFixture().awayTime, JSON.stringify(request));
  }
}

// ---- outside shifts (ADR 0002): an employee sees only their own; an admin sees everyone's ----
function outsideShiftsFixture(): Db {
  const db = fixture();
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [], version: 1 }];
  db.outsideShifts = [
    { id: 'os-own', userId: 'u-emp', date: '2026-12-02', outsideShiftTypeId: 'ost-er', version: 1 },
    { id: 'os-other', userId: 'u-admin', date: '2026-12-03', outsideShiftTypeId: 'ost-er', version: 1 },
  ];
  return db;
}
{
  const r = project(outsideShiftsFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.outsideShifts, [outsideShiftsFixture().outsideShifts![0]], 'own outside shifts on the preferences tab');
  for (const tab of ['preferences', 'schedule', 'trades']) {
    const t = project(outsideShiftsFixture(), 'u-emp', { kind: 'tab', tab });
    assert.ok('state' in t, tab);
    assert.ok(!JSON.stringify(t).includes('os-other'), `${tab}: never a coworker's outside shift`);
  }
  for (const request of [{ kind: 'state' } as const, { kind: 'tab', tab: 'admin' } as const, { kind: 'tab', tab: 'preferences' } as const]) {
    const a = project(outsideShiftsFixture(), 'u-admin', request);
    assert.ok('state' in a);
    assert.deepStrictEqual(a.state.outsideShifts, outsideShiftsFixture().outsideShifts, JSON.stringify(request));
  }
}

// ---- the schedule tab (#151): admins get everyone's outside shifts and their
// types, to draw them on the schedule view; an employee gets none there, not
// even their own (they see those on their preferences calendar) ----
{
  const a = project(outsideShiftsFixture(), 'u-admin', { kind: 'tab', tab: 'schedule' });
  assert.ok('state' in a);
  assert.deepStrictEqual(a.state.outsideShifts, outsideShiftsFixture().outsideShifts);
  assert.deepStrictEqual(a.state.outsideShiftTypes, outsideShiftsFixture().outsideShiftTypes);
  const e = project(outsideShiftsFixture(), 'u-emp', { kind: 'tab', tab: 'schedule' });
  assert.ok('state' in e);
  assert.deepStrictEqual(e.state.outsideShifts, []);
  assert.deepStrictEqual(e.state.outsideShiftTypes, []);
}

// ---- the user list carries each user's registration ----
{
  const r = project(fixture(), 'u-admin', { kind: 'users', registered: { 'u-admin': true } });
  assert.ok('users' in r);
  assert.deepStrictEqual(r.users.map((u) => [u.id, u.registered]), [['u-admin', true], ['u-emp', false]]);
}

// ---- preference notes (#118, ADR 0002): only the writer and admins ever receive a note ----
{
  const db = fixture();
  db.users.push({ id: 'u-co', name: 'Cal Coworker', roles: ['role-employee'], vacationDays: 0, color: '#333333',
    preferenceNote: { text: 'COWORKER-SECRET-NOTE', status: 'unscreened' } });
  db.users[1].preferenceNote = { text: 'Mornings, please.', status: 'unscreened' };

  // Every payload an employee can be sent: the user list, each tab, and the full dump (refused).
  const employeeReads = [
    { kind: 'users', registered: {} } as const, { kind: 'state' } as const,
    ...['schedule', 'preferences', 'trades', 'admin'].map((tab) => ({ kind: 'tab', tab } as const)),
  ];
  for (const request of employeeReads) {
    const body = JSON.stringify(project(db, 'u-emp', request));
    assert.ok(!body.includes('COWORKER-SECRET-NOTE'), `no coworker's note in ${JSON.stringify(request)}`);
  }
  const mine = project(db, 'u-emp', { kind: 'users', registered: {} });
  assert.ok('users' in mine);
  assert.deepStrictEqual(mine.users.find((u) => u.id === 'u-emp')!.preferenceNote,
    { text: 'Mornings, please.', status: 'unscreened' }, 'the writer reads their own note');

  const admin = project(db, 'u-admin', { kind: 'users', registered: {} });
  assert.ok('users' in admin);
  assert.deepStrictEqual(admin.users.map((u) => u.preferenceNote?.text),
    [undefined, 'Mornings, please.', 'COWORKER-SECRET-NOTE'], 'an admin reads every note');
}

// ---- see everyone's records: viewers with different roles (capability lookup) ----
{
  const db = fixture();
  db.roles.push({ id: 'role-lead', name: 'Lead' });
  db.users.push(
    { id: 'u-only-admin', name: 'Oli Admin', firstName: 'Oli', lastName: 'Admin', email: 'oli@x.test', roles: ['role-admin'], vacationDays: 0, color: '#333333', requiredShifts: null },
    { id: 'u-lead', name: 'Lee Lead', firstName: 'Lee', lastName: 'Lead', email: 'lee@x.test', roles: ['role-employee', 'role-lead'], vacationDays: 0, color: '#444444', requiredShifts: null },
    { id: 'u-no-roles', name: 'Noa None', firstName: 'Noa', lastName: 'None', email: 'noa@x.test', roles: undefined as any, vacationDays: 0, color: '#555555', requiredShifts: null },
  );
  const dump = project(db, 'u-only-admin', { kind: 'state' });
  assert.ok('state' in dump, 'the admin role tag alone grants the full dump');
  assert.strictEqual((dump.state.awayTime[0] as any).memo, 'admin note');
  assert.deepStrictEqual(project(db, 'u-lead', { kind: 'state' }), { refused: 'forbidden' }, 'a custom role tag is not admin');
  assert.deepStrictEqual(project(db, 'u-lead', { kind: 'tab', tab: 'admin' }), { refused: 'forbidden' });
  assert.deepStrictEqual(project(db, 'u-no-roles', { kind: 'state' }), { refused: 'forbidden' }, 'no roles, no capabilities');
}

// ---- removing a person's admin role takes effect on their very next read ----
{
  const db = fixture();
  assert.ok('state' in project(db, 'u-admin', { kind: 'state' }));
  db.users.find((u) => u.id === 'u-admin')!.roles = ['role-employee'];
  assert.deepStrictEqual(project(db, 'u-admin', { kind: 'state' }), { refused: 'forbidden' });
  assert.deepStrictEqual(project(db, 'u-admin', { kind: 'tab', tab: 'admin' }), { refused: 'forbidden' });
}

// ---- trades: an employee sees the trades open to them (ADR 0002) ----
// Eve is the viewer; Bo and Cy are coworkers.
function tradeFixture(): Db {
  const db = fixture();
  db.users.push(
    { id: 'u-bo', name: 'Bo Coworker', firstName: 'Bo', lastName: 'Coworker', email: 'bo@x.test', roles: ['role-employee'], vacationDays: 10, color: '#333333', requiredShifts: null },
    { id: 'u-cy', name: 'Cy Coworker', firstName: 'Cy', lastName: 'Coworker', email: 'cy@x.test', roles: ['role-employee'], vacationDays: 10, color: '#444444', requiredShifts: null },
  );
  const slot = { date: '2026-12-20', shiftTypeId: 'st-day' };
  const trade = (id: string, type: Trade['type'], status: Trade['status'], fromUserId: string, more: Partial<Trade> = {}): Trade => ({
    id, scheduleId: 's1', type, status, fromUserId, offered: slot, toUserId: null, requested: null,
    responses: [], claimedBy: null, createdAt: '2026-11-01T00:00:00Z', resolvedAt: status === 'open' ? null : '2026-11-02T00:00:00Z', ...more,
  });
  const response = (userId: string) => ({ userId, date: '2026-12-21', shiftTypeId: 'st-day', at: '2026-11-01T01:00:00Z' });
  db.trades = [
    // Eve offered these, whatever became of them.
    trade('mine-open', 'open', 'open', 'u-emp'),
    trade('mine-direct-rejected', 'direct', 'rejected', 'u-emp', { toUserId: 'u-bo', requested: slot }),
    trade('mine-giveaway-cancelled', 'giveaway', 'cancelled', 'u-emp'),
    // Eve was offered this direct trade, later completed.
    trade('to-me-completed', 'direct', 'completed', 'u-bo', { toUserId: 'u-emp', requested: slot }),
    // Eve claimed this giveaway.
    trade('claimed-by-me', 'giveaway', 'completed', 'u-bo', { claimedBy: 'u-emp' }),
    // Eve offered a shift in reply to this open trade, which then expired.
    trade('responded-expired', 'open', 'expired', 'u-cy', { responses: [response('u-emp')] }),
    // Coworkers' open trades and giveaways that are still open.
    trade('cw-open', 'open', 'open', 'u-bo', { responses: [response('u-cy')] }),
    trade('cw-giveaway', 'giveaway', 'open', 'u-cy'),
    // Hidden: direct trades between two other people, open or not.
    trade('cw-direct-open', 'direct', 'open', 'u-bo', { toUserId: 'u-cy', requested: slot }),
    trade('cw-direct-completed', 'direct', 'completed', 'u-cy', { toUserId: 'u-bo', requested: slot }),
    // Hidden: coworkers' finished trades.
    trade('cw-open-completed', 'open', 'completed', 'u-bo', { responses: [response('u-cy')] }),
    trade('cw-giveaway-claimed', 'giveaway', 'completed', 'u-bo', { claimedBy: 'u-cy' }),
    trade('cw-giveaway-expired', 'giveaway', 'expired', 'u-cy'),
    trade('cw-open-cancelled', 'open', 'cancelled', 'u-cy'),
  ];
  return db;
}
const tradeIds = (r: ReturnType<typeof project>) => {
  assert.ok('state' in r);
  return r.state.trades.map((t) => t.id).sort();
};
const MY_TRADES = ['mine-open', 'mine-direct-rejected', 'mine-giveaway-cancelled', 'to-me-completed', 'claimed-by-me', 'responded-expired'];

// ---- an employee sees every trade they offered, were offered or claimed, whatever its status ----
{
  for (const tab of ['trades', 'schedule']) {
    const ids = tradeIds(project(tradeFixture(), 'u-emp', { kind: 'tab', tab }));
    for (const id of MY_TRADES) assert.ok(ids.includes(id), `${tab}: ${id} visible`);
  }
}

// ---- an employee sees coworkers' open trades and giveaways that are still open ----
{
  const ids = tradeIds(project(tradeFixture(), 'u-emp', { kind: 'tab', tab: 'trades' }));
  assert.ok(ids.includes('cw-open'), 'coworker open trade visible');
  assert.ok(ids.includes('cw-giveaway'), 'coworker giveaway visible');
}

// ---- an employee doesn't see direct trades between two other people, or coworkers' finished trades ----
{
  for (const tab of ['trades', 'schedule']) {
    const ids = tradeIds(project(tradeFixture(), 'u-emp', { kind: 'tab', tab }));
    assert.deepStrictEqual(ids, [...MY_TRADES, 'cw-open', 'cw-giveaway'].sort(), tab);
  }
}

// ---- an open trade from a coworker carries only the viewer's own responses ----
{
  const db = tradeFixture();
  db.trades.find((t) => t.id === 'cw-open')!.responses.push(
    { userId: 'u-emp', date: '2026-12-22', shiftTypeId: 'st-day', at: '2026-11-01T02:00:00Z' },
  );
  const r = project(db, 'u-emp', { kind: 'tab', tab: 'trades' });
  assert.ok('state' in r);
  const byId = Object.fromEntries(r.state.trades.map((t) => [t.id, t]));
  assert.deepStrictEqual(byId['cw-open'].responses.map((x) => x.userId), ['u-emp'], "a coworker's response is hidden");
  assert.deepStrictEqual(byId['responded-expired'].responses.map((x) => x.userId), ['u-emp']);
}

// ---- the poster of an open trade sees every response to it ----
{
  const db = tradeFixture();
  db.trades.find((t) => t.id === 'cw-open')!.responses.push(
    { userId: 'u-emp', date: '2026-12-22', shiftTypeId: 'st-day', at: '2026-11-01T02:00:00Z' },
  );
  db.users.find((u) => u.id === 'u-bo')!.roles = ['role-employee'];
  const r = project(db, 'u-bo', { kind: 'tab', tab: 'trades' });
  assert.ok('state' in r);
  const t = r.state.trades.find((x) => x.id === 'cw-open')!;
  assert.deepStrictEqual(t.responses.map((x) => x.userId), ['u-cy', 'u-emp']);
}

// ---- tradeSeenBy gives a single trade as the viewer's projection shows it ----
{
  const db = tradeFixture();
  const cwOpen = db.trades.find((t) => t.id === 'cw-open')!;
  assert.deepStrictEqual(tradeSeenBy(db, 'u-emp', cwOpen).responses, [], 'employee: coworker responses hidden');
  assert.deepStrictEqual(tradeSeenBy(db, 'u-bo', cwOpen).responses.map((x) => x.userId), ['u-cy'], 'poster: every response');
  assert.deepStrictEqual(tradeSeenBy(db, 'u-admin', cwOpen), cwOpen, 'admin: the whole trade');
}

// ---- an admin still sees every trade ----
{
  for (const tab of ['trades', 'schedule']) {
    assert.strictEqual(tradeIds(project(tradeFixture(), 'u-admin', { kind: 'tab', tab })).length, 14, tab);
  }
  assert.strictEqual(tradeIds(project(tradeFixture(), 'u-admin', { kind: 'state' })).length, 14, 'full dump');
}

// ---- schedule settlement (#58): a fixture with a settled schedule and a coworker ----
function settledFixture(): Db {
  const db = fixture();
  db.users.push({ id: 'u-co', name: 'Cal Coworker', firstName: 'Cal', lastName: 'Coworker', email: 'cal@x.test', roles: ['role-employee'], vacationDays: 12, color: '#333333', requiredShifts: 2 });
  db.users[1].requiredShifts = 2;
  db.shiftTypes = [{ id: 'st-day', name: 'Day' } as any];
  db.schedules = [{
    id: 'sch-1', createdAt: '2026-11-01T00:00:00Z', version: 1,
    startDate: '2026-12-28', endDate: '2027-01-03',
    userIds: ['u-admin', 'u-emp', 'u-co'],
    assignments: [
      { userId: 'u-emp', date: '2026-12-28', shiftTypeId: 'st-day' },
      { userId: 'u-emp', date: '2026-12-29', shiftTypeId: 'st-day' },
      { userId: 'u-emp', date: '2027-01-02', shiftTypeId: 'st-day' },
      { userId: 'u-co', date: '2026-12-30', shiftTypeId: 'st-day' },
    ],
    unfilled: [{ date: '2026-12-31', shiftTypeId: 'st-day' }],
    counts: { 'u-emp': 3, 'u-co': 1 },
    warnings: ['Cal Coworker is below required shifts'],
    vacationCharges: [
      { userId: 'u-emp', date: '2027-01-01', cause: 'shortfall' },
      { userId: 'u-co', date: '2026-12-31', cause: 'shortfall' },
    ],
    extraElections: {
      'u-emp': { vacationByYear: { '2027': 1 }, incentive: 1 },
      'u-co': { vacationByYear: { '2026': 2 }, incentive: 0 },
    },
    preferenceStats: { asks: { 'u-emp': 1, 'u-co': 3 }, median: 2 },
    overnightShares: {
      'u-emp': { overnight: 0, counting: 3, share: 0, target: 0 },
      'u-co': { overnight: 0, counting: 1, share: 0, target: 0.9 },
    },
    personValues: {
      'u-admin': { requiredShifts: null, shiftMaximum: null },
      'u-emp': { requiredShifts: 2, shiftMaximum: null },
      'u-co': { requiredShifts: 3, shiftMaximum: 4 },
    },
  }];
  return db;
}

// ---- an employee's schedules keep dates, people, assignments and unfilled slots ----
{
  for (const tab of ['schedule', 'preferences', 'trades']) {
    const r = project(settledFixture(), 'u-emp', { kind: 'tab', tab });
    assert.ok('state' in r, tab);
    const [s] = r.state.schedules;
    assert.strictEqual(s.id, 'sch-1', tab);
    assert.strictEqual(s.startDate, '2026-12-28', tab);
    assert.strictEqual(s.endDate, '2027-01-03', tab);
    assert.deepStrictEqual(s.userIds, ['u-admin', 'u-emp', 'u-co'], tab);
    assert.strictEqual(s.assignments.length, 4, `${tab}: coworkers' assignments too`);
    assert.deepStrictEqual(s.unfilled, [{ date: '2026-12-31', shiftTypeId: 'st-day' }], tab);
  }
}

// ---- an employee's schedules carry only their own vacation charges and extra-day election ----
{
  const r = project(settledFixture(), 'u-emp', { kind: 'tab', tab: 'schedule' });
  assert.ok('state' in r);
  const [s] = r.state.schedules;
  assert.deepStrictEqual(s.vacationCharges, [{ userId: 'u-emp', date: '2027-01-01', cause: 'shortfall' }]);
  assert.deepStrictEqual(s.extraElections, { 'u-emp': { vacationByYear: { '2027': 1 }, incentive: 1 } });
  assert.deepStrictEqual(s.personValues, { 'u-emp': { requiredShifts: 2, shiftMaximum: null } }, 'only their own required shifts and maximum');
}

// ---- an employee's schedules carry no warnings, counts, preference stats or overnight shares ----
{
  for (const tab of ['schedule', 'preferences', 'trades']) {
    const r = project(settledFixture(), 'u-emp', { kind: 'tab', tab });
    assert.ok('state' in r, tab);
    const [s] = r.state.schedules;
    assert.ok(!('warnings' in s), `${tab}: no warnings`);
    assert.ok(!('counts' in s), `${tab}: no counts`);
    assert.ok(!('preferenceStats' in s), `${tab}: no preference stats`);
    assert.ok(!('overnightShares' in s), `${tab}: no overnight shares or targets`);
  }
}

// ---- an employee's own year balance and extra-day election panel still work from their copy ----
{
  const r = project(settledFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  const eve = settledFixture().users.find((u) => u.id === 'u-emp')!;
  // 10 allowance; 2027: one charge used, one day elected as vacation.
  assert.deepStrictEqual(yearBalance(r.state, eve, 2027), { used: 1, earned: 1, balance: 10 });
  assert.deepStrictEqual(yearBalance(r.state, eve, 2026), { used: 0, earned: 0, balance: 10 });
  const [s] = r.state.schedules;
  const data = { shiftTypes: settledFixture().shiftTypes };
  // 3 counting shifts + 1 charge − 2 required.
  assert.strictEqual(extraDays(data, s, eve), 2);
  assert.strictEqual(vacationCharged(s, 'u-emp'), 1);
  assert.deepStrictEqual(s.extraElections?.['u-emp'], { vacationByYear: { '2027': 1 }, incentive: 1 });
}

// ---- an employee without an election or charges gets an empty settlement, not someone else's ----
{
  const db = settledFixture();
  db.users[0].roles = ['role-employee']; // Ada as an employee: settled nothing on sch-1
  const e = project(db, 'u-admin', { kind: 'tab', tab: 'schedule' });
  assert.ok('state' in e);
  assert.deepStrictEqual(e.state.schedules[0].vacationCharges, []);
  assert.deepStrictEqual(e.state.schedules[0].extraElections, {});
}

// ---- an admin still sees everything on every schedule, settlement table included ----
{
  for (const tab of ['schedule', 'preferences', 'trades', 'admin']) {
    const r = project(settledFixture(), 'u-admin', { kind: 'tab', tab });
    assert.ok('state' in r, tab);
    assert.deepStrictEqual(r.state.schedules, settledFixture().schedules, tab);
  }
  const r = project(settledFixture(), 'u-admin', { kind: 'state' });
  assert.ok('state' in r);
  const [s] = r.state.schedules;
  assert.strictEqual(s.vacationCharges?.length, 2);
  assert.deepStrictEqual(Object.keys(s.extraElections || {}), ['u-emp', 'u-co']);
  assert.deepStrictEqual(s.warnings, ['Cal Coworker is below required shifts']);
  assert.deepStrictEqual(s.counts, { 'u-emp': 3, 'u-co': 1 });
  assert.deepStrictEqual(s.preferenceStats, { asks: { 'u-emp': 1, 'u-co': 3 }, median: 2 });
  assert.deepStrictEqual(s.overnightShares?.['u-co'], { overnight: 0, counting: 1, share: 0, target: 0.9 });
}

// ---- must-off days (#55): private to their owner and the admins; full days for everyone ----
function mustOffFixture(): Db {
  const db = fixture();
  db.users.push({ id: 'u-cy', name: 'Cy Coworker', firstName: 'Cy', lastName: 'Coworker', email: 'cy@x.test', roles: ['role-employee'], vacationDays: 10, color: '#333333', requiredShifts: null });
  // Per-day limit is 2. Dec 1: Eve + Ada = full. Dec 2: Ada + Cy = full (Eve has none).
  // Dec 3: Cy alone = not full. Dec 4: two preferred-off days = not full.
  db.timeOff = [
    { id: 't1', userId: 'u-emp', date: '2026-12-01', type: 'vacation' },
    { id: 't2', userId: 'u-admin', date: '2026-12-01', type: 'vacation' },
    { id: 't3', userId: 'u-admin', date: '2026-12-02', type: 'vacation' },
    { id: 't4', userId: 'u-cy', date: '2026-12-02', type: 'vacation' },
    { id: 't5', userId: 'u-cy', date: '2026-12-03', type: 'vacation' },
    { id: 't6', userId: 'u-cy', date: '2026-12-04', type: 'preferred' },
    { id: 't7', userId: 'u-admin', date: '2026-12-04', type: 'preferred' },
    { id: 't8', userId: 'u-emp', date: '2026-12-05', type: 'preferred' },
  ] as any;
  return db;
}

// ---- an employee's tab reads carry only their own must-off days ----
{
  const r = project(mustOffFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.timeOff.map((t) => t.id), ['t1', 't8']);
}

// ---- an employee's tab reads carry the full days, worked out from everyone's must-off days ----
{
  const r = project(mustOffFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.fullDays, ['2026-12-01', '2026-12-02']);
}

// ---- full days follow the per-day limit ----
{
  const db = mustOffFixture();
  db.settings.maxVacationPerDay = 1;
  const r = project(db, 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.fullDays, ['2026-12-01', '2026-12-02', '2026-12-03']);
}

// ---- an admin still sees every must-off day ----
{
  const r = project(mustOffFixture(), 'u-admin', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.strictEqual(r.state.timeOff.length, 8);
  assert.deepStrictEqual(r.state.fullDays, ['2026-12-01', '2026-12-02']);

  const a = project(mustOffFixture(), 'u-admin', { kind: 'tab', tab: 'admin' });
  assert.ok('state' in a);
  assert.strictEqual(a.state.timeOff.length, 8);
}

// ---- an employee's copy of coworkers is id, name and colour only (#57) ----
// (so a coworker's overnight preference stays private too, #108)
function coworkerFixture(): Db {
  const db = fixture();
  db.users.find((u) => u.id === 'u-emp')!.overnightPreference = 30;
  db.users.push({
    id: 'u-co', name: 'Cal Coworker', firstName: 'Cal', lastName: 'Coworker', email: 'cal@x.test',
    employeeId: 'E-77', roles: ['role-employee'], vacationDays: 12, color: '#333333',
    requiredShifts: 4, maxShiftsOverride: 9, maxConsecutiveNights: 2, startDate: '2024-01-01',
    theme: 'dark', version: 3, overnightPreference: 90,
  });
  return db;
}
{
  const r = project(coworkerFixture(), 'u-emp', { kind: 'users', registered: { 'u-admin': true, 'u-co': true, 'u-emp': true } });
  assert.ok('users' in r);
  const byId = Object.fromEntries(r.users.map((u) => [u.id, u]));
  assert.deepStrictEqual(byId['u-co'], { id: 'u-co', name: 'Cal Coworker', color: '#333333' });
  assert.deepStrictEqual(byId['u-admin'], { id: 'u-admin', name: 'Ada Admin', color: '#111111' });
}

// ---- an employee's own user record is complete ----
{
  const db = coworkerFixture();
  const r = project(db, 'u-emp', { kind: 'users', registered: { 'u-emp': true } });
  assert.ok('users' in r);
  const own = r.users.find((u) => u.id === 'u-emp');
  assert.deepStrictEqual(own, db.users.find((u) => u.id === 'u-emp'));
  assert.strictEqual(own?.overnightPreference, 30, 'the person sees their own overnight preference');
}

// ---- registration status is sent only to admins ----
{
  const emp = project(coworkerFixture(), 'u-emp', { kind: 'users', registered: { 'u-admin': true, 'u-co': true, 'u-emp': true } });
  assert.ok('users' in emp);
  for (const u of emp.users) assert.ok(!('registered' in u), `no registration status for ${u.id}`);
}

// ---- an admin still sees every full user record, with registration status ----
{
  const db = coworkerFixture();
  const r = project(db, 'u-admin', { kind: 'users', registered: { 'u-co': true } });
  assert.ok('users' in r);
  assert.deepStrictEqual(r.users, db.users.map((u) => ({ ...u, registered: u.id === 'u-co' })));
  assert.strictEqual(r.users.find((u) => u.id === 'u-co')?.overnightPreference, 90, "an admin sees anyone's overnight preference");
}

// ---- the user list carries the viewer's own capabilities ----
{
  const asAdmin = project(fixture(), 'u-admin', { kind: 'users', registered: {} });
  assert.ok('users' in asAdmin);
  assert.deepStrictEqual(asAdmin.viewer.capabilities, [
    'managePeople', 'configureScheduling', 'manageAwayTime', 'buildSchedules', 'manageOthersTimeOff', 'seeEveryonesRecords',
  ]);
  const asEmployee = project(fixture(), 'u-emp', { kind: 'users', registered: {} });
  assert.ok('users' in asEmployee);
  assert.deepStrictEqual(asEmployee.viewer.capabilities, [], 'an employee has no capabilities');
}

// ---- a demoted admin's next user-list poll carries no capabilities ----
{
  const db = fixture();
  db.users.find((u) => u.id === 'u-admin')!.roles = ['role-employee'];
  const r = project(db, 'u-admin', { kind: 'users', registered: {} });
  assert.ok('users' in r);
  assert.deepStrictEqual(r.viewer.capabilities, []);
}

// ---- outside shift types (ADR 0010): admins read them all on the admin tab;
// an employee reads, on the preferences tab, only the ones their roles allow ----
function outsideFixture(): Db {
  const db = fixture();
  db.roles.push({ id: 'role-er', name: 'ER' });
  db.users[1].roles = ['role-employee', 'role-er'];
  db.outsideShiftTypes = [
    { id: 'ost-er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: ['role-er'], version: 1 },
    { id: 'ost-icu', name: 'ICU day', startTime: '07:00', endTime: '19:00', allowedRoles: ['role-icu'], version: 1 },
    { id: 'ost-any', name: 'Float', startTime: '07:00', endTime: '15:00', allowedRoles: [], version: 1 },
  ];
  return db;
}
{
  for (const request of [{ kind: 'state' } as const, { kind: 'tab', tab: 'admin' } as const, { kind: 'tab', tab: 'preferences' } as const]) {
    const r = project(outsideFixture(), 'u-admin', request);
    assert.ok('state' in r);
    assert.deepStrictEqual(r.state.outsideShiftTypes, outsideFixture().outsideShiftTypes, JSON.stringify(request));
  }
  const r = project(outsideFixture(), 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.outsideShiftTypes!.map((o) => o.id), ['ost-er', 'ost-any'], 'their roles allow these');
  for (const tab of ['schedule', 'trades']) {
    const t = project(outsideFixture(), 'u-emp', { kind: 'tab', tab });
    assert.ok('state' in t);
    assert.deepStrictEqual(t.state.outsideShiftTypes ?? [], [], `${tab}: not on this tab`);
  }
}
{
  // An outside shift kept after losing the role still needs its type's name:
  // the employee also receives the types of their own outside shifts.
  const db = outsideFixture();
  db.outsideShifts = [
    { id: 'os-own', userId: 'u-emp', date: '2026-12-02', outsideShiftTypeId: 'ost-icu', version: 1 },
  ];
  const r = project(db, 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in r);
  assert.deepStrictEqual(r.state.outsideShiftTypes!.map((o) => o.id), ['ost-er', 'ost-icu', 'ost-any']);
  db.outsideShifts[0].userId = 'u-admin';
  const c = project(db, 'u-emp', { kind: 'tab', tab: 'preferences' });
  assert.ok('state' in c);
  assert.deepStrictEqual(c.state.outsideShiftTypes!.map((o) => o.id), ['ost-er', 'ost-any'], "never a type only a coworker's outside shift uses");
}

console.log('projection tests passed');
