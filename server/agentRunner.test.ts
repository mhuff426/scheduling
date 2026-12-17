// Running an agent pass in the background (#123), with the scripted agent:
// tsx server/agentRunner.test.ts
import assert from 'assert';
import { runAgentPass, type AgentRunnerDeps } from './agentRunner.js';
import { scriptedAgent, useScriptedAgent } from './scriptedAgent.js';
import { agentRunPreview, discardAgentRun, startAgentPass } from './agentPass.js';
import type { AgentSession, AgentToolCall, SchedulingAgent } from './agent.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import { addDaysLocal } from '../shared/blocks.js';
import type { AgentRun, Assignment, Db, ShiftType, User } from '../shared/types.js';

// The agent a stored API key allows: a start needs one; these tests drive runs with runAgentPass.
const withKey: SchedulingAgent = { run: async () => {} };

const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 3, ...extra,
});

function mkDb(): Db {
  return {
    // Ben owes more shifts than the block has left for him (9 of 10), so he
    // may take more (ADR 0012).
    users: [mkUser('admin', 'Ada', { roles: ['role-admin'] }), mkUser('a', 'Ann'), mkUser('b', 'Ben', { requiredShifts: 10 })],
    roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2, cadence },
    timeOff: [], schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
    meta: { rotationCursor: 0 }, agentRuns: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
// The app's data in memory, as readState and withMutation see MySQL.
const memory = (db: Db): AgentRunnerDeps => ({ read: async () => structuredClone(db), mutate: async (fn) => fn(db) });

function started() {
  const db = mkDb();
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people: db.users.map((u) => ({ userId: u.id, ...usualValues(u) })) }, withKey));
  return { db, run };
}
const runOf = (db: Db): AgentRun => db.agentRuns![0];
const handTo = (a: Assignment, userId: string, reason = 'Ben asked for more'): AgentToolCall =>
  ({ tool: 'reassign', date: a.date, shiftTypeId: a.shiftTypeId, from: { kind: 'person', userId: a.userId }, to: { kind: 'person', userId }, reason });
// A swap leaves everyone's count as it was, so it keeps the never-worse limits.
const swap = (first: Assignment, second: Assignment, reason = 'Ben asked for more'): AgentToolCall =>
  ({ tool: 'swap', first, second, reason });
const heldBy = (run: AgentRun, userId: string) => run.draft.schedule.assignments.filter((a) => a.userId === userId);

// ---- moves are applied, a blocked one goes back with its reason, nothing is saved ----
{
  const { db, run } = started();
  const [mine] = heldBy(run, 'a');
  const [bens] = heldBy(run, 'b');
  // Handing Ben a shift he already holds is refused.
  const agent = scriptedAgent({ calls: [swap(mine, bens), handTo(bens, 'b'), { tool: 'compare' }, { tool: 'finish' }] });
  await runAgentPass(memory(db), run.id, agent);

  assert.deepStrictEqual(agent.results[0], { ok: true });
  const blockedMove = agent.results[1];
  assert.ok(!blockedMove.ok && /^P\d+ already holds that shift\.$/.test(blockedMove.reason), `the agent sees the blocking reason, by opaque id: ${JSON.stringify(blockedMove)}`);
  assert.ok(agent.results[2].ok && agent.results[2].comparison, 'compare reads the comparison');
  assert.ok(agent.results[3].ok, 'finish within the limits');

  const after = runOf(db);
  assert.strictEqual(after.status, 'finished');
  assert.strictEqual(after.error, null);
  assert.deepStrictEqual(after.moves.map((m) => m.reason), ['Ben asked for more']);
  assert.deepStrictEqual(after.rejected.map((m) => m.blockingReason), ['Ben already holds that shift.'], 'the admin reads names');
  assert.ok(after.assignments.some((a) => a.date === mine.date && a.userId === 'b'), 'the agent version has the move');
  assert.deepStrictEqual(after.draft.schedule.assignments, run.draft.schedule.assignments, 'the draft is untouched');
  assert.deepStrictEqual(db.schedules, [], 'nothing saved');
  assert.strictEqual(db.meta.rotationCursor, 0);
  assert.deepStrictEqual(db.notifications, []);
}

// ---- a must-off day blocks a move with the rule's reason ----
{
  const { db, run } = started();
  const [mine] = heldBy(run, 'a');
  db.timeOff.push({ id: 'v', userId: 'b', date: mine.date, type: 'vacation' });
  const agent = scriptedAgent({ calls: [handTo(mine, 'b')] });
  await runAgentPass(memory(db), run.id, agent);
  const result = agent.results[0];
  assert.ok(!result.ok && /must-off|vacation/i.test(result.reason) && !/Ben/.test(result.reason), `blocked by id: ${JSON.stringify(result)}`);
  assert.deepStrictEqual(runOf(db).moves, []);
}

// ---- an outside shift blocks a move with the ordinary reason, never naming its type ----
// Ben works an ER night (19:00-07:00) elsewhere: one on the seat's date, one
// the night before another seat (too little rest before an 08:00 start).
{
  const { db, run } = started();
  const [onTheDay, afterTheNight] = heldBy(run, 'a');
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }];
  db.outsideShifts = [
    { id: 'os1', userId: 'b', date: onTheDay.date, outsideShiftTypeId: 'ost-er' },
    { id: 'os2', userId: 'b', date: addDaysLocal(afterTheNight.date, -1), outsideShiftTypeId: 'ost-er' },
  ].filter((o, i, all) => all.findIndex((x) => x.date === o.date) === i); // one a date, if the seats are on consecutive days
  const agent = scriptedAgent({ calls: [handTo(onTheDay, 'b'), handTo(afterTheNight, 'b')] });
  await runAgentPass(memory(db), run.id, agent);
  assert.deepStrictEqual(agent.results.map((r) => !r.ok && r.reason.replace(/^P\d+ /, 'P ')), [
    'P already works a shift that day.',
    'P would have less than 8 hours of rest around that shift.',
  ], 'the agent sees the blocking reasons, by opaque id');
  assert.deepStrictEqual(runOf(db).moves, []);
  assert.deepStrictEqual(runOf(db).rejected.map((m) => m.blockingReason), [
    'Ben already works a shift that day.',
    'Ben would have less than 8 hours of rest around that shift.',
  ], 'the admin reads names, and never the outside shift type');
}

// ---- finish is refused while a never-worse limit is broken; the agent is told which ----
{
  const { db, run } = started();
  const agent = scriptedAgent({ calls: [...heldBy(run, 'a').map((a) => handTo(a, 'b')), { tool: 'finish' }] });
  await runAgentPass(memory(db), run.id, agent);
  const finish = agent.results.at(-1)!;
  assert.ok(!finish.ok && /raises P\d+'s uncovered shortfall/.test(finish.reason), JSON.stringify(finish));
  const preview = agentRunPreview(db, runOf(db));
  assert.strictEqual(preview.status, 'finished');
  assert.strictEqual(preview.canSaveAgentVersion, false, 'only the generator draft can be saved');
  assert.ok(preview.brokenLimits[0].includes("Ann's uncovered shortfall"), 'the admin reads names');
}

// ---- an agent error ends the run as failed and keeps the valid moves ----
{
  const { db, run } = started();
  const [mine] = heldBy(run, 'a');
  const [bens] = heldBy(run, 'b');
  await runAgentPass(memory(db), run.id, scriptedAgent({ calls: [swap(mine, bens)], fail: 'The agent pass timed out after 15 minutes.' }));
  const preview = agentRunPreview(db, runOf(db));
  assert.strictEqual(preview.status, 'failed');
  assert.strictEqual(preview.error, 'The agent pass timed out after 15 minutes.');
  assert.strictEqual(preview.moves.length, 1);
  assert.strictEqual(preview.canSaveAgentVersion, true, 'the moves made still meet the limits');
}

// ---- any other error gives a plain message (its text may carry request details) ----
{
  const { db, run } = started();
  const broken: SchedulingAgent = { run: async () => { throw new Error('sk-ant-secret in a URL'); } };
  const logged = console.error;
  console.error = () => {};
  try { await runAgentPass(memory(db), run.id, broken); } finally { console.error = logged; }
  assert.strictEqual(runOf(db).status, 'failed');
  assert.ok(!runOf(db).error!.includes('sk-ant'));
}

// ---- a run discarded meanwhile stops the agent at its next turn ----
{
  const { db, run } = started();
  const [first, second] = heldBy(run, 'a');
  let turns = 0;
  const agent: SchedulingAgent = {
    async run(session) {
      session.call(handTo(first, 'b'));
      value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
      turns++;
      if (!(await session.endTurn())) return;
      session.call(handTo(second, 'b'));
      turns++;
    },
  };
  await runAgentPass(memory(db), run.id, agent);
  assert.strictEqual(turns, 1);
  assert.deepStrictEqual(db.agentRuns, [], 'nothing written back for a discarded run');
}

// ---- the brief: the draft, the generator's figures, the run's opaque ids, model and limits ----
{
  const { db, run } = started();
  let brief: AgentSession['brief'] | null = null;
  await runAgentPass(memory(db), run.id, { run: async (session) => { brief = session.brief; } });
  const b = brief!;
  assert.deepStrictEqual(b.draft.assignments, run.draft.schedule.assignments);
  assert.deepStrictEqual(b.figures.people.map((p) => p.id), ['admin', 'a', 'b']);
  assert.match(b.ids.of('b'), /^P\d+$/);
  assert.strictEqual(b.ids.toNames(`${b.ids.of('b')} helps`), 'Ben helps');
  assert.strictEqual(b.model, 'claude-opus-5-5');
  assert.deepStrictEqual(b.limits, { moves: 300, turns: 40, minutes: 15 });
}

// ---- checking a move changes nothing and records nothing ----
{
  const { db, run } = started();
  const [mine] = heldBy(run, 'a');
  const [bens] = heldBy(run, 'b');
  const move = (a: Assignment, to: string) => ({ kind: 'reassign' as const, date: a.date, shiftTypeId: a.shiftTypeId, from: { kind: 'person' as const, userId: a.userId }, to: { kind: 'person' as const, userId: to } });
  const agent = scriptedAgent({ calls: [{ tool: 'check', move: move(mine, 'b') }, { tool: 'check', move: move(bens, 'b') }] });
  await runAgentPass(memory(db), run.id, agent);
  assert.deepStrictEqual(agent.results[0], { ok: true });
  assert.ok(!agent.results[1].ok && /already holds/.test(agent.results[1].reason));
  assert.deepStrictEqual(runOf(db).moves, []);
  assert.deepStrictEqual(runOf(db).rejected, []);
  assert.deepStrictEqual(runOf(db).assignments, run.draft.schedule.assignments);
}

// ---- the agent's reasons reach the admin with names; tokens used are recorded ----
{
  const { db, run } = started();
  const [mine] = heldBy(run, 'a');
  const agent: SchedulingAgent = {
    async run(session) {
      const ids = session.brief.ids;
      session.call(handTo(mine, 'b', `${ids.of('b')} is short of shifts`));
      session.addTokens({ input: 10, output: 5, cacheRead: 100, cacheWrite: 20 });
      await session.endTurn();
      session.addTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
    },
  };
  await runAgentPass(memory(db), run.id, agent);
  assert.deepStrictEqual(runOf(db).moves.map((m) => m.reason), ['Ben is short of shifts']);
  assert.deepStrictEqual(runOf(db).tokens, { input: 11, output: 7, cacheRead: 103, cacheWrite: 24 });
}

// ---- the scripted agent can quote a note from its brief in a reason, as e2e needs ----
{
  const db = mkDb();
  db.users.find((u) => u.id === 'b')!.preferenceNote = { text: 'More shifts, please', status: 'passed' };
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people: db.users.map((u) => ({ userId: u.id, ...usualValues(u) })) }, withKey));
  const [mine] = heldBy(run, 'a');
  await runAgentPass(memory(db), run.id, scriptedAgent({ calls: [handTo(mine, 'b', "Ben's note: '{note:b}'; Ann's: '{note:a}'")] }));
  assert.strictEqual(runOf(db).moves[0].reason, "Ben's note: 'More shifts, please'; Ann's: ''");
}

// ---- the scripted agent is test-only ----
assert.throws(() => useScriptedAgent({ calls: [] }, {}), /tests only/);
assert.throws(() => useScriptedAgent({ calls: [] }, { E2E_TESTING: '1', NODE_ENV: 'production' }), /tests only/);

console.log('agentRunner tests passed');
