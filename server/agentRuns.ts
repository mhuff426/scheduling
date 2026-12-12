// The agent-run store (#123): the agent passes running or waiting for an
// admin's choice, kept on the data (db.agentRuns) and keyed by schedule
// block (its start date), at most one per block. Living in the Db means a
// Build, Rebuild or new run sees a pending run in the same transaction that
// would refuse it. Pure: callers run these inside a command or mutation.

import type { AgentRun, Db } from '../shared/types.js';

/** Build, Rebuild and Run agent pass refuse a block with a run or preview pending. */
export const RUN_PENDING = 'An agent pass for this block is running or waiting for review — save or discard it first.';

/** The run or preview pending on the block starting `startDate`, if any. */
export const agentRunFor = (db: Db, startDate: string): AgentRun | undefined =>
  (db.agentRuns ?? []).find((r) => r.startDate === startDate);

/** The run with this id, if it is still pending. */
export const agentRunById = (db: Db, id: string): AgentRun | undefined =>
  (db.agentRuns ?? []).find((r) => r.id === id);

/** Adds a run; the caller has checked its block is free (agentRunFor). */
export function addAgentRun(db: Db, run: AgentRun): void {
  if (agentRunFor(db, run.startDate)) throw new Error(`addAgentRun: block ${run.startDate} already has a run`);
  (db.agentRuns ??= []).push(run);
}

/** Drops the run (saved or discarded). */
export function removeAgentRun(db: Db, id: string): void {
  db.agentRuns = (db.agentRuns ?? []).filter((r) => r.id !== id);
}
