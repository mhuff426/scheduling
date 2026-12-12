// Claude does the agent pass (#124): the tool-use loop, against a stubbed
// client (a real SDK client whose fetch answers as Anthropic would), so no
// network or key is needed.
// tsx server/claudeAgent.test.ts
import assert from 'assert';
import Anthropic from '@anthropic-ai/sdk';
import { claudeAgent } from './claudeAgent.js';
import { runAgentPass, type AgentRunnerDeps } from './agentRunner.js';
import { agentRunPreview, startAgentPass } from './agentPass.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { AgentLimits, AgentRun, Db, ShiftType, User } from '../shared/types.js';

const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 3, ...extra,
});

// Names, away labels and memos that must never reach Anthropic.
const SECRETS = ['Annabel', 'Benedikt', 'Adelaide', 'Jury duty', 'Court summons', 'u-annabel', 'u-benedikt', 'u-admin'];

function mkDb(): Db {
  return {
    users: [
      mkUser('u-admin', 'Adelaide', { roles: ['role-admin'] }),
      mkUser('u-annabel', 'Annabel', { overnightPreference: 0, preferenceNote: { text: 'Mornings please', status: 'passed' } }),
      mkUser('u-benedikt', 'Benedikt'),
    ],
    roles: [], shiftTypes: [day], settings: { maxVacationPerDay: 2, cadence },
    timeOff: [{ id: 't', userId: 'u-annabel', date: '2050-01-16', type: 'preferred' }],
    schedules: [], trades: [], notifications: [], holidays: [],
    awayTime: [{ id: 'aw', userId: 'u-benedikt', start: '2050-01-27', end: '2050-01-28', label: 'Jury duty', memo: 'Court summons' }],
    meta: { rotationCursor: 0 }, agentRuns: [],
  };
}
const as = (db: Db, uid: string): CommandContext => ({ actor: db.users.find((u) => u.id === uid)!, today: TODAY });
function value<T>(o: Outcome<T>): T {
  if (!o.ok) assert.fail(`unexpected refusal: ${o.refusal.reason}: ${o.refusal.message}`);
  return o.value;
}
const memory = (db: Db): AgentRunnerDeps => ({ read: async () => structuredClone(db), mutate: async (fn) => fn(db) });

function started(limits?: Partial<AgentLimits>) {
  const db = mkDb();
  const people = db.users.filter((u) => u.id !== 'u-admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'u-admin'), {
    blockIndex: 1, shiftTypeIds: ['day'], people, ...(limits ? { limits: { moves: 300, turns: 40, minutes: 15, ...limits } } : {}),
  }));
  return { db, run };
}
const runOf = (db: Db): AgentRun => db.agentRuns![0];

// ---- the stub ----

type Body = Anthropic.Beta.MessageCreateParams & { messages: Anthropic.Beta.BetaMessageParam[] };
interface Brief {
  people: { id: string }[];
  draft: { assignments: { date: string; shiftTypeId: string; person: string }[]; openShifts: unknown[] };
}
type Reply = Partial<Anthropic.Message> | { status: number; error: { type: string; message: string } };

/** A client whose every request is recorded, answered by `answer(body, n)`. */
function stub(answer: (body: Body, n: number, brief: Brief) => Reply) {
  const bodies: Body[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    bodies.push(body);
    const reply = answer(body, bodies.length - 1, briefOf(bodies[0]));
    if ('status' in reply && typeof reply.status === 'number')
      return new Response(JSON.stringify({ type: 'error', error: (reply as any).error }), { status: reply.status, headers: { 'content-type': 'application/json' } });
    const message = {
      id: `msg_${bodies.length}`, type: 'message', role: 'assistant', model: body.model, stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
      content: [], ...reply,
    };
    return new Response(JSON.stringify(message), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof globalThis.fetch;
  const client = new Anthropic({ apiKey: 'sk-test', baseURL: 'http://stub.invalid', fetch, maxRetries: 0 });
  return { client, bodies };
}

function briefOf(body: Body): Brief {
  const first = body.messages[0].content;
  const text = typeof first === 'string' ? first : (first!.find((b) => b.type === 'text') as { text: string }).text;
  const json = /<brief>\n?([\s\S]*?)\n?<\/brief>/.exec(text);
  assert.ok(json, 'the brief is in <brief> tags');
  return JSON.parse(json![1]);
}

let toolN = 0;
const use = (name: string, input: unknown) => ({ type: 'tool_use', id: `toolu_${++toolN}`, name, input });
const turn = (...content: unknown[]) => ({ content, stop_reason: 'tool_use' as const }) as Partial<Anthropic.Message>;

// The tool results the agent sent back in request `n` (the user turn after request n-1).
function resultsIn(body: Body) {
  const last = body.messages.at(-1)!;
  assert.strictEqual(last.role, 'user');
  return (last.content as any[]).filter((b) => b.type === 'tool_result')
    .map((b) => ({ isError: !!b.is_error, text: typeof b.content === 'string' ? b.content : b.content.map((c: any) => c.text).join('') }));
}

// Moves from the brief, in the stub's terms (opaque ids only).
const firstOf = (brief: Brief, person: string) => brief.draft.assignments.find((a) => a.person === person)!;
const others = (brief: Brief, person: string) => brief.people.map((p) => p.id).filter((id) => id !== person);
const handOver = (a: { date: string; shiftTypeId: string; person: string }, to: string, reason = 'evens out shifts') =>
  use('reassign_seat', { date: a.date, shiftTypeId: a.shiftTypeId, from: a.person, to, reason });

// ---- moves are applied, a refused move is fed back with its reason, finish ends the run ----
{
  const { db, run } = started();
  const { client, bodies } = stub((body, n, brief) => {
    const p = brief.people[0].id;
    const mine = firstOf(brief, p);
    if (n === 0) return turn(handOver(mine, others(brief, p)[0]), handOver({ ...mine, person: others(brief, p)[0] }, others(brief, p)[0], 'again'));
    if (n === 1) return turn(use('read_metrics', {}), use('finish', {}));
    return turn();
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));

  const after = runOf(db);
  assert.strictEqual(after.status, 'finished', after.error ?? '');
  assert.strictEqual(after.error, null);
  assert.strictEqual(after.moves.length, 1, 'the allowed move is on the agent version');
  assert.strictEqual(after.rejected.length, 1);
  assert.strictEqual(bodies.length, 2, 'finish ends the loop');

  const [moved, refused] = resultsIn(bodies[1]);
  assert.strictEqual(moved.isError, false);
  assert.strictEqual(refused.isError, true);
  assert.match(refused.text, /^P\d+ already holds that shift\./, 'the blocking reason goes back, by opaque id');
  assert.deepStrictEqual(db.schedules, [], 'nothing saved');
  assert.deepStrictEqual(after.tokens, { input: 200, output: 40, cacheRead: 100, cacheWrite: 20 }, 'tokens used, summed over requests');
}

// ---- the requests: the model chosen, the skill as the system prompt, the tools ----
{
  const db = mkDb();
  const people = db.users.filter((u) => u.id !== 'u-admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'u-admin'), { blockIndex: 1, shiftTypeIds: ['day'], people, model: 'claude-sonnet-5-5' }));
  const { client, bodies } = stub(() => turn(use('finish', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const [body] = bodies;
  assert.strictEqual(body.model, 'claude-sonnet-5-5');
  const system = JSON.stringify(body.system);
  assert.ok(system.includes('agent pass') && system.includes('never-worse'), 'the skill is the system prompt');
  assert.deepStrictEqual(body.tools!.map((t: any) => t.name).sort(), ['check_move', 'finish', 'read_metrics', 'reassign_seat', 'swap_assignments']);
  assert.notStrictEqual((body as any).tool_choice?.type, 'any', 'no forced tool use');
}

// ---- privacy: no request carries a name, a user id, an away label or memo ----
{
  const { db, run } = started();
  const { client, bodies } = stub((_b, n, brief) => {
    const p = brief.people[0].id;
    if (n === 0) return turn(handOver(firstOf(brief, p), others(brief, p)[0]), use('check_move', { kind: 'reassign', date: '2050-01-15', shiftTypeId: 'day', from: 'open', to: p }));
    if (n === 1) return turn(use('read_metrics', {}));
    return turn(use('finish', {}));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  assert.ok(bodies.length >= 3);
  const sent = JSON.stringify(bodies);
  for (const secret of SECRETS) assert.ok(!sent.includes(secret), `no request contains ${secret}`);
  assert.ok(!sent.includes('Mornings please'), 'notes are not sent yet (#125)');
  const brief = briefOf(bodies[0]);
  assert.ok(brief.people.every((p) => /^P\d+$/.test(p.id)), 'people by opaque id');
  assert.ok(brief.draft.assignments.every((a) => /^P\d+$/.test(a.person)));
}

// ---- an unknown person id is refused without a move ----
{
  const { db, run } = started();
  const { client, bodies } = stub((_b, n, brief) => {
    if (n === 0) return turn(handOver(firstOf(brief, brief.people[0].id), 'u-benedikt'));
    return turn(use('finish', {}));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const [r] = resultsIn(bodies[1]);
  assert.ok(r.isError && /unknown person/i.test(r.text), r.text);
  assert.ok(!r.text.includes('Benedikt'));
  assert.deepStrictEqual(runOf(db).moves, []);
  assert.deepStrictEqual(runOf(db).rejected, []);
}

// ---- a failed final comparison goes back for more turns; out of turns, only the draft can be saved ----
{
  const { db, run } = started({ turns: 3 });
  const { client, bodies } = stub((_b, n, brief) => {
    const p = brief.people[0].id;
    // Hand all of p's shifts to the other person: p's uncovered shortfall rises.
    if (n === 0) return turn(...brief.draft.assignments.filter((a) => a.person === p).map((a) => handOver(a, others(brief, p)[0])), use('finish', {}));
    return turn(use('finish', {}));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const finish = resultsIn(bodies[1]).at(-1)!;
  assert.ok(finish.isError && /uncovered shortfall/.test(finish.text), finish.text);
  assert.ok(!/Annabel|Benedikt/.test(finish.text));
  assert.strictEqual(bodies.length, 3, 'the agent got its remaining turns');
  const after = runOf(db);
  assert.strictEqual(after.status, 'failed');
  assert.match(after.error!, /used all 3 of its turns/);
  assert.strictEqual(agentRunPreview(db, after).canSaveAgentVersion, false, 'only the generator draft can be saved');
}

// ---- the move limit: reaching it stops the run, the moves made are kept ----
{
  const { db, run } = started({ moves: 1 });
  const { client, bodies } = stub((_b, _n, brief) => {
    const p = brief.people[0].id;
    const [one, two] = brief.draft.assignments.filter((a) => a.person === p);
    return turn(handOver(one, others(brief, p)[0]), handOver(two, others(brief, p)[0]));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const after = runOf(db);
  assert.strictEqual(bodies.length, 1);
  assert.strictEqual(after.status, 'failed');
  assert.match(after.error!, /limit of 1 move/);
  assert.strictEqual(after.moves.length, 1, 'the move made is kept');
  assert.strictEqual(agentRunPreview(db, after).canSaveAgentVersion, true, 'it still meets the limits');
}

// ---- the turn limit ----
{
  const { db, run } = started({ turns: 2 });
  const { client, bodies } = stub(() => turn(use('read_metrics', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  assert.strictEqual(bodies.length, 2);
  assert.strictEqual(runOf(db).status, 'failed');
  assert.match(runOf(db).error!, /used all 2 of its turns/);
}

// ---- the time limit: the run stops once its minutes are up, keeping its moves ----
{
  const { db, run } = started({ minutes: 1 });
  let clock = 0;
  const { client, bodies } = stub((_b, n, brief) => {
    clock += 45_000; // each request takes 45 seconds
    const p = brief.people[0].id;
    return n === 0 ? turn(handOver(firstOf(brief, p), others(brief, p)[0])) : turn(use('read_metrics', {}));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client, { now: () => clock }));
  assert.strictEqual(bodies.length, 2, 'no request starts after the time is up');
  const after = runOf(db);
  assert.strictEqual(after.status, 'failed');
  assert.match(after.error!, /timed out after 1 minute/);
  assert.strictEqual(after.moves.length, 1);
  assert.strictEqual(agentRunPreview(db, after).canSaveAgentVersion, true);
}

// ---- an API error stops the run with a plain message; the moves made are kept ----
{
  const { db, run } = started();
  const { client } = stub((_b, n, brief) => {
    const p = brief.people[0].id;
    if (n === 0) return turn(handOver(firstOf(brief, p), others(brief, p)[0]));
    return { status: 529, error: { type: 'overloaded_error', message: 'Overloaded' } };
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const after = runOf(db);
  assert.strictEqual(after.status, 'failed');
  assert.match(after.error!, /Anthropic/);
  assert.match(after.error!, /generator draft can still be saved/);
  assert.strictEqual(after.moves.length, 1);
  assert.strictEqual(agentRunPreview(db, after).canSaveAgentVersion, true);
}

// ---- unreachable, and a refusal, end the run too ----
{
  const { db, run } = started();
  const fetch = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof globalThis.fetch;
  await runAgentPass(memory(db), run.id, claudeAgent(new Anthropic({ apiKey: 'sk-test', baseURL: 'http://stub.invalid', fetch, maxRetries: 0 })));
  assert.match(runOf(db).error!, /Couldn't reach Anthropic/);

  const other = started();
  const { client } = stub(() => ({ content: [], stop_reason: 'refusal' }) as Partial<Anthropic.Message>);
  await runAgentPass(memory(other.db), other.run.id, claudeAgent(client));
  assert.strictEqual(runOf(other.db).status, 'failed');
  assert.match(runOf(other.db).error!, /declined/);
}

// ---- a reply with no tool call gets a nudge, not the end ----
{
  const { db, run } = started();
  const { client, bodies } = stub((_b, n) => (n === 0
    ? { content: [{ type: 'text', text: 'Thinking it over.', citations: null }], stop_reason: 'end_turn' } as Partial<Anthropic.Message>
    : turn(use('finish', {}))));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  assert.strictEqual(bodies.length, 2);
  assert.match(JSON.stringify(bodies[1].messages.at(-1)), /finish/);
  assert.strictEqual(runOf(db).status, 'finished');
}

console.log('claudeAgent tests passed');
