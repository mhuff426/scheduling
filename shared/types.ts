// Shared data-model types for the JSON datastore (server/db.js) and the API
// payloads the client renders. Imported with `import type` on both sides.
// Kept deliberately loose where the runtime is loose (optional fields that older
// data files may omit) — this mirrors the defensive `??`/`|| 0` reads in the code.

// `version` fields support optimistic concurrency: clients echo the version
// they read as `expectedVersion` on updates; the server rejects (409) when it
// no longer matches, and bumps it on every successful edit.
import type { EligibilityWarning } from './confirmation.js';

export interface RoleTag { id: string; name: string; system?: boolean; version?: number; }
export type Frequency = 'daily' | 'weekly';
export type TimeOffType = 'vacation' | 'preferred';
export type LengthUnit = 'days' | 'weeks' | 'months' | 'quarters' | 'years';
export type TradeType = 'open' | 'direct' | 'giveaway';
export type TradeStatus = 'open' | 'completed' | 'expired' | 'rejected' | 'cancelled';

export interface User {
  id: string;
  name: string;
  roles: string[];
  vacationDays: number;
  color: string;
  // Per-employee floor (null/absent = no minimum) and ceiling (null/absent =
  // unlimited), plus an optional personal consecutive-night limit.
  requiredShifts?: number | null;
  maxShiftsOverride?: number | null;
  maxConsecutiveNights?: number | null;
  // The overnight preference: a whole percentage in 5% steps from 0 to 100,
  // or null/absent for No preference. Private to the person and admins.
  overnightPreference?: number | null;
  // The preference note, absent when the person has none. Private to the
  // person and admins (ADR 0002): it rides on the user record, which coworkers
  // only ever receive as id, name and colour.
  preferenceNote?: PreferenceNote;
  startDate?: string | null;
  theme?: 'light' | 'dark';
  version?: number;
  // Identity fields (stored in users table, synced to/from name).
  firstName?: string;
  lastName?: string;
  email?: string;
  employeeId?: string | null;
  // `registered` is derived — the server merges it into API responses; it is
  // NOT persisted on the users table (it lives in user_credentials.registered).
  // Credentials (password hash, tokens) never ride on this type.
  registered?: boolean;
}

// Where a preference note stands with screening. Every saved note starts
// 'unscreened' (shown as Not yet screened); screening makes it 'passed' or
// 'flagged'. An admin's decision on a flag is recorded beside it (review).
export type PreferenceNoteStatus = 'unscreened' | 'passed' | 'flagged';

// Why the screener flagged a note (GLOSSARY.md, Flagged note):
// - 'rules-out': it rules out a whole kind of shift or day ("never weekends");
// - 'other-people': it mentions or asks about other people;
// - 'instructions': it gives the agent or system instructions (prompt injection);
// - 'off-limits': it reaches for required shifts, the shift maximum, vacation or pay.
export type PreferenceNoteFlag = 'rules-out' | 'other-people' | 'instructions' | 'off-limits';

export interface PreferenceNote {
  text: string; // trimmed, 1 to 2,000 characters (shared/preferenceNote.ts)
  status: PreferenceNoteStatus;
  // Set only when flagged: which rule, and the screener's one-line reason.
  // Seen by the writer and admins only, like the note.
  flag?: PreferenceNoteFlag;
  reason?: string;
  // Set only on a flagged note an admin has reviewed (#120): 'cleared' lets
  // it reach the agent, 'upheld' keeps it unused. Editing the note drops it.
  review?: PreferenceNoteReview;
}

// An admin's decision on a flagged note (#120).
export type PreferenceNoteReview = 'cleared' | 'upheld';

export interface ShiftType {
  id: string;
  name: string;
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  frequency: Frequency;
  dayOfWeek: number | null; // 0-6 for weekly, null for daily
  staffRequired: number;
  minRun?: number;
  maxRun?: number | null;
  standby: boolean; // standby shifts don't count toward required shifts or the shift maximum
  allowedRoles?: string[]; // role ids; empty/absent = anyone
  color: string; // a palette colour (#135), separate from any person's colour
  // Retired (ADR 0009, GLOSSARY.md): left out of every schedule built from
  // then on, kept for the saved schedules that hold it. Absent = in use.
  retired?: boolean;
  version?: number;
}

// An outside shift type (ADR 0010, GLOSSARY.md): a kind of outside shift an
// admin defines, with its times and roles, that people pick from when they
// record an outside shift. Not a shift type: no schedule is made of it, so it
// has none of a shift type's scheduling fields.
export interface OutsideShiftType {
  id: string;
  name: string;
  startTime: string; // "HH:MM"
  endTime: string;   // "HH:MM"; at or before startTime = ends the next day
  allowedRoles: string[]; // role ids; empty = anyone
  version?: number;
}

// An outside shift (GLOSSARY.md): a shift the person works somewhere other
// than these schedules, on one date, at its outside shift type's times. At
// most one per person per date. Private to the person and admins (ADR 0002).
export interface OutsideShift {
  id: string;
  userId: string;
  date: string; // "YYYY-MM-DD"
  outsideShiftTypeId: string;
  version?: number;
}

export interface TimeOff {
  id: string;
  userId: string;
  date: string; // "YYYY-MM-DD"
  type: TimeOffType;
}

export interface AwayTime {
  id: string;
  userId: string;
  start: string; // "YYYY-MM-DD" inclusive
  end: string;   // "YYYY-MM-DD" inclusive
  label?: string; // shown to the employee (calendar chip, away card)
  memo?: string;  // admin-only note explaining the away time
  version?: number;
}

// How a holiday recurs. `yearly` = same month/day every year; `nth-weekday` =
// e.g. the 4th Thursday of November (ordinal -1 means the LAST such weekday);
// `one-off` = a single explicit date, that year only.
export type HolidayRecurrence =
  | { type: 'yearly'; month: number; day: number }                          // month 1-12, day 1-31
  | { type: 'nth-weekday'; month: number; weekday: number; ordinal: number } // weekday 0=Sun..6=Sat; ordinal 1-4 or -1=last
  | { type: 'one-off'; date: string };                                      // "YYYY-MM-DD"

export interface Holiday {
  id: string;
  name: string;
  workable: boolean; // true = staffed & counts for fairness; false = closed (no shifts)
  recurrence: HolidayRecurrence;
  version?: number;
}

export interface Cadence {
  anchorDate: string; // "YYYY-MM-DD"
  lengthUnit: LengthUnit;
  lengthValue: number;
}

export interface Settings {
  maxVacationPerDay: number;
  cadence?: Cadence | null;
  holidaysRequiredPerYear?: number;
  version?: number;
}

// A concrete shift occurrence (a slot, filled or not).
export interface Slot {
  date: string;
  shiftTypeId: string;
}

// Trade picker payloads (server/trades.ts → Trades screen). `warnings` are
// what taking that option would ask the viewer to confirm (their own must-off
// day); the server works them out, the client never does.
export type SwapOption = Slot & { warnings: EligibilityWarning[] };
// A giveaway the viewer may claim only after confirming warnings is ok, and
// carries them; one with a blocking reason isn't.
export interface ClaimOption { ok: boolean; reason: string | null; warnings: EligibilityWarning[] }
export interface TradeOptions {
  respond: Record<string, SwapOption[]>;
  claim: Record<string, ClaimOption>;
}
export interface SwapPartner { userId: string; shifts: SwapOption[] }

export interface Assignment extends Slot {
  userId: string;
}

// One seat on a shift held by a contractor, who isn't a person in the system
// (GLOSSARY.md). Neither an assignment nor unfilled: the generator leaves it
// alone, and it is never traded and never settled. Like assignments, the same
// date and shift type may appear more than once (one per seat). `label` is the
// contractor's name; none (null) shows as "Contractor" (see contractorLabel).
export interface ContractorShift extends Slot {
  label: string | null;
}

// Who holds a seat, as an admin reassign names its source and target: a
// person, a contractor (by label; as a source, a left-out label means any
// contractor shift on the seat), or no one (open).
export type SeatHolder =
  | { kind: 'person'; userId: string }
  | { kind: 'contractor'; label?: string | null }
  | { kind: 'open' };

// A person's extra-day election for one schedule: vacation days elected per
// vacation year (keyed by the year, e.g. "2026"), plus incentive days.
export interface ExtraElection {
  vacationByYear: Record<string, number>;
  incentive: number;
}

// Why a vacation charge was made. `legacy` charges were migrated from the old
// per-schedule counts and are dated on their schedule's start date.
export type VacationChargeCause = 'shortfall' | 'giveaway' | 'legacy';

// One vacation day taken from a person's year balance. It belongs to the
// vacation year of the day it covers (`date`).
export interface VacationCharge {
  userId: string;
  date: string; // "YYYY-MM-DD"
  cause: VacationChargeCause;
}

export interface PreferenceStats {
  asks: Record<string, number>;
  median: number;
}

// The fields produced/consumed while a schedule is being generated or
// recomputed — a superset of what's persisted minus the identity fields.
export interface ScheduleDraft {
  startDate: string;
  endDate: string;
  userIds: string[];
  // The schedule's included shift types (GLOSSARY.md): a shift type left out
  // has no shifts in it. Absent only on data predating the field, read as
  // every shift type (see includedShiftTypes).
  shiftTypeIds?: string[];
  // Each included person's required shifts and shift maximum for this
  // schedule (ADR 0006), keyed by user id: the generator and settlement read
  // only these, never the person's usual values. Absent only on data
  // predating the field, read as the person's own values (see
  // personOnSchedule); loading and the migration fill it in.
  personValues?: Record<string, PersonValues>;
  assignments: Assignment[];
  unfilled: Slot[];
  // Seats held by contractors. Absent only on data predating the field, read
  // as none.
  contractorShifts?: ContractorShift[];
  counts?: Record<string, number>;
  warnings?: string[];
  // Each included person's overnight share and overnight target, keyed by
  // user id (admin-only, like counts and warnings). The target is fixed when
  // the schedule is built; re-summaries keep it. Absent on data predating it.
  overnightShares?: Record<string, OvernightShare>;
  vacationCharges?: VacationCharge[];
  extraElections?: Record<string, ExtraElection>;
  preferenceStats?: PreferenceStats;
}

// One person's overnight share on a schedule: the overnight counting shifts
// they hold, of all the counting shifts they hold (standby shifts left out),
// that share (0 when they hold none) and their overnight target, both
// fractions from 0 to 1.
export interface OvernightShare extends OvernightSeats {
  share: number;
  target: number;
}

// Overnight counting shifts and all counting shifts: a block's seats, or the
// shifts one person holds. Standby shifts count for neither.
export interface OvernightSeats {
  overnight: number;
  counting: number;
}

// A person's required shifts and shift maximum on one schedule: each a whole
// number ≥ 0, or null for none (no requirement / no maximum). A maximum of 0
// also means no maximum, as in the roster.
export interface PersonValues {
  requiredShifts: number | null;
  shiftMaximum: number | null;
}

// What the build-schedule modal sends on Run (POST /api/schedules): the
// block, the included shift types, the included people with their
// required shifts and shift maximum for this schedule (both required; null is
// none) and the contractor shifts (a blank or missing label is none).
export interface BuildPerson extends PersonValues {
  userId: string;
}
export interface BuildScheduleRequest {
  blockIndex: number;
  shiftTypeIds: string[];
  people: BuildPerson[];
  contractorShifts?: (Slot & { label?: string | null })[];
}

// What the modal sends on a Rebuild's Run (POST /api/schedules/:id/rebuild):
// the same choices as a Build, for the schedule's own block, plus the
// version the modal pre-filled from and whether the admin acknowledged what
// the rebuild discards (see rebuildDiscards).
export interface RebuildScheduleRequest extends Omit<BuildScheduleRequest, 'blockIndex'> {
  expectedVersion: number;
  acknowledgedDiscards: boolean;
  // Outside shifts recorded in the modal that clash only with the schedule
  // being rebuilt (#149): held until the rebuild is saved, dropped on cancel.
  heldOutsideShifts?: HeldOutsideShift[];
}

// An outside shift held in a rebuild, as the modal keeps and sends it.
export type HeldOutsideShift = Pick<OutsideShift, 'userId' | 'date' | 'outsideShiftTypeId'>;

export interface Schedule extends ScheduleDraft {
  id: string;
  createdAt: string;
  // Bumped whenever anything on the schedule changes (assignments, contractor
  // shifts, its trades, extra-day elections, settlement); a Rebuild is
  // refused when it no longer matches the version it pre-filled from. Data
  // predating the field is at 1: loading (normalizeDb, the MySQL row) fills it.
  version: number;
}

export interface TradeResponse {
  userId: string;
  date: string;
  shiftTypeId: string;
  at: string;
}

export interface Trade {
  id: string;
  scheduleId: string;
  type: TradeType;
  status: TradeStatus;
  fromUserId: string;
  offered: Slot;
  toUserId: string | null;
  requested: Slot | null;
  responses: TradeResponse[];
  claimedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Notification {
  id: string;
  userId: string;
  message: string;
  tradeId?: string;
  read: boolean;
  dismissed?: boolean;
  createdAt: string;
}

export interface Meta {
  rotationCursor: number;
}

export interface Db {
  users: User[];
  roles: RoleTag[];
  shiftTypes: ShiftType[];
  settings: Settings;
  timeOff: TimeOff[];
  schedules: Schedule[];
  trades: Trade[];
  notifications: Notification[];
  awayTime: AwayTime[];
  holidays: Holiday[];
  meta: Meta;
  // Outside shift types (ADR 0010), kept apart from shift types. Absent only
  // on data predating them: loading fills it in.
  outsideShiftTypes?: OutsideShiftType[];
  // Outside shifts (GLOSSARY.md), the same way: absent only on older data.
  outsideShifts?: OutsideShift[];
  // Agent passes running or waiting for an admin's choice, at most one per
  // schedule block (#123). Never sent to employees. Absent only on data
  // predating the field: loading fills it in.
  agentRuns?: AgentRun[];
  // Every agent pass an admin decided (#128): with the schedule it saved, or
  // on its block when nothing was saved. Admins only, read from their own
  // route (GET /api/agent-run-logs), never from /api/state or a tab.
  agentRunLogs?: AgentRunLog[];
}

// ---------------------------------------------------------------------------
// The agent pass (ADR 0007, GLOSSARY.md)
// ---------------------------------------------------------------------------

// A generator draft (server/generatorDraft.ts): the schedule as the generator
// built it for a Build or Rebuild, not yet saved.
export interface GeneratorDraft {
  // The unsaved schedule: what saving stores. A Build's has a new id and
  // version 1; a Rebuild's keeps the old schedule's id, one version on.
  schedule: Schedule;
  // The schedule a Rebuild replaces (its id and the version the draft was
  // made from), or null for a Build.
  replaces: { id: string; version: number } | null;
  // Where saving moves the rotation cursor.
  nextRotationCursor: number;
  // A fingerprint of everything the build read (see draftFingerprint): saving
  // is refused when the data no longer matches it.
  fingerprint: string;
  // A Rebuild's held outside shifts (#149): the generator and the agent's
  // moves plan around them, and saving stores them with the schedule.
  heldOutsideShifts?: OutsideShift[];
}

// A move on an unsaved draft (server/draftMoves.ts).
export type DraftMove =
  // Reassign a seat: from a person, or open, to another person.
  | { kind: 'reassign'; date: string; shiftTypeId: string; from: SeatHolder; to: SeatHolder }
  // Swap two assignments between the two people holding them.
  | { kind: 'swap'; first: Assignment; second: Assignment };

// A move the agent proposed, with its reason; a rejected one also carries
// the blocking reason the server gave back.
export interface AgentMove {
  move: DraftMove;
  reason: string;
}
export interface RejectedAgentMove extends AgentMove {
  blockingReason: string;
}

// running: the agent is at work. finished: it stopped and the preview is
// ready. failed: it stopped on an error (or a server restart): any valid
// moves made are kept, and the generator draft can always be saved.
export type AgentRunStatus = 'running' | 'finished' | 'failed';

// The Claude models an agent pass may run on (shared/agentSettings.ts).
export type AgentModel = 'claude-opus-5-5' | 'claude-sonnet-5-5';

// What a run may spend: proposed moves, agent turns (one Claude request
// each) and wall-clock minutes. Reaching one stops the run.
export interface AgentLimits {
  moves: number;
  turns: number;
  minutes: number;
}

// Tokens a run used, summed over its requests, as Anthropic reported them.
// input excludes cache reads and writes, which are counted apart.
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// One agent pass on a schedule block, from start until an admin saves the
// agent version or the generator draft, or discards it.
export interface AgentRun {
  id: string;
  // The block, as the draft's dates: one run per block, keyed by startDate.
  startDate: string;
  endDate: string;
  status: AgentRunStatus;
  startedBy: string; // user id
  startedAt: string; // ISO timestamp
  draft: GeneratorDraft;
  // The agent version so far: the draft's schedule with these assignments
  // and open shifts (moves change nothing else).
  assignments: Assignment[];
  unfilled: Slot[];
  moves: AgentMove[];
  rejected: RejectedAgentMove[];
  // Why the run stopped short, in words for the admin; null if it didn't.
  error: string | null;
  // What the run was started with (always from the app defaults unless the
  // admin changed them for this run), and the tokens it has used so far.
  model: AgentModel;
  limits: AgentLimits;
  // Run instructions as the admin wrote them, names and all ('' for none):
  // the agent is sent them with names swapped for opaque ids. Kept on this
  // run only, never carried into the next.
  runInstructions?: string;
  tokens: TokenUsage;
}

// How an agent pass ended: an admin saved the agent version or the generator
// draft, or discarded it; a failed run that was discarded is logged as failed.
export type AgentRunOutcome = 'saved agent version' | 'saved draft' | 'discarded' | 'failed';

// The record of one agent pass (#128), written when an admin decides it, so
// admins can audit what the agent did. Never sent to employees (ADR 0002).
export interface AgentRunLog {
  id: string;
  runId: string;
  // The schedule the decision saved (deleted with it), or null when nothing
  // was saved: then the log is kept on its block (startDate).
  scheduleId: string | null;
  startDate: string;
  endDate: string;
  startedBy: string; // user id
  startedAt: string; // ISO timestamp
  model: AgentModel;
  limits: AgentLimits;
  runInstructions: string | null;
  // Moves worded with names (the admin's view), as the preview shows them.
  moves: AgentMove[];
  rejected: RejectedAgentMove[];
  // The final comparison of the agent version with the generator draft.
  comparison: { draft: VersionMetrics; agentVersion: VersionMetrics; brokenLimits: string[] };
  outcome: AgentRunOutcome;
  // Why the run stopped short, if it did.
  error: string | null;
  decidedBy: string; // user id
  decidedAt: string; // ISO timestamp
  tokens: TokenUsage;
}

// Of some days off a person asked for, how many a version keeps them off.
export interface DaysOffHonoured {
  honoured: number;
  of: number;
}

// A side of the preview: the figures the admin compares (#126), each worked
// out from the generator's own figures (generatorFigures) and the schedule
// summary's definitions. See versionMetrics in server/neverWorse.ts.
export interface VersionMetrics {
  // Days off asked for that the version keeps free of any shift, by claim
  // strength: preferred-off days at full claim (the person's preference
  // standing), preferred-off days past the outlier cap (demoted), and
  // unaffordable must-off days (the strongest claim).
  preferredOffHonoured: { full: DaysOffHonoured; demoted: DaysOffHonoured; unaffordableMustOff: DaysOffHonoured };
  openShifts: number;
  vacationCharges: number;
  // The team's total uncovered shortfall (GLOSSARY.md).
  uncoveredShortfall: number;
  // Everyone's distance from their overnight target, in shifts, added up.
  overnightTargetDistance: number;
  // Days someone works a different shift type from the day before, within
  // a stretch of consecutive worked days.
  runSwitches: number;
  // Fewest to most workable holidays anyone included has worked this
  // calendar year, this block included.
  holidaySpread: { fewest: number; most: number };
}

// What an admin sees of an agent run (GET /api/agent-runs): the run without
// its draft's internals, both sides' figures, and whether the agent version
// may be saved.
export interface AgentRunPreview {
  id: string;
  startDate: string;
  endDate: string;
  status: AgentRunStatus;
  startedBy: string;
  startedAt: string;
  error: string | null;
  // The schedule a Rebuild replaces, or null for a Build.
  replaces: string | null;
  moves: AgentMove[];
  rejected: RejectedAgentMove[];
  draft: VersionMetrics;
  agentVersion: VersionMetrics;
  // The never-worse comparison of the agent version with the draft: which
  // limits it breaks, in words (empty when it keeps them all).
  brokenLimits: string[];
  // Finished (or failed) with moves that keep every never-worse limit.
  canSaveAgentVersion: boolean;
  // "Couldn't match a name: '…'" for each name in the run instructions that
  // was sent as written, not as an opaque id.
  instructionWarnings: string[];
  // How many of the shift types the run included have been retired since it
  // started (ADR 0009): its draft can no longer be saved, and running the
  // pass again leaves them out.
  retiredShiftTypes: number;
}

// What GET /api/state returns: the whole db plus a derived, never-persisted map.
// fullDays: on tab reads that carry must-off days, the dates that are full (ADR 0002).
export type AppState = Db & { preferenceStandings?: Record<string, number>; fullDays?: string[] };

// What the Anthropic API key routes return (ADR 0008): whether a key is set and
// its last four characters, never the key itself.
export type ApiKeyStatus =
  | { state: 'none' }
  | { state: 'set'; last4: string }
  | { state: 'unreadable' }; // stored, but APP_SECRET is missing or changed
