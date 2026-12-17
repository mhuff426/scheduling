// The agent pass run log (#128): every run is logged when an admin decides it,
// kept with the saved schedule (and deleted with it) or, when nothing was
// saved, on its schedule block. Admins only. The agent is a stub.
// tsx server/agentRunLog.test.ts
import assert from 'assert';
import { runAgentPass, type AgentRunnerDeps } from './agentRunner.js';
import { discardAgentRun, recordAgentProgress, saveAgentVersion, saveGeneratorDraft, startAgentPass } from './agentPass.js';
import { agentRunLogs } from './agentRunLog.js';
import { deleteSchedule } from './schedules.js';
import { project } from './projection.js';
import type { SchedulingAgent } from './agent.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { AgentRun, Db, ShiftType, User } from '../shared/types.js';

// The agent a stored API key allows: a start needs one; these tests drive runs with runAgentPass.
const withKey: SchedulingAgent = { run: async () => {} };

const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 5, ...extra,
});

function mkDb(): Db {
  return {
    users: [mkUser('admin', 'Ada', { roles: ['role-admin'] }), mkUser('boss', 'Bo', { roles: ['role-admin'] }), mkUser('a', 'Ann'), mkUser('b', 'Ben')],
    roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2, cadence },
    timeOff: [], schedules: [], trades: [], notifications: [], awayTime: [], holidays: [],
    meta: { rotationCursor: 0 }, agentRuns: [], agentRunLogs: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const refusalOf = (o: Outcome<unknown>) => (o.ok ? 'ok' : `${o.refusal.reason}: ${o.refusal.message}`);
// Everyone but Bo, the second admin, is on the schedule.
const scheduled = (db: Db) => db.users.filter((u) => u.id !== 'boss').map((u) => ({ userId: u.id, ...usualValues(u) }));
const memory = (db: Db): AgentRunnerDeps => ({ read: async () => structuredClone(db), mutate: async (fn) => fn(db) });
const tokens = { input: 1200, output: 340, cacheRead: 5000, cacheWrite: 800 };

// A stubbed agent: swaps one of Ann's shifts for one of Ben's, tries handing
// Ben one he already holds (rejected), reports its tokens and finishes.
const stubAgent: SchedulingAgent = {
  async run(session) {
    const { assignments } = session.brief.draft;
    const anns = assignments.find((a) => a.userId === 'a')!;
    const bens = assignments.find((a) => a.userId === 'b')!;
    const handToBen = (a: typeof anns, reason: string) => session.call({
      tool: 'reassign', date: a.date, shiftTypeId: a.shiftTypeId, from: { kind: 'person', userId: a.userId }, to: { kind: 'person', userId: 'b' }, reason,
    });
    session.call({ tool: 'swap', first: anns, second: bens, reason: 'Ben asked for more' });
    handToBen(bens, 'Ben again');
    session.addTokens(tokens);
    await session.endTurn();
    session.call({ tool: 'finish' });
  },
};

// A run started (with run instructions) and worked by the stub agent.
async function ranRun(instructions?: string) {
  const db = mkDb();
  const people = scheduled(db);
  const run = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people, model: 'claude-sonnet-5-5', limits: { moves: 50, turns: 10, minutes: 5 } }, withKey));
  if (instructions !== undefined) db.agentRuns![0].runInstructions = instructions;
  await runAgentPass(memory(db), run.id, stubAgent);
  return { db, run: db.agentRuns![0] as AgentRun };
}

// ---- saving the agent version logs everything, kept with the schedule ----
{
  const { db, run } = await ranRun('Keep P1 on days');
  const saved = value(saveAgentVersion(db, as(db, 'boss'), { id: run.id }));
  assert.strictEqual(db.agentRunLogs!.length, 1);
  const log = db.agentRunLogs![0];
  assert.strictEqual(log.runId, run.id);
  assert.strictEqual(log.scheduleId, saved.id, 'kept with the saved schedule');
  assert.strictEqual(log.startDate, '2050-01-15');
  assert.strictEqual(log.endDate, run.endDate);
  assert.strictEqual(log.startedBy, 'admin');
  assert.strictEqual(log.startedAt, run.startedAt);
  assert.strictEqual(log.model, 'claude-sonnet-5-5');
  assert.deepStrictEqual(log.limits, { moves: 50, turns: 10, minutes: 5 });
  assert.strictEqual(log.runInstructions, 'Keep P1 on days');
  assert.deepStrictEqual(log.moves.map((m) => m.reason), ['Ben asked for more']);
  assert.deepStrictEqual(log.rejected.map((m) => [m.reason, m.blockingReason]), [['Ben again', 'Ben already holds that shift.']]);
  assert.strictEqual(log.comparison.draft.openShifts, 0);
  assert.strictEqual(log.comparison.agentVersion.openShifts, 0);
  assert.deepStrictEqual(log.comparison.brokenLimits, []);
  assert.strictEqual(log.outcome, 'saved agent version');
  assert.strictEqual(log.error, null);
  assert.strictEqual(log.decidedBy, 'boss');
  assert.ok(!Number.isNaN(Date.parse(log.decidedAt)));
  assert.deepStrictEqual(log.tokens, tokens);
}

// ---- saving the generator draft logs it with the schedule ----
{
  const { db, run } = await ranRun();
  const saved = value(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id }));
  const [log] = db.agentRunLogs!;
  assert.strictEqual(log.outcome, 'saved draft');
  assert.strictEqual(log.scheduleId, saved.id);
  assert.strictEqual(log.runInstructions, null, 'no run instructions given');
  assert.strictEqual(log.moves.length, 1, 'the moves are logged even though the draft was saved');
  assert.deepStrictEqual(log.tokens, tokens);
}

// ---- discarding logs it on the block, with no schedule ----
{
  const { db, run } = await ranRun();
  value(discardAgentRun(db, as(db, 'boss'), { id: run.id }));
  const [log] = db.agentRunLogs!;
  assert.strictEqual(log.outcome, 'discarded');
  assert.strictEqual(log.scheduleId, null);
  assert.strictEqual(log.startDate, '2050-01-15', 'kept on its block');
  assert.strictEqual(log.decidedBy, 'boss');
}

// ---- a failed run, discarded, is logged as failed with its error ----
{
  const { db, run } = await ranRun();
  db.agentRuns![0].status = 'running';
  recordAgentProgress(db, run.id, { status: 'failed', error: 'The agent pass timed out after 5 minutes.' });
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  const [log] = db.agentRunLogs!;
  assert.strictEqual(log.outcome, 'failed');
  assert.strictEqual(log.error, 'The agent pass timed out after 5 minutes.');
  assert.strictEqual(log.scheduleId, null);
}

// ---- a refused save (stale) logs nothing ----
{
  const { db, run } = await ranRun();
  db.users.push(mkUser('c', 'Cy'));
  assert.match(refusalOf(saveGeneratorDraft(db, as(db, 'admin'), { id: run.id })), /^stale/);
  assert.deepStrictEqual(db.agentRunLogs, []);
}

// ---- admins view a schedule's logs and its block's unsaved ones; employees get nothing ----
{
  const { db, run } = await ranRun();
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  const people = scheduled(db);
  const second = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people }, withKey));
  await runAgentPass(memory(db), second.id, stubAgent);
  const saved = value(saveGeneratorDraft(db, as(db, 'admin'), { id: second.id }));

  const forSchedule = value(agentRunLogs(db, as(db, 'boss'), { scheduleId: saved.id }));
  assert.deepStrictEqual(forSchedule.map((l) => [l.runId, l.outcome]), [[run.id, 'discarded'], [second.id, 'saved draft']],
    "the schedule's own logs and its block's discarded ones, oldest first");
  assert.strictEqual(value(agentRunLogs(db, as(db, 'boss'), {})).length, 2, 'every log');
  assert.strictEqual(refusalOf(agentRunLogs(db, as(db, 'a'), { scheduleId: saved.id })), 'forbidden: Admin access required.');

  const employeeView = project(db, 'a', { kind: 'tab', tab: 'schedule' } as any);
  assert.ok(!('state' in employeeView) || !(employeeView.state as any).agentRunLogs?.length, 'employee tab reads carry no logs');
  const adminState = project(db, 'admin', { kind: 'state' });
  assert.ok('state' in adminState && !(adminState.state as any).agentRunLogs, 'logs are read from their own route, not /api/state');
}

// ---- admins view a block's unsaved runs' logs where no schedule was saved; employees get nothing ----
{
  const { db, run } = await ranRun();
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  const forBlock = value(agentRunLogs(db, as(db, 'boss'), { startDate: '2050-01-15' }));
  assert.deepStrictEqual(forBlock.map((l) => [l.runId, l.outcome]), [[run.id, 'discarded']]);
  assert.deepStrictEqual(value(agentRunLogs(db, as(db, 'boss'), { startDate: '2050-01-29' })), [], 'another block has none');

  const second = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people: scheduled(db) }, withKey));
  value(saveGeneratorDraft(db, as(db, 'admin'), { id: second.id }));
  assert.deepStrictEqual(value(agentRunLogs(db, as(db, 'boss'), { startDate: '2050-01-15' })).map((l) => l.runId), [run.id],
    "a saved run's log is the schedule's, not the block's");
  assert.strictEqual(refusalOf(agentRunLogs(db, as(db, 'a'), { startDate: '2050-01-15' })), 'forbidden: Admin access required.');
}

// ---- deleting a schedule deletes its logs, not its block's unsaved ones ----
{
  const { db, run } = await ranRun();
  value(discardAgentRun(db, as(db, 'admin'), { id: run.id }));
  const people = scheduled(db);
  const second = value(startAgentPass(db, as(db, 'admin'), { blockIndex: 1, shiftTypeIds: ['day'], people }, withKey));
  const saved = value(saveGeneratorDraft(db, as(db, 'admin'), { id: second.id }));
  assert.strictEqual(db.agentRunLogs!.length, 2);
  value(deleteSchedule(db, as(db, 'admin'), { id: saved.id }));
  assert.deepStrictEqual(db.agentRunLogs!.map((l) => l.outcome), ['discarded']);
}

console.log('agentRunLog tests passed');
