// The agent pass's commands (#123): start a run on a Build, then save the
// agent version or the generator draft, or discard it.
// tsx server/agentPass.test.ts
import assert from 'assert';
import {
  STALE_AGENT_RUN, RESTARTED, agentRunPreview, discardAgentRun, failInterruptedRuns, recordAgentProgress,
  saveAgentVersion, saveGeneratorDraft, startAgentPass, startRebuildAgentPass,
} from './agentPass.js';
import { RUN_PENDING, addAgentRun } from './agentRuns.js';
import { buildSchedule, makeRebuildDraft } from './schedules.js';
import { recordOutsideShift } from './outsideShifts.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import { NO_ANTHROPIC_KEY } from '../shared/agentSettings.js';
import type { AgentRun, Assignment, Db, ShiftType, User } from '../shared/types.js';
import type { SchedulingAgent } from './agent.js';

// The agent a stored API key allows: a start needs one; these tests drive runs with runAgentPass.
const withKey: SchedulingAgent = { run: async () => {} };

// Two-week blocks anchored on 2050-01-01: block 1 (2050-01-15..28) hasn't started.
const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 3, ...extra,
});

function mkDb(): Db {
  return {
    users: [mkUser('admin', 'Ada', { roles: ['role-admin'] }), mkUser('a', 'Ann'), mkUser('b', 'Ben')],
    roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2, cadence },
    timeOff: [], schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
    meta: { rotationCursor: 0 }, agentRuns: [],
    outsideShiftTypes: [{ id: 'er', name: 'ER night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }], outsideShifts: [],
  };
}

const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusalOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : `${o.refusal.reason}: ${o.refusal.message}`);
const people = (db: Db) => db.users.map((u) => ({ userId: u.id, ...usualValues(u) }));
const buildInput = (db: Db) => ({ blockIndex: 1, shiftTypeIds: ['day'], people: people(db) });

// The run's agent version after the agent swapped one of `from`'s shifts for
// one of `to`'s (as the runner records it), and the run finished. A swap, as
// no one holds more than their required shifts (ADR 0012): handing a shift
// over outright would leave `from` short. Returns `to`'s new shift.
function handOver(db: Db, run: AgentRun, from: string, to: string): Assignment {
  const first = run.assignments.find((a) => a.userId === from)!;
  const second = run.assignments.find((a) => a.userId === to)!;
  const assignments = run.assignments.map((a) =>
    a === first ? { ...a, userId: to } : a === second ? { ...a, userId: from } : a);
  const move = { kind: 'swap' as const, first, second };
  assert.ok(recordAgentProgress(db, run.id, { assignments, unfilled: run.unfilled, moves: [{ move, reason: 'because' }], rejected: [] }));
  assert.ok(recordAgentProgress(db, run.id, { status: 'finished' }));
  return { ...first, userId: to };
}

// ---- starting a run makes the draft and saves, settles, announces nothing ----
{
  const db = mkDb();
  const before = structuredClone(db);
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  assert.strictEqual(run.status, 'running');
  assert.strictEqual(run.startDate, '2050-01-15');
  assert.strictEqual(run.startedBy, 'admin');
  assert.deepStrictEqual(run.assignments, run.draft.schedule.assignments, 'the agent version starts as the draft');
  assert.deepStrictEqual(db.agentRuns, [run]);
  assert.deepStrictEqual({ ...db, agentRuns: [] }, before, 'no schedule, cursor not moved, nothing announced');
}

// ---- no API key (no agent to run): refused, and nothing recorded; employees are forbidden first ----
{
  const db = mkDb();
  const before = structuredClone(db);
  assert.strictEqual(refusalOf(startAgentPass(db, as(db, 'admin'), buildInput(db), null)), `invalid: ${NO_ANTHROPIC_KEY}`);
  assert.strictEqual(refusalOf(startAgentPass(db, as(db, 'a'), buildInput(db), null)).split(':')[0], 'forbidden');
  const built = mkDb();
  const old = value(buildSchedule(built, as(built, 'admin'), buildInput(built)));
  const rebuild = { id: old.id, expectedVersion: 1, acknowledgedDiscards: false, shiftTypeIds: ['day'], people: people(built) };
  assert.strictEqual(refusalOf(startRebuildAgentPass(built, as(built, 'admin'), rebuild, null)), `invalid: ${NO_ANTHROPIC_KEY}`);
  assert.deepStrictEqual(db, before);
  assert.deepStrictEqual(built.agentRuns, []);
}

// ---- one run or preview per block: a second run, a Build and a Rebuild are refused ----
{
  const db = mkDb();
  value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  assert.strictEqual(refusalOf(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey)), `conflict: ${RUN_PENDING}`);
  assert.strictEqual(refusalOf(buildSchedule(db, as(db, 'admin'), buildInput(db))), `conflict: ${RUN_PENDING}`);

  const built = mkDb();
  const old = value(buildSchedule(built, as(built, 'admin'), buildInput(built)));
  const rebuild = { id: old.id, expectedVersion: 1, acknowledgedDiscards: false, shiftTypeIds: ['day'], people: people(built) };
  const draft = value(makeRebuildDraft(built, as(built, 'admin'), rebuild));
  addAgentRun(built, {
    id: 'run-r', startDate: old.startDate, endDate: old.endDate, status: 'finished', startedBy: 'admin', startedAt: '',
    draft, assignments: draft.schedule.assignments, unfilled: draft.schedule.unfilled, moves: [], rejected: [], error: null,
    model: 'claude-opus-5-5', limits: { moves: 300, turns: 40, minutes: 15 }, runInstructions: '', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  assert.strictEqual(refusalOf(makeRebuildDraft(built, as(built, 'admin'), rebuild)), `conflict: ${RUN_PENDING}`);
}

// ---- only schedule builders start, save or discard ----
{
  const db = mkDb();
  assert.strictEqual(refusalOf(startAgentPass(db, as(db, 'a'), buildInput(db), withKey)), 'forbidden: Admin access required.');
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  recordAgentProgress(db, run.id, { status: 'finished' });
  for (const command of [saveAgentVersion, saveGeneratorDraft, discardAgentRun])
    assert.strictEqual(refusalOf(command(db, as(db, 'a'), { id: run.id })), 'forbidden: Admin access required.');
}

// ---- saving the agent version stores it with its moves, settles it, moves the cursor ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  const moved = handOver(db, run, 'a', 'b');
  const saved = value(saveAgentVersion(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(db.schedules, [saved]);
  assert.ok(saved.assignments.some((a) => a.date === moved.date && a.userId === 'b'));
  assert.strictEqual(saved.assignments.filter((a) => a.userId === 'b').length, run.draft.schedule.assignments.filter((a) => a.userId === 'b').length);
  assert.strictEqual(saved.counts!.b, saved.assignments.filter((a) => a.userId === 'b').length, 're-summarized');
  assert.strictEqual(db.meta.rotationCursor, run.draft.nextRotationCursor);
  assert.deepStrictEqual(db.agentRuns, [], 'the preview is gone once saved');
  assert.deepStrictEqual(db.notifications, [], 'Build announces nothing, as today');
}

// ---- saving the generator draft ignores the agent's moves ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  handOver(db, run, 'a', 'b');
  const saved = value(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(saved.assignments, run.draft.schedule.assignments);
  assert.deepStrictEqual(db.agentRuns, []);
}

// ---- the agent version is offered only once the run stopped, within the limits ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  assert.strictEqual(refusalOf(saveAgentVersion(db, as(db, 'admin'), { id: run.id })),
    'invalid: The agent pass is still running — wait for it to finish, or save the generator draft.');
  // Opening a seat breaks the "no added open shift" limit, and leaves its
  // holder (Ada, at her required shifts) short.
  const [first, ...rest] = run.assignments;
  assert.strictEqual(first.userId, 'admin');
  recordAgentProgress(db, run.id, { assignments: rest, unfilled: [...run.unfilled, { date: first.date, shiftTypeId: 'day' }], status: 'finished' });
  const preview = agentRunPreview(db, db.agentRuns![0]);
  assert.deepStrictEqual(preview.brokenLimits, [`It adds an open shift: Day on ${first.date}.`, "It raises Ada's uncovered shortfall from 0 to 1."]);
  assert.strictEqual(preview.canSaveAgentVersion, false);
  assert.strictEqual(preview.agentVersion.openShifts, preview.draft.openShifts + 1);
  assert.strictEqual(refusalOf(saveAgentVersion(db, as(db, 'admin'), { id: run.id })),
    'invalid: The agent version breaks a never-worse limit — only the generator draft can be saved.');
  value(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id }));
}

// ---- a stale preview can't be saved, either way ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  handOver(db, run, 'a', 'b');
  db.timeOff.push({ id: 't1', userId: 'a', date: '2050-01-20', type: 'preferred' });
  assert.strictEqual(refusalOf(saveAgentVersion(db, as(db, 'admin'), { id: run.id })), `stale: ${STALE_AGENT_RUN}`);
  assert.strictEqual(refusalOf(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id })), `stale: ${STALE_AGENT_RUN}`);
  assert.deepStrictEqual(db.schedules, []);
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(db.agentRuns, []);
  assert.strictEqual(db.meta.rotationCursor, 0);
}

// ---- a gone run: not found; progress for it is dropped ----
{
  const db = mkDb();
  assert.strictEqual(refusalOf(discardAgentRun(db, as(db, 'admin'), { id: 'nope' })),
    'not_found: That agent pass is no longer pending — it was saved or discarded.');
  assert.strictEqual(recordAgentProgress(db, 'nope', { status: 'finished' }), false);
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  recordAgentProgress(db, run.id, { status: 'finished' });
  assert.strictEqual(recordAgentProgress(db, run.id, { moves: [] }), false, 'a stopped run takes no more progress');
}

// ---- a run lost to a restart is failed; its draft can still be saved ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  assert.strictEqual(failInterruptedRuns(db), 1);
  assert.strictEqual(db.agentRuns![0].status, 'failed');
  assert.strictEqual(db.agentRuns![0].error, RESTARTED);
  assert.strictEqual(failInterruptedRuns(db), 0);
  value(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id }));
}

// ---- the preview: both sides' figures and the moves ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  handOver(db, run, 'a', 'b');
  const preview = agentRunPreview(db, db.agentRuns![0]);
  assert.strictEqual(preview.status, 'finished');
  assert.strictEqual(preview.replaces, null);
  assert.strictEqual(preview.moves.length, 1);
  assert.deepStrictEqual([preview.draft.openShifts, preview.draft.vacationCharges], [run.draft.schedule.unfilled.length, 0]);
  assert.ok(preview.agentVersion.uncoveredShortfall >= preview.draft.uncoveredShortfall);
}

// ---- Rebuild: the same run, which replaces the old schedule once saved ----
const rebuildInput = (db: Db, id: string, extra: Record<string, unknown> = {}) =>
  ({ id, expectedVersion: 1, acknowledgedDiscards: false, shiftTypeIds: ['day'], people: people(db), ...extra });

// An open trade on the old schedule: a rebuild discards it.
const withTrade = (db: Db, scheduleId: string) => db.trades.push({
  id: 't1', scheduleId, type: 'open', status: 'open', fromUserId: 'a', offered: { date: '2050-01-20', shiftTypeId: 'day' },
  toUserId: null, requested: null, responses: [], claimedBy: null, createdAt: '2050-01-02T00:00:00Z', resolvedAt: null,
});

{
  const db = mkDb();
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
  const before = structuredClone(db);
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey));
  assert.strictEqual(run.status, 'running');
  assert.strictEqual(run.startDate, old.startDate);
  assert.deepStrictEqual(run.draft.replaces, { id: old.id, version: 1 });
  assert.deepStrictEqual({ ...db, agentRuns: [] }, before, 'the old schedule stays until a save');
  assert.strictEqual(agentRunPreview(db, run).replaces, old.id);
  // One run or preview per block covers Rebuild too.
  assert.strictEqual(refusalOf(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey)), `conflict: ${RUN_PENDING}`);
  assert.strictEqual(refusalOf(startRebuildAgentPass(db, as(db, 'a'), rebuildInput(db, old.id), withKey)), 'forbidden: Admin access required.');
}

// ---- Rebuild's "I understand" still applies; saving the agent version replaces the old schedule ----
{
  const db = mkDb();
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
  withTrade(db, old.id);
  assert.strictEqual(refusalOf(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey)),
    'invalid: This rebuild discards trades, extra-day elections or giveaway charges — tick "I understand" to run it.');
  assert.deepStrictEqual(db.agentRuns, []);
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id, { acknowledgedDiscards: true }), withKey));
  assert.strictEqual(db.trades.length, 1, 'nothing is discarded before a save');
  const moved = handOver(db, run, 'a', 'b');
  const saved = value(saveAgentVersion(db, as(db, 'admin'), { id: run.id }));
  assert.strictEqual(saved.id, old.id);
  assert.strictEqual(saved.version, 2);
  assert.deepStrictEqual(db.schedules, [saved], 'replaced in place');
  assert.ok(saved.assignments.some((a) => a.date === moved.date && a.userId === 'b'));
  assert.deepStrictEqual(db.trades, [], "the old schedule's trades are gone");
  assert.deepStrictEqual(db.agentRuns, []);
}

// ---- saving a rebuild's generator draft replaces the old schedule too ----
{
  const db = mkDb();
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey));
  handOver(db, run, 'a', 'b');
  const saved = value(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id }));
  assert.deepStrictEqual(db.schedules, [saved]);
  assert.strictEqual(saved.id, old.id);
  assert.deepStrictEqual(saved.assignments, run.draft.schedule.assignments);
}

// ---- a stale rebuild preview is refused: the old schedule changed since the run started ----
{
  const db = mkDb();
  const old = value(buildSchedule(db, as(db, 'admin'), buildInput(db)));
  const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey));
  handOver(db, run, 'a', 'b');
  db.schedules[0].version = 2; // e.g. an admin reassign
  assert.strictEqual(refusalOf(saveAgentVersion(db, as(db, 'admin'), { id: run.id })), `stale: ${STALE_AGENT_RUN}`);
  assert.strictEqual(refusalOf(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id })), `stale: ${STALE_AGENT_RUN}`);
  assert.deepStrictEqual(db.schedules[0].assignments, old.assignments, 'the old schedule stays');
}

// ---- saving is refused when an outside shift recorded since the run started clashes with it ----
{
  const clash = (name: string, date: string) =>
    `conflict: ${name}'s Day shift on ${date} clashes with an outside shift on ${date}. Run the build again to plan around it.`;
  // The agent version: the agent handed Ben a shift on a day he then records an outside shift.
  {
    const db = mkDb();
    const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
    const moved = handOver(db, run, 'a', 'b');
    value(recordOutsideShift(db, as(db, 'b'), { date: moved.date, outsideShiftTypeId: 'er' }));
    const before = structuredClone(db);
    assert.strictEqual(refusalOf(saveAgentVersion(db, as(db, 'admin'), { id: run.id })), clash('Ben', moved.date));
    assert.deepStrictEqual(db, before, 'nothing saved; the preview stays to discard or run again');
  }
  // The generator draft, on a Rebuild: Ann records an outside shift on a day the draft gives her.
  {
    const db = mkDb();
    const old = value(buildSchedule(db, as(db, 'admin'), { ...buildInput(db), people: people(db).filter((p) => p.userId !== 'a') }));
    const run = value(startRebuildAgentPass(db, as(db, 'admin'), rebuildInput(db, old.id), withKey));
    const anns = run.draft.schedule.assignments.find((a) => a.userId === 'a')!;
    value(recordOutsideShift(db, as(db, 'a'), { date: anns.date, outsideShiftTypeId: 'er' }));
    const before = structuredClone(db);
    assert.strictEqual(refusalOf(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id })), clash('Ann', anns.date));
    assert.deepStrictEqual(db, before, 'the old schedule stays');
  }
}

// ---- a run keeps the model and limits it was started with; they start from the app defaults ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), buildInput(db), withKey));
  assert.strictEqual(run.model, 'claude-opus-5-5');
  assert.deepStrictEqual(run.limits, { moves: 300, turns: 40, minutes: 15 });
  assert.deepStrictEqual(run.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const other = mkDb();
  const chosen = value(startAgentPass(other, as(other, 'admin'), {
    ...buildInput(other), model: 'claude-sonnet-5-5', limits: { moves: 1000, turns: 1, minutes: 30 },
  }, withKey));
  assert.strictEqual(chosen.model, 'claude-sonnet-5-5');
  assert.deepStrictEqual(chosen.limits, { moves: 1000, turns: 1, minutes: 30 });

  // A Rebuild's run takes them too.
  const built = mkDb();
  const old = value(buildSchedule(built, as(built, 'admin'), buildInput(built)));
  const rebuilt = value(startRebuildAgentPass(built, as(built, 'admin'), rebuildInput(built, old.id, { model: 'claude-sonnet-5-5', limits: { moves: 5, turns: 6, minutes: 7 } }), withKey));
  assert.strictEqual(rebuilt.model, 'claude-sonnet-5-5');
  assert.deepStrictEqual(rebuilt.limits, { moves: 5, turns: 6, minutes: 7 });
  assert.strictEqual(refusalOf(startRebuildAgentPass(built, as(built, 'admin'), rebuildInput(built, old.id, { model: 'gpt' }), withKey)).split(':')[0], 'invalid');
}

// ---- an unknown model or a limit out of range is refused, and nothing is recorded ----
{
  const db = mkDb();
  const bad = [
    { model: 'claude-haiku-5-5' },
    { limits: { moves: 0, turns: 40, minutes: 15 } },
    { limits: { moves: 300, turns: 101, minutes: 15 } },
    { limits: { moves: 300, turns: 40, minutes: 31 } },
    { limits: { moves: 2.5, turns: 40, minutes: 15 } },
  ];
  for (const extra of bad) {
    const o = startAgentPass(db, as(db, 'admin'), { ...buildInput(db), ...extra }, withKey);
    assert.ok(!o.ok && o.refusal.reason === 'invalid', `${JSON.stringify(extra)}: ${refusalOf(o)}`);
  }
  assert.strictEqual(refusalOf(startAgentPass(db, as(db, 'admin'), { ...buildInput(db), limits: { moves: 0, turns: 40, minutes: 15 } }, withKey)),
    'invalid: Moves must be a whole number from 1 to 1000.');
  assert.deepStrictEqual(db.agentRuns, []);
}

// ---- run instructions are kept on the run as written, for this run only ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), { ...buildInput(db), runInstructions: '  Give Ann the weekends.  ' }, withKey));
  assert.strictEqual(run.runInstructions, 'Give Ann the weekends.', 'kept as written (trimmed), names and all');
  assert.strictEqual(value(startAgentPass(mkDb(), as(db, 'admin'), buildInput(mkDb()), withKey)).runInstructions, '', 'none by default');

  const built = mkDb();
  const old = value(buildSchedule(built, as(built, 'admin'), buildInput(built)));
  const rebuilt = value(startRebuildAgentPass(built, as(built, 'admin'), rebuildInput(built, old.id, { runInstructions: 'Ben first.' }), withKey));
  assert.strictEqual(rebuilt.runInstructions, 'Ben first.');

  const other = mkDb();
  assert.strictEqual(refusalOf(startAgentPass(other, as(other, 'admin'), { ...buildInput(other), runInstructions: 'x'.repeat(2001) }, withKey)),
    'invalid: Run instructions can be at most 2,000 characters (these have 2,001).');
  assert.strictEqual(refusalOf(startAgentPass(other, as(other, 'admin'), { ...buildInput(other), runInstructions: 5 }, withKey)),
    'invalid: Run instructions must be text.');
  assert.ok(startAgentPass(other, as(other, 'admin'), { ...buildInput(other), runInstructions: 'x'.repeat(2000) }, withKey).ok);
}

// ---- the preview warns of names in the run instructions it couldn't match ----
{
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), { ...buildInput(db), runInstructions: 'Give Ann the weekends and keep Zed off nights. Ben too.' }, withKey));
  assert.deepStrictEqual(agentRunPreview(db, run).instructionWarnings, ["Couldn't match a name: 'Zed'"]);
  const plain = mkDb();
  assert.deepStrictEqual(agentRunPreview(plain, value(startAgentPass(plain, as(plain, 'admin'), buildInput(plain), withKey))).instructionWarnings, []);
}

// ---- a pending run that included a since-retired shift type says so (ADR 0009) ----
{
  const db = mkDb();
  const night: ShiftType = { ...day, id: 'night', name: 'Night', startTime: '20:00', endTime: '08:00' };
  const spare: ShiftType = { ...day, id: 'spare', name: 'Spare' };
  db.shiftTypes.push(night, spare);
  const run = value(startAgentPass(db, as(db, 'admin'), { ...buildInput(db), shiftTypeIds: ['day', 'night'] }, withKey));
  assert.strictEqual(agentRunPreview(db, run).retiredShiftTypes, 0, 'nothing retired yet');
  night.retired = true;
  spare.retired = true; // retired too, but the run didn't include it
  assert.strictEqual(agentRunPreview(db, run).retiredShiftTypes, 1, 'only the retired types the run included');
}

console.log('agentPass tests passed');
