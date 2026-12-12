// The agent pass run log (#128): what each agent pass did, kept for admins to
// audit. A log is written when an admin decides the run (./agentPass.ts):
// with the schedule a save stored, deleted with that schedule; or, when the
// run was discarded (or failed and was discarded), on its schedule block.
// Employees never see logs (ADR 0002): they are left out of every tab and of
// /api/state, and read only through agentRunLogs, which needs buildSchedules.

import { ok, requireCan, type CommandContext, type Outcome } from './outcome.js';
import { newId } from './db.js';
import type { AgentRun, AgentRunLog, AgentRunOutcome, AgentRunPreview, Db } from '../shared/types.js';

export interface AgentRunDecision {
  outcome: AgentRunOutcome;
  scheduleId: string | null;
  decidedBy: string;
}

/**
 * Logs a decided run. `preview` is the run's preview worked out before the
 * decision changed anything, so its comparison is the one the admin chose on.
 */
export function logAgentRun(db: Db, run: AgentRun, preview: AgentRunPreview, decision: AgentRunDecision): AgentRunLog {
  const log: AgentRunLog = {
    id: newId('runlog'),
    runId: run.id,
    scheduleId: decision.scheduleId,
    startDate: run.startDate,
    endDate: run.endDate,
    startedBy: run.startedBy,
    startedAt: run.startedAt,
    model: run.model,
    limits: run.limits,
    runInstructions: run.runInstructions || null,
    moves: run.moves,
    rejected: run.rejected,
    comparison: { draft: preview.draft, agentVersion: preview.agentVersion, brokenLimits: preview.brokenLimits },
    outcome: decision.outcome,
    error: run.error,
    decidedBy: decision.decidedBy,
    decidedAt: new Date().toISOString(),
    tokens: run.tokens,
  };
  (db.agentRunLogs ??= []).push(structuredClone(log));
  return log;
}

/** Drops a deleted schedule's logs; its block's unsaved runs stay logged. */
export function dropScheduleLogs(db: Db, scheduleId: string): void {
  db.agentRunLogs = (db.agentRunLogs ?? []).filter((l) => l.scheduleId !== scheduleId);
}

/**
 * The run logs an admin may read, oldest decision first: for a schedule, its
 * own logs and those of its block's runs that saved nothing; for a block (by
 * its start date), only its runs that saved nothing, so they can be read
 * where no schedule was saved; else every log.
 */
export function agentRunLogs(db: Db, { actor }: CommandContext, input: { scheduleId?: string; startDate?: string }): Outcome<AgentRunLog[]> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const logs = db.agentRunLogs ?? [];
  if (input.startDate) return ok(logs.filter((l) => l.scheduleId === null && l.startDate === input.startDate));
  if (!input.scheduleId) return ok([...logs]);
  const schedule = db.schedules.find((s) => s.id === input.scheduleId);
  return ok(logs.filter((l) => l.scheduleId === input.scheduleId
    || (l.scheduleId === null && !!schedule && l.startDate === schedule.startDate)));
}
