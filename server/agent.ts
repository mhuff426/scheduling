// The agent seam (ADR 0007): what any agent that reworks a generator draft
// is given and may do. The test-only scripted agent (./scriptedAgent.ts) and
// the Claude tool-use loop (#124) both implement SchedulingAgent; the runner
// (./agentRunner.ts) hands either an AgentSession and never cares which.
//
// The agent never writes assignments. Every tool call goes through the
// session, which checks the move with the hard rules and the generator's
// eligibility policy (./draftMoves.ts) and either applies it to the agent
// version or hands back the blocking reason.

import type { AgentLimits, AgentModel, Assignment, DraftMove, SeatHolder, TokenUsage, VersionMetrics } from '../shared/types.js';
import type { DraftVersion } from './draftMoves.js';
import type { AgentFigures } from './agentBrief.js';
import type { OpaqueIds } from './opaqueIds.js';

/** The kinds of tokens a run counts (TokenUsage), in one place. */
export const TOKEN_KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const satisfies readonly (keyof TokenUsage)[];
/** A TokenUsage with each kind counted by `count`. */
export const tokenUsage = (count: (kind: keyof TokenUsage) => number): TokenUsage =>
  Object.fromEntries(TOKEN_KINDS.map((k) => [k, count(k)])) as unknown as TokenUsage;
export const ZERO_TOKENS: TokenUsage = tokenUsage(() => 0);
export const addTokenUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => tokenUsage((k) => a[k] + b[k]);

/**
 * What the agent is told at the start: the generator draft and the
 * generator's own figures (./agentBrief.ts), the model and limits the run
 * was started with, the preference notes that may reach the agent and the
 * run instructions (#125).
 *
 * The draft, the figures, the notes and every tool call name people by user
 * id. The run instructions already name them by the run's opaque ids: the
 * server swapped each name it could match (./runInstructions.ts).
 * Blocking reasons and broken limits handed back name them by the run's
 * opaque ids (`ids`), and the agent's reasons may too: they are shown to
 * the admin with names. An agent that sends any of this off the server (the
 * Claude agent) must swap user ids for `ids` first (ADR 0007).
 */
export interface AgentBrief {
  draft: DraftVersion;
  figures: AgentFigures;
  ids: OpaqueIds;
  model: AgentModel;
  limits: AgentLimits;
  // Notes of people on the schedule that passed screening or had their flag
  // cleared (mayReachAgent), each by its writer's user id.
  notes: { userId: string; text: string }[];
  // The run instructions with names swapped for opaque ids; '' for none.
  runInstructions: string;
}

/** The tools, as calls. Each move carries the agent's reason. */
export type AgentToolCall =
  // Reassign one seat from a person (or open) to another person.
  | { tool: 'reassign'; date: string; shiftTypeId: string; from: SeatHolder; to: SeatHolder; reason: string }
  // Swap two assignments between the two people holding them.
  | { tool: 'swap'; first: Assignment; second: Assignment; reason: string }
  // Check a move without making it: ok, or its blocking reason.
  | { tool: 'check'; move: DraftMove }
  // Read the current comparison of the agent version with the draft.
  | { tool: 'compare' }
  // Stop. Refused (with the broken limits) while the agent version breaks a
  // never-worse limit, so the agent can keep working.
  | { tool: 'finish' };

/** Where the agent version stands against the generator draft. */
export interface AgentComparison {
  draft: VersionMetrics;
  agentVersion: VersionMetrics;
  // The never-worse limits it breaks, in words (people by id); empty when none.
  brokenLimits: string[];
}

export type AgentToolResult =
  | { ok: true; comparison?: AgentComparison }
  // A blocked move's blocking reason, or why finish was refused.
  | { ok: false; reason: string; comparison?: AgentComparison };

export interface AgentSession {
  readonly brief: AgentBrief;
  /** Runs one tool call. Moves are checked here; a blocked one changes nothing. */
  call(c: AgentToolCall): AgentToolResult;
  /**
   * Ends a turn: saves progress so the preview shows it. Resolves false when
   * the agent must stop (the run was discarded or saved meanwhile).
   */
  endTurn(): Promise<boolean>;
  /** Adds tokens the agent used (one request's usage); saved with the next turn's progress. */
  addTokens(used: TokenUsage): void;
  /** True once finish succeeded. */
  readonly finished: boolean;
}

/**
 * An agent: works through `session` until it finishes, gives up or must
 * stop. Throwing ends the run as failed (the moves made so far are kept):
 * with the message of an AgentStopped, else a plain one. The limits in the
 * brief (moves, turns, minutes) are the agent's to keep: it throws
 * AgentStopped when it reaches one.
 */
export interface SchedulingAgent {
  run(session: AgentSession): Promise<void>;
}

/**
 * An error an agent throws to stop with a message for the admin (a timeout,
 * a limit, an API error worded by refusalReason). Any other error stops the
 * run with a plain message, since its text may carry request details.
 */
export class AgentStopped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentStopped';
  }
}
