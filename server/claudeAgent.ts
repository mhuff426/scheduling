// The Claude agent (#124): the agent pass as a plain tool-use loop on the
// shared Claude client (./claude.ts), implementing SchedulingAgent
// (./agent.ts) as the scripted agent does. The skill
// (./agent/skills/rework-schedule.md) is the system prompt; the brief is the
// generator draft, the generator's figures, the notes that may reach the
// agent and the run instructions, with people as the run's opaque ids, and
// nothing else about them (ADR 0007). Every tool call goes
// through the session, which checks moves with the generator's rules; this
// module only translates between Claude's tool calls and the session's, and
// keeps the run's limits (moves, turns, minutes).
import { readFileSync } from 'fs';
import Anthropic from '@anthropic-ai/sdk';
import { AgentStopped, tokenUsage, type AgentSession, type AgentToolCall, type AgentToolResult, type SchedulingAgent } from './agent.js';
import { UNREACHABLE } from './claude.js';
import type { Assignment, DraftMove, SeatHolder, TokenUsage } from '../shared/types.js';

/** The agent pass skill: the system prompt, kept in the repo beside the screening skill. */
export const AGENT_SKILL = readFileSync(new URL('./agent/skills/rework-schedule.md', import.meta.url), 'utf8');

export interface ClaudeAgentOptions {
  /** The clock the minutes limit is kept by (tests pass a fake one). */
  now?: () => number;
}

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

const MAX_TOKENS = 16000;
const DRAFT_SAVE = 'The generator draft can still be saved.';
const NUDGE = 'Use the tools to make moves, and call finish when you are done.';

// ---------------------------------------------------------------------------
// The tools Claude sees
// ---------------------------------------------------------------------------

const person = { type: 'string', description: 'A person by opaque id, such as P42.' };
const date = { type: 'string', description: 'YYYY-MM-DD' };
const shiftTypeId = { type: 'string', description: 'A shift type id from the brief.' };
const reason = { type: 'string', description: 'Which goal the move serves and for whom, by opaque id. The admin reads it.' };
const assignment = {
  type: 'object',
  properties: { date, shiftTypeId, person },
  required: ['date', 'shiftTypeId', 'person'],
};
const reassignProps = {
  date, shiftTypeId,
  from: { type: 'string', description: 'The person holding the seat, or "open" for an open shift.' },
  to: person,
};
const swapProps = { first: assignment, second: assignment };

export const AGENT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'reassign_seat',
    description: 'Give one seat (a date and shift type) to a person, from the person holding it or from an open shift. Refused with a blocking reason if it breaks a rule.',
    input_schema: { type: 'object', properties: { ...reassignProps, reason }, required: ['date', 'shiftTypeId', 'from', 'to', 'reason'] },
  },
  {
    name: 'swap_assignments',
    description: 'Two people trade the assignments they hold. Refused with a blocking reason if it breaks a rule.',
    input_schema: { type: 'object', properties: { ...swapProps, reason }, required: ['first', 'second', 'reason'] },
  },
  {
    name: 'check_move',
    description: 'Ask whether a reassign or swap would be allowed, without making it. Give kind "reassign" with date, shiftTypeId, from and to, or kind "swap" with first and second.',
    input_schema: {
      type: 'object',
      properties: { kind: { type: 'string', enum: ['reassign', 'swap'] }, ...reassignProps, ...swapProps },
      required: ['kind'],
    },
  },
  {
    name: 'read_metrics',
    description: 'How the agent version compares with the generator draft so far, and which never-worse limits it breaks.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'finish',
    description: 'Say you are done. Refused, with the broken limits, while the agent version breaks a never-worse limit.',
    input_schema: { type: 'object', properties: {} },
  },
];

// ---------------------------------------------------------------------------
// The agent
// ---------------------------------------------------------------------------

/** The Claude agent on `client` (the stored key's). The model and limits come from the run's brief. */
export function claudeAgent(client: Anthropic, { now = Date.now }: ClaudeAgentOptions = {}): SchedulingAgent {
  return {
    async run(session: AgentSession) {
      const { model, limits } = session.brief;
      const deadline = now() + limits.minutes * 60_000;
      const timedOut = () => new AgentStopped(
        `The agent pass timed out after ${plural(limits.minutes, 'minute')}. ${DRAFT_SAVE}`);
      const messages: MessageParam[] = [{ role: 'user', content: briefMessage(session) }];
      let moves = 0;

      for (let turn = 1; ; turn++) {
        if (turn > limits.turns)
          throw new AgentStopped(`The agent pass used all ${limits.turns} of its turns without finishing. ${DRAFT_SAVE}`);
        if (now() >= deadline) throw timedOut();

        const reply = await request(client, model, messages, deadline - now(), timedOut);
        session.addTokens(tokensOf(reply));
        if (reply.stop_reason === 'refusal')
          throw new AgentStopped(`Claude declined to continue the agent pass. ${DRAFT_SAVE}`);
        messages.push({ role: 'assistant', content: reply.content });

        const uses = reply.content.filter((b): b is ToolUse => b.type === 'tool_use');
        if (!uses.length) {
          messages.push({ role: 'user', content: NUDGE });
          if (!(await session.endTurn())) return;
          continue;
        }

        const results: ToolResult[] = [];
        for (const use of uses) {
          if (session.finished) {
            results.push(toolResult(use, { ok: false, reason: 'You already finished.' }));
            continue;
          }
          const call = toCall(session, use);
          if ('error' in call) {
            results.push(toolResult(use, { ok: false, reason: call.error }));
            continue;
          }
          if (call.tool === 'reassign' || call.tool === 'swap') {
            if (moves >= limits.moves)
              throw new AgentStopped(`The agent pass reached its limit of ${plural(limits.moves, 'move')}. ${DRAFT_SAVE}`);
            moves++;
          }
          results.push(toolResult(use, session.call(call)));
        }
        if (session.finished) return;
        messages.push({ role: 'user', content: [...results, { type: 'text', text: budgetLeft(limits, turn, moves, deadline - now()) }] });
        if (!(await session.endTurn())) return;
      }
    },
  };
}

// One request: the skill (cached) and the conversation so far, aborted when
// the run's time is up. API errors stop the run with words for the admin.
async function request(
  client: Anthropic, model: string, messages: MessageParam[], msLeft: number, timedOut: () => AgentStopped,
): Promise<Message> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), Math.max(0, msLeft));
  timer.unref?.();
  try {
    return await client.beta.messages.create({
      model,
      max_tokens: MAX_TOKENS,
      system: [{ type: 'text', text: AGENT_SKILL, cache_control: { type: 'ephemeral' } }],
      tools: AGENT_TOOLS,
      messages,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
      // Cache the conversation so far: each turn re-sends it.
      cache_control: { type: 'ephemeral' },
      // No server-side fallback: the run uses exactly the admin's chosen model, as logged.
    }, { signal: abort.signal });
  } catch (err) {
    if (err instanceof Anthropic.APIUserAbortError) throw timedOut();
    throw new AgentStopped(`${apiTrouble(err)} ${DRAFT_SAVE}`);
  } finally {
    clearTimeout(timer);
  }
}

// Why a request failed, in words for the admin. Only the error's kind and
// status are used: its message may carry request details.
function apiTrouble(err: unknown): string {
  if (err instanceof Anthropic.APIConnectionError) return UNREACHABLE.replace(' — try again.', ' during the agent pass.');
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError)
    return "Anthropic didn't accept the stored key during the agent pass. Check it on the Admin screen.";
  if (err instanceof Anthropic.RateLimitError) return "Anthropic's rate limit stopped the agent pass.";
  if (err instanceof Anthropic.APIError) {
    if (err.status === 402 || err.type === 'billing_error' || /credit balance/i.test(err.message))
      return 'The stored Anthropic key ran out of credits during the agent pass.';
    return `Anthropic returned an error${err.status ? ` (${err.status})` : ''} during the agent pass.`;
  }
  throw err; // not Anthropic's answer: a bug, reported by the runner as unexpected
}

// Where Anthropic reports each kind of token in a reply's usage.
const USAGE_FIELDS = {
  input: 'input_tokens', output: 'output_tokens',
  cacheRead: 'cache_read_input_tokens', cacheWrite: 'cache_creation_input_tokens',
} as const satisfies Record<keyof TokenUsage, keyof Message['usage']>;

const tokensOf = (reply: Message): TokenUsage => tokenUsage((k) => reply.usage[USAGE_FIELDS[k]] ?? 0);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function budgetLeft(limits: { moves: number; turns: number }, turn: number, moves: number, msLeft: number): string {
  const minutes = Math.max(0, Math.floor(msLeft / 60_000));
  return `Left: ${plural(limits.turns - turn, 'turn')}, ${plural(limits.moves - moves, 'move')}, about ${plural(minutes, 'minute')}.`;
}

// ---------------------------------------------------------------------------
// The brief, in opaque ids
// ---------------------------------------------------------------------------

// The first message: the brief as JSON, every person by the run's opaque id.
// Built field by field so nothing else about a person can slip in.
function briefMessage(session: AgentSession): string {
  const { draft, figures, ids, limits, notes, runInstructions } = session.brief;
  const brief = {
    block: figures.block,
    shiftTypes: figures.shiftTypes,
    holidays: figures.holidays,
    contractorShifts: figures.contractorShifts,
    people: figures.people.map((p) => ({ ...p, id: ids.of(p.id) })),
    draft: {
      assignments: draft.assignments.map((a) => ({ date: a.date, shiftTypeId: a.shiftTypeId, person: ids.of(a.userId) })),
      openShifts: draft.unfilled.map((s) => ({ date: s.date, shiftTypeId: s.shiftTypeId })),
    },
    // Wishes in people's own words, already screened (ADR 0007).
    notes: notes.map((n) => ({ person: ids.of(n.userId), note: n.text })),
    // The admin's guidance for this run, names already swapped for ids.
    runInstructions,
    limits,
  };
  return `Rework this generator draft. The brief:\n<brief>\n${JSON.stringify(brief)}\n</brief>`;
}

// ---------------------------------------------------------------------------
// Tool calls: Claude's (opaque ids) to the session's (user ids)
// ---------------------------------------------------------------------------

type Translated = AgentToolCall | { error: string };

function toCall(session: AgentSession, use: ToolUse): Translated {
  const input = (use.input ?? {}) as Record<string, unknown>;
  switch (use.name) {
    case 'reassign_seat': {
      const move = reassignOf(session, input);
      return 'error' in move ? move : { tool: 'reassign', date: move.date, shiftTypeId: move.shiftTypeId, from: move.from, to: move.to, reason: reasonOf(input) };
    }
    case 'swap_assignments': {
      const move = swapOf(session, input);
      return 'error' in move ? move : { tool: 'swap', first: move.first, second: move.second, reason: reasonOf(input) };
    }
    case 'check_move': {
      const move = input.kind === 'swap' ? swapOf(session, input) : input.kind === 'reassign' ? reassignOf(session, input) : { error: 'Give kind "reassign" or "swap".' };
      return 'error' in move ? move : { tool: 'check', move };
    }
    case 'read_metrics': return { tool: 'compare' };
    case 'finish': return { tool: 'finish' };
    default: return { error: `There is no tool called ${use.name}.` };
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const reasonOf = (input: Record<string, unknown>) => str(input.reason).slice(0, 500);

function personOf(session: AgentSession, opaque: unknown): string | { error: string } {
  const userId = session.brief.ids.userOf(str(opaque));
  return userId ?? { error: `Unknown person ${JSON.stringify(str(opaque).slice(0, 20))}: use the P ids from the brief.` };
}

function reassignOf(session: AgentSession, input: Record<string, unknown>): Extract<DraftMove, { kind: 'reassign' }> | { error: string } {
  let from: SeatHolder;
  if (input.from === 'open') from = { kind: 'open' };
  else {
    const id = personOf(session, input.from);
    if (typeof id !== 'string') return id;
    from = { kind: 'person', userId: id };
  }
  const to = personOf(session, input.to);
  if (typeof to !== 'string') return to;
  return { kind: 'reassign', date: str(input.date), shiftTypeId: str(input.shiftTypeId), from, to: { kind: 'person', userId: to } };
}

function swapOf(session: AgentSession, input: Record<string, unknown>): Extract<DraftMove, { kind: 'swap' }> | { error: string } {
  const side = (v: unknown): Assignment | { error: string } => {
    const a = (v ?? {}) as Record<string, unknown>;
    const id = personOf(session, a.person);
    return typeof id === 'string' ? { date: str(a.date), shiftTypeId: str(a.shiftTypeId), userId: id } : id;
  };
  const first = side(input.first);
  if ('error' in first) return first;
  const second = side(input.second);
  if ('error' in second) return second;
  return { kind: 'swap', first, second };
}

// What the session said, back to Claude. Reasons and limits already name
// people by opaque id; the figures are numbers.
function toolResult(use: ToolUse, result: AgentToolResult): ToolResult {
  const text = result.ok
    ? JSON.stringify(result.comparison ? { ok: true, comparison: result.comparison } : { ok: true })
    : JSON.stringify({ ok: false, reason: result.reason, ...(result.comparison ? { comparison: result.comparison } : {}) });
  return { type: 'tool_result', tool_use_id: use.id, content: result.ok ? text : result.reason + (result.comparison ? `\n${text}` : ''), is_error: !result.ok };
}
