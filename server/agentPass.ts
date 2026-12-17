// The agent pass's commands (ADR 0003, ADR 0007): start a run on a Build or a Rebuild,
// then, once the admin has looked at the preview, save the agent version or
// the generator draft, or discard the run. Nothing is saved, settled or
// announced before that choice: starting a run only makes the generator draft
// and records the run (./agentRuns.ts); the agent itself works outside any
// transaction (./agentRunner.ts).

import { ok, refuse, requireCan, type CommandContext, type Outcome } from './outcome.js';
import { makeBuildDraft, makeRebuildDraft, saveDraft, withHeld, type BuildInput, type RebuildInput } from './schedules.js';
import { applySummary, summarizeSchedule } from './scheduler.js';
import { addAgentRun, agentRunById, removeAgentRun } from './agentRuns.js';
import { logAgentRun } from './agentRunLog.js';
import { compareWithDraft, versionMetrics } from './neverWorse.js';
import { newId } from './db.js';
import type { DraftContext } from './draftMoves.js';
import { NO_ANTHROPIC_KEY, couldntMatchName, parseAgentSettings, type AgentSettingsInput } from '../shared/agentSettings.js';
import { instructionNames } from './runInstructions.js';
import { retiredAmong } from '../shared/shiftTypeLifecycle.js';
import { ZERO_TOKENS, type SchedulingAgent } from './agent.js';
import type { AgentRun, AgentRunPreview, Db, GeneratorDraft, Schedule, User } from '../shared/types.js';

export const STALE_AGENT_RUN = 'This changed since the agent ran — run again';
export const RESTARTED = 'The server restarted during the agent pass. The generator draft can still be saved.';
const GONE = 'That agent pass is no longer pending — it was saved or discarded.';
const STILL_RUNNING = 'The agent pass is still running — wait for it to finish, or save the generator draft.';
const BREAKS_LIMITS = 'The agent version breaks a never-worse limit — only the generator draft can be saved.';

/** Run agent pass's choices beside the Build's: the model, limits and run instructions (shared/agentSettings.ts). */
export type AgentPassInput = BuildInput & AgentSettingsInput;

/**
 * Run agent pass on a Build: makes the generator draft as Build would
 * (refused as Build would be, also when the block has a run or preview
 * pending) and records a running run whose agent version starts as the
 * draft, with the model and limits chosen (the defaults where left out).
 * `agent` is the agent the stored API key allows, null with no key (refused).
 * The caller then starts that agent on the run (runAgentPass).
 */
export const startAgentPass = (db: Db, ctx: CommandContext, input: AgentPassInput, agent: SchedulingAgent | null): Outcome<AgentRun> =>
  startRun(db, ctx, input, agent, makeBuildDraft);

/** Run agent pass's choices beside the Rebuild's. */
export type RebuildAgentPassInput = RebuildInput & AgentSettingsInput;

/**
 * Run agent pass on a Rebuild: makes the generator draft as Rebuild would
 * (refused as Rebuild would be: a started block, a stale schedule, discards
 * not acknowledged, a run or preview pending for the block). The old schedule
 * stays as it is until a save replaces it (saveDraft, via draft.replaces).
 */
export const startRebuildAgentPass = (db: Db, ctx: CommandContext, input: RebuildAgentPassInput, agent: SchedulingAgent | null): Outcome<AgentRun> =>
  startRun(db, ctx, input, agent, makeRebuildDraft);

// Both starts: the actor, the key and the settings checked before the draft is made, then the run recorded.
function startRun<I extends AgentSettingsInput>(
  db: Db, ctx: CommandContext, input: I, agent: SchedulingAgent | null,
  makeDraft: (db: Db, ctx: CommandContext, input: I) => Outcome<GeneratorDraft>,
): Outcome<AgentRun> {
  const no = requireCan(ctx.actor, 'buildSchedules');
  if (no) return no;
  if (!agent) return refuse('invalid', NO_ANTHROPIC_KEY);
  const settings = parseAgentSettings(input);
  if (!settings.ok) return refuse('invalid', settings.message);
  const draft = makeDraft(db, ctx, input);
  if (!draft.ok) return draft;
  const { schedule } = draft.value;
  const run: AgentRun = {
    id: newId('run'),
    startDate: schedule.startDate,
    endDate: schedule.endDate,
    status: 'running',
    startedBy: ctx.actor.id,
    startedAt: new Date().toISOString(),
    draft: draft.value,
    assignments: schedule.assignments,
    unfilled: schedule.unfilled,
    moves: [],
    rejected: [],
    error: null,
    ...settings.value,
    tokens: { ...ZERO_TOKENS },
  };
  addAgentRun(db, run);
  return ok(run);
}

/** The agent version so far: the generator draft's schedule with the run's assignments and open shifts. */
export const agentVersionOf = (run: AgentRun): Schedule =>
  ({ ...run.draft.schedule, assignments: run.assignments, unfilled: run.unfilled });

/**
 * The run's draft context: moves and limits are judged as the build read the
 * data, with a rebuild's held outside shifts as if recorded (#149), so the
 * brief and every move plan around them.
 */
export const draftContextOf = (db: Db, run: AgentRun, name?: (u: User) => string): DraftContext =>
  ({ db: withHeld(db, run.draft.heldOutsideShifts), generatorDraft: run.draft.schedule, replaces: run.draft.replaces?.id, ...(name ? { name } : {}) });

/** What an admin sees of a run: both sides' figures, the moves, and whether the agent version may be saved. */
export function agentRunPreview(db: Db, run: AgentRun): AgentRunPreview {
  const ctx = draftContextOf(db, run);
  const version = agentVersionOf(run);
  const { broken } = compareWithDraft(ctx, version);
  return {
    id: run.id, startDate: run.startDate, endDate: run.endDate, status: run.status,
    startedBy: run.startedBy, startedAt: run.startedAt, error: run.error,
    replaces: run.draft.replaces?.id ?? null,
    moves: run.moves, rejected: run.rejected,
    draft: versionMetrics(ctx, run.draft.schedule),
    agentVersion: versionMetrics(ctx, version),
    brokenLimits: broken.map((b) => b.message),
    canSaveAgentVersion: run.status !== 'running' && broken.length === 0,
    instructionWarnings: instructionNames(db, run.runInstructions ?? '').unmatched.map(couldntMatchName),
    retiredShiftTypes: retiredAmong(db.shiftTypes, run.draft.schedule.shiftTypeIds ?? []).length,
  };
}

/** Every pending run's preview, by block. */
export function agentRunPreviews(db: Db, { actor }: CommandContext): Outcome<AgentRunPreview[]> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  return ok([...(db.agentRuns ?? [])].sort((a, b) => a.startDate.localeCompare(b.startDate)).map((r) => agentRunPreview(db, r)));
}

/**
 * Save agent version: stores the agent version (re-summarized, then settled
 * by saveDraft, ADR 0004) and drops the run. Only once the run has stopped,
 * and only if the agent version keeps every never-worse limit. Refused as
 * stale when anything the build read has changed.
 */
export function saveAgentVersion(db: Db, ctx: CommandContext, input: { id: string }): Outcome<Schedule> {
  const found = pendingRun(db, ctx, input.id);
  if (!found.ok) return found;
  const run = found.value;
  if (run.status === 'running') return refuse('invalid', STILL_RUNNING);
  const version = structuredClone(agentVersionOf(run));
  if (!compareWithDraft(draftContextOf(db, run), version).ok) return refuse('invalid', BREAKS_LIMITS);
  applySummary(version, summarizeSchedule(withHeld(db, run.draft.heldOutsideShifts), version));
  return saveRun(db, ctx, run, version, 'saved agent version');
}

/** Save generator draft: stores the draft as Build would have, whatever the run did, and drops the run. */
export function saveGeneratorDraft(db: Db, ctx: CommandContext, input: { id: string }): Outcome<Schedule> {
  const found = pendingRun(db, ctx, input.id);
  if (!found.ok) return found;
  return saveRun(db, ctx, found.value, found.value.draft.schedule, 'saved draft');
}

/**
 * Discard: drops the run (a running agent stops at its next turn) and logs it
 * on its block, as failed if it had failed. Nothing else changes.
 */
export function discardAgentRun(db: Db, ctx: CommandContext, input: { id: string }): Outcome<{ id: string }> {
  const found = pendingRun(db, ctx, input.id);
  if (!found.ok) return found;
  const run = found.value;
  const outcome = run.status === 'failed' ? 'failed' : 'discarded';
  logAgentRun(db, run, agentRunPreview(db, run), { outcome, scheduleId: null, decidedBy: ctx.actor.id });
  removeAgentRun(db, run.id);
  return ok({ id: run.id });
}

function pendingRun(db: Db, { actor }: CommandContext, id: string): Outcome<AgentRun> {
  const no = requireCan(actor, 'buildSchedules');
  if (no) return no;
  const run = agentRunById(db, id);
  return run ? ok(run) : refuse('not_found', GONE);
}

function saveRun(db: Db, ctx: CommandContext, run: AgentRun, schedule: Schedule, outcome: 'saved agent version' | 'saved draft'): Outcome<Schedule> {
  // The comparison the admin chose on, before saving puts the schedule in the data.
  const preview = agentRunPreview(db, run);
  const saved = saveDraft(db, ctx, { ...run.draft, schedule });
  if (!saved.ok) return saved.refusal.reason === 'stale' ? refuse('stale', STALE_AGENT_RUN) : saved;
  logAgentRun(db, run, preview, { outcome, scheduleId: saved.value.id, decidedBy: ctx.actor.id });
  removeAgentRun(db, run.id);
  return saved;
}

// ---------------------------------------------------------------------------
// The runner's writes (./agentRunner.ts): not commands, plain mutations.
// ---------------------------------------------------------------------------

export type AgentProgress = Partial<Pick<AgentRun, 'assignments' | 'unfilled' | 'moves' | 'rejected' | 'status' | 'error' | 'tokens'>>;

/**
 * Records a running run's progress (and, with a status, its end). False when
 * the run is gone (saved or discarded) or already stopped: the agent should
 * stop, and nothing is written.
 */
export function recordAgentProgress(db: Db, id: string, progress: AgentProgress): boolean {
  const run = agentRunById(db, id);
  if (!run || run.status !== 'running') return false;
  Object.assign(run, progress);
  return true;
}

/** At server start: a run still marked running lost its agent, so it is failed. Returns how many. */
export function failInterruptedRuns(db: Db): number {
  const lost = (db.agentRuns ?? []).filter((r) => r.status === 'running');
  for (const run of lost) Object.assign(run, { status: 'failed', error: RESTARTED });
  return lost.length;
}
