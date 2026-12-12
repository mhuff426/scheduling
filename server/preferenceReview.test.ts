// Smoke test: tsx server/preferenceReview.test.ts
// Admin review of flagged preference notes (#120): an admin clears a flag
// (the note may reach the agent) or upholds it (it stays unused). The writer
// is told either way, without the note's text. Editing the note drops the
// decision and it is screened again.
import assert from 'assert';
import { reviewPreferenceNote } from './preferenceReview.js';
import { editPerson } from './people.js';
import { mayReachAgent } from '../shared/preferenceNote.js';
import type { CommandContext, Outcome } from './outcome.js';
import type { Db, PreferenceNote, User } from '../shared/types.js';

const TODAY = '2050-01-01';
const TEXT = 'Never weekends.';
const FLAGGED: PreferenceNote = { text: TEXT, status: 'flagged', flag: 'rules-out', reason: 'It rules out every weekend.' };
const mkUser = (id: string, name: string, roles: string[], extra: Partial<User> = {}): User => ({
  id, name, roles, vacationDays: 10, color: '#888', ...extra,
});
function mkDb(): Db {
  return {
    users: [
      mkUser('ada', 'Ada', ['role-admin', 'role-employee']),
      mkUser('bea', 'Bea', ['role-employee'], { preferenceNote: { ...FLAGGED }, version: 3 }),
      mkUser('cy', 'Cy', ['role-employee'], { preferenceNote: { text: 'Mornings.', status: 'passed' } }),
    ],
    roles: [
      { id: 'role-admin', name: 'Admin', system: true },
      { id: 'role-employee', name: 'Employee', system: true },
    ],
    shiftTypes: [], settings: { maxVacationPerDay: 2 },
    timeOff: [], schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
    meta: { rotationCursor: 0 },
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
const bea = (db: Db) => db.users.find((u) => u.id === 'bea')!;
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const reasonOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : o.refusal.reason);

// ---- clearing a flag lets the note reach the agent, and the writer is told ----
{
  const db = mkDb();
  const note = value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT }));
  assert.deepStrictEqual(note, { ...FLAGGED, review: 'cleared' });
  assert.deepStrictEqual(bea(db).preferenceNote, { ...FLAGGED, review: 'cleared' }, 'flag and reason kept beside the decision');
  assert.strictEqual(mayReachAgent(bea(db).preferenceNote), true);
  assert.deepStrictEqual(db.notifications.map((n) => [n.userId, n.message]), [
    ['bea', 'An admin cleared the flag on your preference note. It can be used when a schedule is reworked.'],
  ], 'only the writer is told');
  assert.strictEqual(bea(db).version, 3, "a review isn't the writer's edit: their next save doesn't conflict");
}

// ---- upholding a flag keeps the note unused, and the writer is told ----
{
  const db = mkDb();
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'upheld', text: TEXT }));
  assert.strictEqual(bea(db).preferenceNote!.review, 'upheld');
  assert.strictEqual(mayReachAgent(bea(db).preferenceNote), false);
  assert.deepStrictEqual(db.notifications.map((n) => [n.userId, n.message]), [
    ['bea', "An admin upheld the flag on your preference note. It isn't used when a schedule is reworked; edit it to have it screened again."],
  ]);
}

// ---- the writer's notification never carries the note's text or reason ----
{
  const db = mkDb();
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT }));
  for (const n of db.notifications) {
    assert.ok(!n.message.includes(TEXT) && !n.message.includes(FLAGGED.reason!), n.message);
  }
}

// ---- an admin may change their mind ----
{
  const db = mkDb();
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'upheld', text: TEXT }));
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT }));
  assert.strictEqual(bea(db).preferenceNote!.review, 'cleared');
  assert.strictEqual(db.notifications.length, 2);
}

// ---- only an admin may review; the writer can't clear their own flag ----
for (const who of ['bea', 'cy']) {
  const db = mkDb();
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, who), { id: 'bea', decision: 'cleared', text: TEXT })), 'forbidden', who);
  assert.deepStrictEqual(bea(db).preferenceNote, FLAGGED, who);
  assert.deepStrictEqual(db.notifications, [], who);
}

// ---- only a flagged note can be reviewed ----
{
  const db = mkDb();
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'cy', decision: 'cleared', text: 'Mornings.' })), 'conflict', 'passed');
  bea(db).preferenceNote = { text: TEXT, status: 'unscreened' };
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT })), 'conflict', 'unscreened');
  assert.deepStrictEqual(bea(db).preferenceNote, { text: TEXT, status: 'unscreened' });
}

// ---- no such person, or no note ----
{
  const db = mkDb();
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'zed', decision: 'cleared', text: TEXT })), 'not_found');
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'ada', decision: 'cleared', text: TEXT })), 'not_found');
}

// ---- a decision must be Clear or Uphold ----
for (const decision of [undefined, 'maybe', 1]) {
  const db = mkDb();
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision, text: TEXT })), 'invalid', String(decision));
}

// ---- a note edited since the admin read it isn't reviewed: the decision was about other words ----
{
  const db = mkDb();
  bea(db).preferenceNote = { ...FLAGGED, text: 'No weekends, no nights.' };
  assert.strictEqual(reasonOf(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT })), 'stale');
  assert.strictEqual(bea(db).preferenceNote!.review, undefined);
}

// ---- editing after a decision resets it, and the note is to be screened again ----
for (const decision of ['cleared', 'upheld'] as const) {
  const db = mkDb();
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision, text: TEXT }));
  const edited = value(editPerson(db, as(db, 'bea'), { id: 'bea', preferenceNote: 'Weekends off when possible.' }));
  assert.deepStrictEqual(edited.preferenceNote, { text: 'Weekends off when possible.', status: 'unscreened' }, decision);
  assert.strictEqual(mayReachAgent(edited.preferenceNote), false, decision);
}

// ---- re-saving the same words keeps the decision ----
{
  const db = mkDb();
  value(reviewPreferenceNote(db, as(db, 'ada'), { id: 'bea', decision: 'cleared', text: TEXT }));
  value(editPerson(db, as(db, 'bea'), { id: 'bea', preferenceNote: ` ${TEXT} ` }));
  assert.strictEqual(bea(db).preferenceNote!.review, 'cleared');
}

console.log('preferenceReview: ok');
