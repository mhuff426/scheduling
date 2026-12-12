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
import { instructionNames } from './runInstructions.js';
import { mayReachAgent } from '../shared/preferenceNote.js';
import {
  AgentStopped, addTokenUsage, type AgentComparison, type AgentSession, type AgentToolCall, type AgentToolResult, type SchedulingAgent,
} from './agent.js';
import { agentFigures } from './agentBrief.js';
import { opaqueIds, type OpaqueIds } from './opaqueIds.js';
import type { AgentMove, AgentRun, Db, DraftMove, RejectedAgentMove, TokenUsage } from '../shared/types.js';

export interface AgentRunnerDeps {
  read: () => Promise<Db>;
  mutate: Mutate;
  /**
   * Screens every unscreened preference note (screenUnscreenedNotes) before
   * the agent is briefed, so notes written since their last chance get one.
   * A failure only means those notes stay unscreened and aren't sent.
   */
  screenNotes?: () => Promise<unknown>;
}

const UNEXPECTED = 'The agent pass stopped on an unexpected error. The generator draft can still be saved.';

/** Runs `agent` on run `runId` until it stops, recording what it did. Never throws. */
export async function runAgentPass(deps: AgentRunnerDeps, runId: string, agent: SchedulingAgent): Promise<void> {
  try {
    if (deps.screenNotes) {
      await deps.screenNotes().catch((err) =>
        console.error(`[agent pass] screening before run ${runId} failed: ${err instanceof Error ? err.name : typeof err}`));
    }
    const db = await deps.read();
    const run = agentRunById(db, runId);
    if (!run || run.status !== 'running') return;
    const session = new Session(deps, run, db);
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
// Moves and limits are judged twice over the same data: worded with the
// run's opaque ids for the agent (ADR 0007), with names for the admin.
class Session implements AgentSession {
  readonly brief: AgentSession['brief'];
  private ctx: DraftContext; // for the agent: people by opaque id
  private named: DraftContext; // for the admin: people by name
  private ids: OpaqueIds;
  private version: DraftVersion;
  private moves: AgentMove[];
  private rejected: RejectedAgentMove[];
  private tokens: TokenUsage;
  private stopped = false;
  finished = false;

  constructor(private deps: AgentRunnerDeps, private run: AgentRun, db: Db) {
    this.named = draftContextOf(db, run);
    // Everyone gets an id, not just the people on the schedule, so a reason
    // about someone left off it can still be worded.
    this.ids = opaqueIds(db.users);
    this.ctx = draftContextOf(db, run, (u) => this.ids.of(u.id));
    this.version = agentVersionOf(run);
    this.moves = [...run.moves];
    this.rejected = [...run.rejected];
    this.tokens = { ...run.tokens };
    const figures = agentFigures(this.named);
    const onSchedule = new Set(figures.people.map((p) => p.id));
    this.brief = {
      draft: run.draft.schedule, figures, ids: this.ids,
      model: run.model, limits: run.limits,
      notes: db.users
        .filter((u) => onSchedule.has(u.id) && mayReachAgent(u.preferenceNote))
        .map((u) => ({ userId: u.id, text: u.preferenceNote!.text })),
      runInstructions: instructionNames(db, run.runInstructions ?? '', (id) => this.ids.of(id)).text,
    };
  }

  call(c: AgentToolCall): AgentToolResult {
    if (this.stopped) return { ok: false, reason: 'The run was discarded or saved — stop.' };
    switch (c.tool) {
      case 'reassign':
        return this.move({ kind: 'reassign', date: c.date, shiftTypeId: c.shiftTypeId, from: c.from, to: c.to }, c.reason);
      case 'swap':
        return this.move({ kind: 'swap', first: c.first, second: c.second }, c.reason);
      case 'check': {
        const r = applyDraftMove(this.ctx, this.version, c.move);
        return r.ok ? { ok: true } : { ok: false, reason: r.reason };
      }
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

  // Makes a move if it passes. The run records it (or the blocking reason)
  // with the agent's reason worded for the admin: opaque ids become names.
  private move(move: DraftMove, agentReason: string): AgentToolResult {
    const reason = this.ids.toNames(agentReason);
    const r = applyDraftMove(this.ctx, this.version, move);
    if (!r.ok) {
      const forAdmin = applyDraftMove(this.named, this.version, move);
      this.rejected.push({ move, reason, blockingReason: forAdmin.ok ? r.reason : forAdmin.reason });
      return { ok: false, reason: r.reason };
    }
    this.version = r.version;
    this.moves.push({ move, reason });
    return { ok: true };
  }

  addTokens(used: TokenUsage): void {
    this.tokens = addTokenUsage(this.tokens, used);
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
      moves: this.moves, rejected: this.rejected, tokens: { ...this.tokens }, ...end,
    };
    const kept = await this.deps.mutate((db) => recordAgentProgress(db, this.run.id, structuredClone(progress)));
    if (!kept || end.status) this.stopped = true;
    return kept;
  }
}
