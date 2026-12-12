// Runs one agent pass in the background (ADR 0007). The agent is a network
// job that can take minutes, so it never runs inside a transaction (as
// screening doesn't): the run is recorded first (startAgentPass), then this
// reads the data once, hands the agent a session over an in-memory agent
// version, and writes progress back at the end of each turn and when the
// agent stops. A run discarded or saved meanwhile stops the agent at its next
// turn. A server restart loses the agent; failInterruptedRuns marks the run
// failed at the next start.

import type { Mutate } from './outcome.js';
import { applyDraftMove, type DraftContext, type DraftVersion } from './draftMoves.js';
import { compareWithDraft, versionMetrics } from './neverWorse.js';
import { agentRunById } from './agentRuns.js';
import { agentVersionOf, draftContextOf, recordAgentProgress, type AgentProgress } from './agentPass.js';
import {
  AgentStopped, type AgentComparison, type AgentSession, type AgentToolCall, type AgentToolResult, type SchedulingAgent,
} from './agent.js';
import type { AgentMove, AgentRun, Db, DraftMove, RejectedAgentMove, User } from '../shared/types.js';

export interface AgentRunnerDeps {
  read: () => Promise<Db>;
  mutate: Mutate;
}

const UNEXPECTED = 'The agent pass stopped on an unexpected error. The generator draft can still be saved.';

// The agent sees people only by id (ADR 0007): reasons and limits name them so.
const byId = (u: User) => u.id;

/** Runs `agent` on run `runId` until it stops, recording what it did. Never throws. */
export async function runAgentPass(deps: AgentRunnerDeps, runId: string, agent: SchedulingAgent): Promise<void> {
  try {
    const db = await deps.read();
    const run = agentRunById(db, runId);
    if (!run || run.status !== 'running') return;
    const session = new Session(deps, run, draftContextOf(db, run, byId));
    let error: string | null = null;
    try {
      await agent.run(session);
    } catch (err) {
      if (!(err instanceof AgentStopped))
        console.error(`[agent pass] run ${runId} failed: ${err instanceof Error ? err.name : typeof err}`);
      error = err instanceof AgentStopped ? err.message : UNEXPECTED;
    }
    await session.save({ status: error ? 'failed' : 'finished', error });
  } catch (err) {
    // Reading or writing the data failed: the run stays as last written
    // (running until the next restart fails it). Logged by kind only.
    console.error(`[agent pass] run ${runId} couldn't be recorded: ${err instanceof Error ? err.name : typeof err}`);
  }
}

// One run's session: the agent version so far and what the agent proposed.
class Session implements AgentSession {
  readonly brief;
  private version: DraftVersion;
  private moves: AgentMove[];
  private rejected: RejectedAgentMove[];
  private stopped = false;
  finished = false;

  constructor(private deps: AgentRunnerDeps, private run: AgentRun, private ctx: DraftContext) {
    this.version = agentVersionOf(run);
    this.moves = [...run.moves];
    this.rejected = [...run.rejected];
    this.brief = { draft: run.draft.schedule };
  }

  call(c: AgentToolCall): AgentToolResult {
    if (this.stopped) return { ok: false, reason: 'The run was discarded or saved — stop.' };
    switch (c.tool) {
      case 'reassign':
        return this.move({ kind: 'reassign', date: c.date, shiftTypeId: c.shiftTypeId, from: c.from, to: c.to }, c.reason);
      case 'swap':
        return this.move({ kind: 'swap', first: c.first, second: c.second }, c.reason);
      case 'compare':
        return { ok: true, comparison: this.comparison() };
      case 'finish': {
        const comparison = this.comparison();
        if (comparison.brokenLimits.length)
          return { ok: false, reason: `The agent version breaks the never-worse limits: ${comparison.brokenLimits.join(' ')}`, comparison };
        this.finished = true;
        return { ok: true, comparison };
      }
    }
  }

  private move(move: DraftMove, reason: string): AgentToolResult {
    const r = applyDraftMove(this.ctx, this.version, move);
    if (!r.ok) {
      this.rejected.push({ move, reason, blockingReason: r.reason });
      return { ok: false, reason: r.reason };
    }
    this.version = r.version;
    this.moves.push({ move, reason });
    return { ok: true };
  }

  private comparison(): AgentComparison {
    return {
      draft: versionMetrics(this.ctx, this.ctx.generatorDraft),
      agentVersion: versionMetrics(this.ctx, this.version),
      brokenLimits: compareWithDraft(this.ctx, this.version).broken.map((b) => b.message),
    };
  }

  async endTurn(): Promise<boolean> {
    return this.save({});
  }

  // Writes the progress (plus `end`, if the run is stopping); false once the
  // run is gone or stopped, after which every call is refused.
  async save(end: AgentProgress): Promise<boolean> {
    if (this.stopped) return false;
    const progress: AgentProgress = {
      assignments: this.version.assignments, unfilled: this.version.unfilled,
      moves: this.moves, rejected: this.rejected, ...end,
    };
    const kept = await this.deps.mutate((db) => recordAgentProgress(db, this.run.id, structuredClone(progress)));
    if (!kept || end.status) this.stopped = true;
    return kept;
  }
}
