// Claude does the agent pass (#124): the tool-use loop, against a stubbed
// client (a real SDK client whose fetch answers as Anthropic would), so no
// network or key is needed.
// tsx server/claudeAgent.test.ts
import assert from 'assert';
import Anthropic from '@anthropic-ai/sdk';
import { claudeAgent } from './claudeAgent.js';
import { runAgentPass, type AgentRunnerDeps } from './agentRunner.js';
import { agentRunPreview, startAgentPass } from './agentPass.js';
import { screenUnscreenedNotes } from './preferenceScreening.js';
import type { CommandContext, Outcome } from './outcome.js';
import { usualValues } from '../shared/settlement.js';
import type { AgentLimits, AgentRun, Db, ShiftType, User } from '../shared/types.js';
import type { SchedulingAgent } from './agent.js';

// The agent a stored API key allows: a start needs one; these tests drive runs with runAgentPass.
const withKey: SchedulingAgent = { run: async () => {} };

const TODAY = '2050-01-03';
const cadence = { anchorDate: '2050-01-01', lengthUnit: 'weeks' as const, lengthValue: 2 };
const day: ShiftType = { id: 'day', name: 'Day', startTime: '08:00', endTime: '16:00', frequency: 'daily', dayOfWeek: null, staffRequired: 1, standby: false, color: '#888888' };
const mkUser = (id: string, name: string, extra: Record<string, any> = {}): User => ({
  id, name, roles: ['role-employee'], vacationDays: 10, color: '#888', requiredShifts: 3, ...extra,
});

// Names, away labels and memos that must never reach Anthropic.
const SECRETS = ['Annabel', 'Benedikt', 'Adelaide', 'Jury duty', 'Court summons', 'u-annabel', 'u-benedikt', 'u-admin'];

// Annabel and Benedikt each owe 10 shifts, more than the 14 seats leave
// them, so either may take a seat from the other (ADR 0012).
function mkDb(): Db {
  return {
    users: [
      mkUser('u-admin', 'Adelaide', { roles: ['role-admin'] }),
      mkUser('u-annabel', 'Annabel', { requiredShifts: 10, overnightPreference: 0, preferenceNote: { text: 'Mornings please', status: 'passed' } }),
      mkUser('u-benedikt', 'Benedikt', { requiredShifts: 10 }),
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

function started(limits?: Partial<AgentLimits>, { db = mkDb(), runInstructions }: { db?: Db; runInstructions?: string } = {}) {
  const people = db.users.filter((u) => u.id !== 'u-admin').map((u) => ({ userId: u.id, ...usualValues(u) }));
  const run = value(startAgentPass(db, as(db, 'u-admin'), {
    blockIndex: 1, shiftTypeIds: ['day'], people, ...(limits ? { limits: { moves: 300, turns: 40, minutes: 15, ...limits } } : {}),
    ...(runInstructions !== undefined ? { runInstructions } : {}),
  }, withKey));
  return { db, run };
}
const runOf = (db: Db): AgentRun => db.agentRuns![0];

// ---- the stub ----

type Body = Anthropic.Beta.MessageCreateParams & { messages: Anthropic.Beta.BetaMessageParam[] };
interface Brief {
  people: { id: string }[];
  notes: { person: string; note: string }[];
  runInstructions: string;
  draft: { assignments: { date: string; shiftTypeId: string; person: string }[]; openShifts: unknown[] };
}
type Reply = Partial<Anthropic.Message> | { status: number; error: { type: string; message: string } };

/** A client whose every request is recorded, answered by `answer(body, n)`. */
function stub(answer: (body: Body, n: number, brief: Brief) => Reply) {
  const bodies: Body[] = [];
  const headers: Headers[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    bodies.push(body);
    headers.push(new Headers(init.headers));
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
  return { client, bodies, headers };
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
// A swap keeps everyone's count, so it keeps the never-worse limits.
const swapWith = (first: Brief['draft']['assignments'][number], second: Brief['draft']['assignments'][number], reason = 'evens out runs') =>
  use('swap_assignments', { first, second, reason });
// p's `i`th shift swapped for the other person's `i`th.
const swapNth = (brief: Brief, p: string, i = 0) => {
  const theirs = (who: string) => brief.draft.assignments.filter((a) => a.person === who)[i];
  return swapWith(theirs(p), theirs(others(brief, p)[0]));
};

// ---- moves are applied, a refused move is fed back with its reason, finish ends the run ----
{
  const { db, run } = started();
  const { client, bodies } = stub((body, n, brief) => {
    const p = brief.people[0].id;
    const mine = firstOf(brief, p);
    if (n === 0) return turn(swapNth(brief, p), handOver({ ...mine, person: others(brief, p)[0] }, others(brief, p)[0], 'again'));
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
  const run = value(startAgentPass(db, as(db, 'u-admin'), { blockIndex: 1, shiftTypeIds: ['day'], people, model: 'claude-sonnet-5-5' }, withKey));
  const { client, bodies, headers } = stub(() => turn(use('finish', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const [body] = bodies;
  assert.strictEqual(body.model, 'claude-sonnet-5-5');
  // Exactly the model the admin chose (and the log records): no server-side fallback to another.
  assert.strictEqual((body as any).fallbacks, undefined, 'no fallback models');
  assert.ok(!/fallback/.test(headers[0].get('anthropic-beta') ?? ''), 'no fallback beta');
  const system = JSON.stringify(body.system);
  assert.ok(system.includes('agent pass') && system.includes('never-worse'), 'the skill is the system prompt');
  assert.ok(/Honour preference notes where you can, never as guarantees/.test(system), 'goal 8: notes');
  assert.ok(/1\. Must-off days and the never-worse limits[\s\S]*2\. The run instructions[\s\S]*3\. Preferred-off days[\s\S]*4\. Overnight targets[\s\S]*5\. Preference notes/.test(JSON.parse(system)[0].text),
    'the ranking when things conflict');
  const skill = JSON.parse(system)[0].text as string;
  assert.ok(/`busy`/.test(skill), 'the brief field for outside shifts is explained');
  assert.ok(/outside shifts? and away days[^.]*hard rules?[^.]*no (?:preference )?note or run instruction/i.test(skill),
    'outside shifts and away days are hard rules no note or run instruction can loosen');
  assert.ok(/checked by the app[^.]*\([^)]*outside shifts[^)]*\)/.test(skill), 'outside shifts are among the rules checked on every move');
  // Required shifts are the one limit on how many shifts someone holds (ADR 0012).
  assert.ok(/no one goes above their required shifts/i.test(skill), 'goal 1: no one above their required shifts');
  assert.ok(!/maximum/i.test(skill), 'no shift maximum anywhere in the skill');
  assert.deepStrictEqual(body.tools!.map((t: any) => t.name).sort(), ['check_move', 'finish', 'read_metrics', 'reassign_seat', 'swap_assignments']);
  assert.notStrictEqual((body as any).tool_choice?.type, 'any', 'no forced tool use');
}

// ---- privacy: no request carries a name, a user id, an away label or memo, or an outside shift type ----
{
  const db = mkDb();
  db.outsideShiftTypes = [{ id: 'ost-er', name: 'ER Night', startTime: '19:00', endTime: '07:00', allowedRoles: [] }];
  db.outsideShifts = [{ id: 'os-1', userId: 'u-benedikt', date: '2050-01-21', outsideShiftTypeId: 'ost-er' }];
  const { run } = started(undefined, { db });
  const { client, bodies } = stub((_b, n, brief) => {
    const p = brief.people[0].id;
    if (n === 0) return turn(handOver(firstOf(brief, p), others(brief, p)[0]), use('check_move', { kind: 'reassign', date: '2050-01-15', shiftTypeId: 'day', from: 'open', to: p }));
    if (n === 1) return turn(use('read_metrics', {}));
    return turn(use('finish', {}));
  });
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  assert.ok(bodies.length >= 3);
  const sent = JSON.stringify(bodies);
  for (const secret of [...SECRETS, 'ER Night', 'ost-er', 'os-1']) assert.ok(!sent.includes(secret), `no request contains ${secret}`);
  assert.ok(sent.includes('Mornings please'), "a passed note is sent, as its writer's opaque id's");
  const brief = briefOf(bodies[0]);
  assert.ok(brief.people.every((p) => /^P\d+$/.test(p.id)), 'people by opaque id');
  const busy = (brief.people as { id: string; busy: unknown[] }[]).filter((p) => p.busy.length);
  assert.deepStrictEqual(busy.map((p) => p.busy), [[{ date: '2050-01-21', start: '19:00', end: '07:00' }]], "the outside shift as busy times, by its worker's opaque id");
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
    return turn(swapNth(brief, p, 0), swapNth(brief, p, 1));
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
    return n === 0 ? turn(swapNth(brief, p)) : turn(use('read_metrics', {}));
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
    if (n === 0) return turn(swapNth(brief, p));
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

// ---- notes: only those that may reach the agent are sent, by opaque id ----
{
  const db = mkDb();
  db.users.push(
    mkUser('u-cleared', 'Cordelia', { preferenceNote: { text: 'Cleared: late starts', status: 'flagged', flag: 'rules-out', reason: 'r', review: 'cleared' } }),
    mkUser('u-upheld', 'Dorothea', { preferenceNote: { text: 'Upheld: never weekends', status: 'flagged', flag: 'rules-out', reason: 'r', review: 'upheld' } }),
    mkUser('u-flagged', 'Evangeline', { preferenceNote: { text: 'Flagged: no Mondays', status: 'flagged', flag: 'rules-out', reason: 'r' } }),
    mkUser('u-unscreened', 'Florentine', { preferenceNote: { text: 'Unscreened: Fridays free', status: 'unscreened' } }),
  );
  const { run } = started(undefined, { db });
  const { client, bodies } = stub(() => turn(use('finish', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const brief = briefOf(bodies[0]);
  const ids = brief.people.map((p) => p.id);
  assert.deepStrictEqual(brief.notes.map((n) => n.note).sort(), ['Cleared: late starts', 'Mornings please'], 'passed and cleared notes only');
  assert.ok(brief.notes.every((n) => ids.includes(n.person)), 'keyed by opaque id');
  const sent = JSON.stringify(bodies);
  for (const never of ['Upheld: never weekends', 'Flagged: no Mondays', 'Unscreened: Fridays free', 'u-cleared', 'Cordelia'])
    assert.ok(!sent.includes(never), `${never} is never sent`);
}

// ---- unscreened notes are screened before the agent starts; what passes is sent ----
{
  const db = mkDb();
  db.users.push(
    mkUser('u-ok', 'Gwendolyn', { preferenceNote: { text: 'Evenings suit me', status: 'unscreened' } }),
    mkUser('u-bad', 'Hildegard', { preferenceNote: { text: 'Never put me with P1', status: 'unscreened' } }),
  );
  const { run } = started(undefined, { db });
  const screened: string[] = [];
  const deps: AgentRunnerDeps = {
    ...memory(db),
    screenNotes: () => screenUnscreenedNotes({
      read: async () => structuredClone(db), mutate: async (fn) => fn(db),
      screener: async () => async (text) => {
        screened.push(text);
        return text.startsWith('Never') ? { status: 'flagged', flag: 'other-people', reason: 'names someone' } : { status: 'passed' };
      },
    }),
  };
  const { client, bodies } = stub(() => turn(use('finish', {})));
  await runAgentPass(deps, run.id, claudeAgent(client));
  assert.deepStrictEqual(screened.sort(), ['Evenings suit me', 'Never put me with P1']);
  assert.strictEqual(db.users.find((u) => u.id === 'u-ok')!.preferenceNote!.status, 'passed');
  const notes = briefOf(bodies[0]).notes.map((n) => n.note).sort();
  assert.deepStrictEqual(notes, ['Evenings suit me', 'Mornings please'], 'the newly passed note is sent, the flagged one is not');

  // Screening that fails leaves the note unscreened, and the run goes on without it.
  const other = mkDb();
  other.users.push(mkUser('u-ok', 'Gwendolyn', { preferenceNote: { text: 'Evenings suit me', status: 'unscreened' } }));
  const second = started(undefined, { db: other });
  const failing = stub(() => turn(use('finish', {})));
  await runAgentPass({ ...memory(other), screenNotes: async () => { throw new Error('down'); } }, second.run.id, claudeAgent(failing.client));
  assert.strictEqual(runOf(other).status, 'finished');
  assert.deepStrictEqual(briefOf(failing.bodies[0]).notes.map((n) => n.note), ['Mornings please']);
}

// ---- run instructions: names swapped for opaque ids; unmatched names sent as written, and warned ----
{
  const { db, run } = started(undefined, { runInstructions: 'Give Annabel the 16th off. Keep Benedikt on days, and Zebulon too.' });
  const { client, bodies } = stub(() => turn(use('finish', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  const brief = briefOf(bodies[0]);
  const sent = JSON.stringify(bodies);
  assert.ok(!sent.includes('Annabel') && !sent.includes('Benedikt'), 'no name is sent');
  assert.match(brief.runInstructions, /^Give P\d+ the 16th off\. Keep P\d+ on days, and Zebulon too\.$/);
  for (const id of brief.runInstructions.match(/P\d+/g)!) assert.ok(brief.people.some((p) => p.id === id), `${id} is someone in the brief`);
  assert.strictEqual(runOf(db).runInstructions, 'Give Annabel the 16th off. Keep Benedikt on days, and Zebulon too.', 'the run keeps them as written');
  assert.deepStrictEqual(agentRunPreview(db, runOf(db)).instructionWarnings, ["Couldn't match a name: 'Zebulon'"]);
}

// ---- no run instructions: none are sent ----
{
  const { db, run } = started();
  const { client, bodies } = stub(() => turn(use('finish', {})));
  await runAgentPass(memory(db), run.id, claudeAgent(client));
  assert.strictEqual(briefOf(bodies[0]).runInstructions, '');
}

console.log('claudeAgent tests passed');
