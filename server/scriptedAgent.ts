// The test-only scripted agent (#123): plays a fixed list of tool calls, one
// per turn, through the same session the Claude agent (#124) uses, so e2e and
// unit tests run the whole agent pass with no key or network. Switched on
// only with the test hooks (E2E_TESTING=1, never in production).

import { AgentStopped, type AgentSession, type AgentToolCall, type AgentToolResult, type SchedulingAgent } from './agent.js';
import { testHooksEnabled } from './testHooks.js';

type Env = Record<string, string | undefined>;

/**
 * What the scripted agent plays: its calls, in order, then (optionally) a
 * failure. In a move's reason, `{note:<userId>}` becomes that person's note
 * as the brief gave it ('' when the brief has none), so e2e can show a note
 * reaching the agent.
 */
export interface AgentScript {
  calls: AgentToolCall[];
  /** After the calls, stop with this error, as an API failure or timeout would. */
  fail?: string;
  /** Wait this long before each turn, so e2e can watch a run in progress. */
  turnMs?: number;
}

/** A scripted agent. `results` collects what each call got back: what the agent "saw". */
export function scriptedAgent(script: AgentScript): SchedulingAgent & { results: AgentToolResult[] } {
  const results: AgentToolResult[] = [];
  return {
    results,
    async run(session: AgentSession) {
      for (const call of script.calls) {
        if (script.turnMs) await new Promise((r) => setTimeout(r, script.turnMs));
        results.push(session.call(withNotes(session, call)));
        if (!(await session.endTurn())) return;
      }
      if (script.fail) throw new AgentStopped(script.fail);
    },
  };
}

function withNotes(session: AgentSession, call: AgentToolCall): AgentToolCall {
  if (call.tool !== 'reassign' && call.tool !== 'swap') return call;
  const note = (userId: string) => session.brief.notes.find((n) => n.userId === userId)?.text ?? '';
  return { ...call, reason: call.reason.replace(/\{note:([^}]+)\}/g, (_, userId: string) => note(userId)) };
}

let script: AgentScript | null = null;

/**
 * Sets (or, with null, clears) the script every agent pass plays. Throws
 * unless the test hooks are on, so it can't be turned on in production.
 */
export function useScriptedAgent(next: AgentScript | null, env: Env = process.env): void {
  if (!testHooksEnabled(env)) throw new Error('The scripted agent is for tests only (E2E_TESTING=1, not production).');
  script = next;
}

/** The scripted agent when one is set (test hooks only), else null. */
export function scriptedAgentIfSet(): SchedulingAgent | null {
  return script ? scriptedAgent(script) : null;
}
