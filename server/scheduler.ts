// Schedule generation: expands shift types into concrete slots over the date
// range, fills them greedily day by day, repairs shortfalls (single-hop moves,
// then bounded rescue chains), retries open shifts and settles vacation charges.
//
// Who may take a slot is decided by the eligibility module (./eligibility.ts)
// with the generator's policy. The soft goals, the greedy tie-break order,
// tunables, caveats and known gaps are written up in
// docs/scheduler-algorithm.md; keep it in step with changes here.
//
// All dates are wall-clock dates at the scheduled location; the server is
// assumed to run in (or be configured for) that location's timezone.

import { addDaysLocal } from '../shared/blocks.js';
import { scheduleCapacity, seatsLeftOpen } from '../shared/capacity.js';
import { holidayDatesInRange } from '../shared/holidays.js';
import { contractorShiftsOf, includedShiftTypes, scheduleSlots, withoutContractorShifts } from '../shared/slots.js';
import {
  isCountingShiftType, mustOffInRange, personOnSchedule, requiredShifts, shortfall, vacationCharged,
  vacationYearsOf, yearBalance, settlePerson, settleSchedule, type Settlement,
} from '../shared/settlement.js';
import type {
  Assignment, ContractorShift, Db, OvernightSeats, OvernightShare, PersonValues, PreferenceStats, Schedule, ScheduleDraft, ShiftType, Slot, TimeOff,
  User,
} from '../shared/types.js';
import { checkEligibility, GENERATOR_POLICY, GREEDY_PASS_POLICY, indexedHeldShifts, isOvernight } from './eligibility.js';
import { isAway, isSchedulableDay, outsideShiftFactsOf, schedulableDays, unaffordableMustOffDays } from '../shared/dayFacts.js';
import type { HeldShifts } from './eligibility.js';
import type { DayFacts } from '../shared/dayFacts.js';
import { OVERNIGHT_TOLERANCE, overnightShare, overnightTargets } from './overnightTargets.js';

// --- preference anti-gaming constants ---
// Claim strength of a preferred day demoted by the outlier cap: below the
// lowest possible standing (0.5) but above "no preference" (0).
export const DEMOTED_CLAIM = 0.25;
// Claim strength of an unaffordable must-off day (the person asked for more
// must-off days in the block than their year balance covers): stronger than
// any normal preference (standings cap at 1.25), but schedulable over when
// coverage truly requires it.
export const STRONG_CLAIM = 2.0;
const STANDING_MIN = 0.5;
const STANDING_MAX = 1.25;
const STANDING_BLEND = 0.3; // weight of the newest block in the moving average
const EARLIER_BLOCKS = 6; // how many earlier blocks feed a person's standing
const MEDIAN_FLOOR = 2; // asks at or below this are neutral even on a quiet roster
// How many donor shifts single-hop repair and each rescue-chain step try.
const REPAIR_FAN_OUT = 8;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// A Map whose `.get` is typed non-optional. These internal maps are always
// keyed by every employee before they're read, so threading `| undefined`
// (and `!`) through the scheduling arithmetic would be pure noise. `gmap`
// builds one; reads of an absent key still return undefined at runtime, which
// the algorithm never does.
type Get<V> = Omit<Map<string, V>, 'get'> & { get(key: string): V };
const gmap = <V>(entries: [string, V][] = []): Get<V> =>
  new Map<string, V>(entries) as unknown as Get<V>;

// Per-candidate run/recovery signals computed while filling one slot.
interface Sig {
  sticky: number;
  eligible: number;
  atCap: number;
  typeCnt: number;
  stCnt: number;
  lookahead: number;
  rec: number;
}

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function ymdLocal(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function* eachDate(startDate: string, endDate: string): Generator<string> {
  const d = new Date(startDate + 'T00:00:00');
  const end = new Date(endDate + 'T00:00:00');
  while (d <= end) {
    yield ymdLocal(d);
    d.setDate(d.getDate() + 1);
  }
}


const prevDay = (date: string) => addDaysLocal(date, -1);
const nextDay = (date: string) => addDaysLocal(date, 1);

// --- shift "runs": keeping one person on a shift type several days running ---
// Grouping is active for a shift type only when the admin sets a run target
// (minRun > 1 or a finite maxRun); otherwise the scheduler behaves as before.
export function isGrouped(st: { minRun?: number; maxRun?: number | null }) {
  const min = Number(st?.minRun) || 1;
  const max = Number(st?.maxRun);
  return min > 1 || (Number.isFinite(max) && max > 0);
}
export function runBounds(st: { minRun?: number; maxRun?: number | null }) {
  const min = Math.max(1, Number(st?.minRun) || 1);
  const maxRaw = Number(st?.maxRun);
  const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.max(min, maxRaw) : Infinity;
  return { min, max };
}

// Consecutive days the user worked `shiftTypeId` ending the day before `date`.
function runLengthBefore(byDate: Map<string, Assignment>, shiftTypeId: string, date: string) {
  let len = 0;
  let cur = prevDay(date);
  for (;;) {
    const a = byDate.get(cur);
    if (!a || a.shiftTypeId !== shiftTypeId) break;
    len++;
    cur = prevDay(cur);
  }
  return len;
}

// Recovery days owed after a stretch of consecutive worked days: a short run
// (2-4 days) earns 1 full day off, a long run (5+) earns 2. Soft — coverage
// still wins when nobody rested can take the slot.
export function recoveryNeed(streakLen: number) {
  if (streakLen >= 5) return 2;
  if (streakLen >= 2) return 1;
  return 0;
}

// Users the admin marked as schedulable for this block (older schedules
// without the field include everyone).
export function includedUsers(db: Db, schedule: { userIds?: string[] | null }): User[] {
  const ids = schedule.userIds;
  if (!Array.isArray(ids)) return db.users;
  return db.users.filter((u) => ids.includes(u.id));
}

function median(nums: number[]) {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

type Block = { startDate: string; endDate: string; userIds?: string[] | null };

// Preferred-day requests a user filed inside the block, in the order they
// originally requested them (timeOff array order = insertion order).
function prefsInRange(db: Db, userId: string, { startDate, endDate }: Block) {
  return db.timeOff.filter(
    (t) =>
      t.userId === userId &&
      t.type === 'preferred' &&
      t.date >= startDate &&
      t.date <= endDate
  );
}

// How many preferred-off days each included user asked for in the block.
function askCounts(db: Db, { startDate, endDate, userIds }: Block) {
  const users = includedUsers(db, { userIds });
  const asks: Record<string, number> = {};
  for (const u of users) asks[u.id] = prefsInRange(db, u.id, { startDate, endDate }).length;
  return { users, asks };
}

// The roster figures behind the outlier cap and heavy askers: for each included
// user, their own preferred-off ask count, plus the mean and standard deviation
// of *everyone else's* asks in the block. The SD is floored at 1 day, so a
// quiet roster doesn't make a 1-day difference look huge. Needs at least 2
// people; with fewer there is no one to compare against, so it returns [].
export function rosterFigures(db: Db, block: Block): { user: User; asks: number; mean: number; sd: number }[] {
  const { users, asks } = askCounts(db, block);
  if (users.length < 2) return [];
  return users.map((u) => {
    const others = users.filter((x) => x.id !== u.id).map((x) => asks[x.id]);
    const mean = others.reduce((a, b) => a + b, 0) / others.length;
    const sd = Math.sqrt(others.reduce((a, b) => a + (b - mean) ** 2, 0) / others.length);
    return { user: u, asks: asks[u.id], mean, sd: Math.max(sd, 1) };
  });
}

// Outlier cap for a block: per included user, threshold = everyone else's
// average + 4 × max(standard deviation, 1 day), from rosterFigures. Asks
// beyond the threshold are demoted (not voided). Also returns the raw ask
// snapshot stored on the schedule so long-term standing can be derived later.
export function computeCaps(db: Db, block: Block) {
  const { asks } = askCounts(db, block);
  const med = median(Object.values(asks));

  const caps: Record<string, number> = {}; // userId -> how many of their asks keep full strength
  const warnings: string[] = [];
  for (const { user: u, asks: n, mean, sd } of rosterFigures(db, block)) {
    const threshold = mean + 4 * sd;
    if (n > threshold) {
      caps[u.id] = Math.floor(threshold);
      warnings.push(
        `${u.name} asked for ${n} preferred days (roster norm ${med}); the first ${caps[u.id]} kept full priority.`
      );
    }
  }
  return { stats: { asks, median: med }, caps, warnings };
}

// How many standard deviations above the roster mean someone's preferred-off
// ask count must be before their preferred days become consumable for charge
// avoidance (a heavy asker's days may be pulled in a rescue chain; a modest
// asker's days stay protected). Tune here.
export const HEAVY_ASKER_STDDEV = 2;

// Reads the same rosterFigures as computeCaps, but against a lower threshold
// (k standard deviations, default 2 vs the cap's 4) and returns a plain
// membership set rather than a per-user cap count.
export function heavyAskers(db: Db, block: Block, k: number = HEAVY_ASKER_STDDEV): Set<string> {
  const heavy = new Set<string>();
  for (const { user, asks, mean, sd } of rosterFigures(db, block)) {
    if (asks > mean + k * sd) heavy.add(user.id);
  }
  return heavy;
}

// The earlier blocks of the block starting `startDate`: saved schedules that
// end before it starts, oldest block first. A later block built first isn't
// one, whenever it was built.
export function earlierBlocks<S extends { startDate: string; endDate: string }>(schedules: S[], startDate: string): S[] {
  return schedules
    .filter((s) => s.endDate < startDate)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

// Long-term preference standing, derived on demand from the ask snapshots of
// saved schedules (never stored as a running counter, so deleting a
// schedule or a Rebuild self-corrects). 1.0 is neutral; chronic over-askers
// sink toward 0.5, people who rarely ask drift up to 1.25. Blocks are taken in
// block-date order, never build order, so a Rebuild isn't the newest block.
// Given `startDate`, only the earlier blocks of the block starting then count;
// without it, every saved block does (someone's standing as of now).
type StandingBlock = { startDate: string; endDate: string; preferenceStats?: PreferenceStats };
export function preferenceStandings(db: { users: User[]; schedules?: StandingBlock[] }, startDate?: string): Record<string, number> {
  const all = db.schedules || [];
  const sorted = (startDate === undefined ? [...all].sort((a, b) => a.startDate.localeCompare(b.startDate)) : earlierBlocks(all, startDate))
    .filter((s) => s.preferenceStats);
  const out: Record<string, number> = {};
  for (const u of db.users) {
    let standing = 1.0;
    const mine = sorted.filter((s) => u.id in s.preferenceStats!.asks).slice(-EARLIER_BLOCKS);
    for (const s of mine) {
      const ratio = clamp(
        s.preferenceStats!.asks[u.id] / Math.max(s.preferenceStats!.median, MEDIAN_FLOOR),
        0,
        3
      );
      const signal = 1.5 - ratio / 2;
      standing = clamp(
        (1 - STANDING_BLEND) * standing + STANDING_BLEND * signal,
        STANDING_MIN,
        STANDING_MAX
      );
    }
    out[u.id] = standing;
  }
  return out;
}

// Claim strength of each preferred day for scheduling: 0 = no preference,
// DEMOTED_CLAIM = over-cap excess, otherwise the user's standing. Higher
// claims are violated last.
export function preferenceClaims(db: Db, { startDate, endDate, userIds }: Block, caps: Record<string, number>, standings: Record<string, number>) {
  const claims = new Map<string, number>();
  for (const u of includedUsers(db, { userIds })) {
    const prefs = prefsInRange(db, u.id, { startDate, endDate });
    const cap = caps[u.id] ?? Infinity;
    prefs.forEach((t, i) => {
      claims.set(`${u.id}|${t.date}`, i < cap ? standings[u.id] : DEMOTED_CLAIM);
    });
  }
  return claims;
}

// The generator's charge-risk model: the shared settlement's per-person step
// (settlePerson), read live from the schedule as it is built. Each person's
// shortfall against their required shifts is covered by the must-off days
// they haven't worked, so mid-build it predicts the charges the final settle
// (settleSchedule, the same step) will make: prediction and settlement can't
// disagree. A schedule being built has no giveaway or legacy charges and no
// elections yet.
export function chargeModel({ required, counting, mustOffDates, worked, yearBalance }: {
  required: (uid: string) => number;
  counting: (uid: string) => number;
  mustOffDates: (uid: string) => string[];
  worked: (uid: string, date: string) => boolean;
  yearBalance: (uid: string) => (year: number) => number;
}) {
  // `override` asks the same question about a different shortfall.
  const shortfallChargesOf = (uid: string, override: { required?: number; counting?: number } = {}) =>
    settlePerson({
      required: override.required ?? required(uid),
      counting: override.counting ?? counting(uid),
      fixed: [],
      mustOffDates: mustOffDates(uid),
      worked: (date) => worked(uid, date),
      yearBalance: yearBalance(uid),
    }).shortfallCharges;
  return {
    // Vacation days the person would be charged if the schedule ended now.
    predictedCharge: (uid: string) => shortfallChargesOf(uid).length,
    // Could a shortfall be charged to this person right now? True when they
    // have an unworked must-off day in a vacation year with balance left:
    // the same calculation, asked about a one-shift shortfall. False means
    // any shortfall they end with is an uncovered shortfall.
    couldBeCharged: (uid: string) => shortfallChargesOf(uid, { required: 1, counting: 0 }).length > 0,
  };
}

// Re-settles a saved schedule after its assignments changed (ADR 0004) and
// stores the result: its vacation charges, and its extra-day elections when
// it keeps any. `settled` is a dry run of exactly these assignments the
// caller already checked (a claimed giveaway's, with its charge); without
// it the schedule is settled afresh. Returns the settlement, for callers
// that tell people what changed.
export function resettle(db: Db, schedule: Schedule, settled: Settlement = settleSchedule(db, schedule)): Settlement {
  schedule.vacationCharges = settled.vacationCharges;
  if (schedule.extraElections) schedule.extraElections = settled.extraElections;
  return settled;
}

// A block's overnight and counting seats, for its roster overnight share
// (overnight ÷ counting). `slots` are the seats left once contractor shifts
// are taken out; standby seats count for neither.
export function overnightSeats(slots: Slot[], shiftById: Record<string, ShiftType | undefined>): OvernightSeats {
  let counting = 0, overnight = 0;
  for (const slot of slots) {
    const st = shiftById[slot.shiftTypeId];
    if (!st || !isCountingShiftType(st)) continue;
    counting++;
    if (isOvernight(st)) overnight++;
  }
  return { overnight, counting };
}

// An overnight shift that counts toward required shifts (standby ones don't
// count toward an overnight share).
const isOvernightCountingShift = (st: ShiftType | undefined) => !!st && isCountingShiftType(st) && isOvernight(st);

// Each person's overnight target in a block, from their overnight preference
// and their required shifts on the schedule (`people` are as the schedule
// sees them: personOnSchedule). Worked out once per build, before the greedy
// pass. See overnightTargets.
function overnightTargetsFor(
  people: User[], slots: Slot[], shiftById: Record<string, ShiftType | undefined>
): Record<string, number> {
  return overnightTargets(
    people.map((u) => ({ id: u.id, preference: u.overnightPreference ?? null, requiredShifts: requiredShifts(u) })),
    overnightSeats(slots, shiftById)
  );
}

// What summarizeSchedule works out from a schedule's assignments.
export interface ScheduleSummary {
  counts: Record<string, number>;
  warnings: string[];
  overnightShares: Record<string, OvernightShare>;
}

// Puts a summary on a schedule (or a generated result), replacing the old one.
// Every summary goes through here: after generation, reassigns and trades.
export function applySummary<S extends object>(schedule: S, summary: ScheduleSummary): S & ScheduleSummary {
  return Object.assign(schedule, {
    counts: summary.counts, warnings: summary.warnings, overnightShares: summary.overnightShares,
  });
}

// Recomputes counts, warnings and overnight shares from a schedule's current
// assignments. Used after generation and after manual reassignments.
export function summarizeSchedule(db: Db, schedule: ScheduleDraft): ScheduleSummary {
  const preferred = new Set(
    db.timeOff.filter((t) => t.type === 'preferred').map((t) => `${t.userId}|${t.date}`)
  );
  const stById: Record<string, ShiftType> = Object.fromEntries(db.shiftTypes.map((s) => [s.id, s]));
  const counts: Record<string, number> = Object.fromEntries(db.users.map((u) => [u.id, 0]));
  const overnightCounts: Record<string, number> = Object.fromEntries(db.users.map((u) => [u.id, 0]));
  for (const a of schedule.assignments) {
    const st = stById[a.shiftTypeId];
    if (a.userId in counts && isCountingShiftType(st)) counts[a.userId]++;
    if (a.userId in counts && isOvernightCountingShift(st)) overnightCounts[a.userId]++;
  }

  const warnings: string[] = [];
  for (const slot of schedule.unfilled) {
    const st = db.shiftTypes.find((s) => s.id === slot.shiftTypeId);
    warnings.push(
      `Open shift: ${st ? st.name : slot.shiftTypeId} on ${slot.date} — no one available. Consider a contractor shift or reassigning.`
    );
  }
  // Days with a seat an employee could take: as the generator sees them,
  // without the seats contractor shifts hold (a fully contracted day has none).
  const seats = withoutContractorShifts(scheduleSlots(db, schedule), contractorShiftsOf(schedule));
  const shiftDates = new Set(seats.map((s) => s.date));
  // Each included person's overnight share of the counting shifts they hold,
  // next to their overnight target. No warning when they're far from it. A
  // schedule keeps the targets it was built with, so a later change to
  // someone's overnight preference only affects schedules built afterwards;
  // a draft (or a schedule predating them) works them out now.
  const included = includedUsers(db, schedule).map((p) => personOnSchedule(schedule, p));
  const targets = overnightTargetsFor(included, seats, stById);
  const overnightShares: Record<string, OvernightShare> = Object.fromEntries(included.map((u) => {
    const held = { overnight: overnightCounts[u.id] || 0, counting: counts[u.id] || 0 };
    return [u.id, overnightShare(held, schedule.overnightShares?.[u.id]?.target ?? targets[u.id])];
  }));
  for (const u of includedUsers(db, schedule).map((p) => personOnSchedule(schedule, p))) {
    // Vacation days charged for this schedule cover shortfall; warn only on
    // the uncovered shortfall.
    const required = requiredShifts(u);
    const charge = vacationCharged(schedule, u.id);
    const residual = shortfall(db, schedule, u) - charge;
    if (residual > 0) {
      const covered = charge > 0 ? `, ${charge} covered by vacation day${charge === 1 ? '' : 's'}` : '';
      warnings.push(
        `${u.name} has ${counts[u.id] || 0} of ${required} required shifts${covered} — ${residual} short.`
      );
    }
    // Charge diagnostics: how much of a charge was structurally unavoidable
    // (not enough schedulable days at all to reach the requirement) versus
    // unresolved for other reasons (most notably, protected preferred-off
    // days the generator wouldn't override). This doesn't affect the charge
    // itself — the charges are untouched — it only explains it. Schedulable
    // days are counted the way the generator's look-ahead counts them, with
    // affordability recomputed live (without this schedule's own charges).
    if (charge > 0) {
      const schedulable = schedulableDays(db, u, schedule, shiftDates);
      const unavoidable = clamp(required - schedulable, 0, charge);
      const unresolved = charge - unavoidable;
      if (unavoidable > 0 || unresolved > 0) {
        const parts: string[] = [];
        if (unavoidable > 0) {
          parts.push(
            `${unavoidable} unavoidable (only ${schedulable} schedulable day${schedulable === 1 ? '' : 's'} for ${required} required)`
          );
        }
        if (unresolved > 0) {
          parts.push(`${unresolved} unresolvable without overriding protected preferred days`);
        }
        warnings.push(
          `${u.name} charged ${charge} vacation day${charge === 1 ? '' : 's'}: ${parts.join(', ')}.`
        );
      }
    }
  }
  for (const a of schedule.assignments) {
    if (preferred.has(`${a.userId}|${a.date}`)) {
      const u = db.users.find((x) => x.id === a.userId);
      warnings.push(`${u ? u.name : a.userId} was scheduled on ${a.date} despite preferring it off.`);
    }
  }
  // Quality-of-life: flag returns that cut into post-stretch recovery days
  // (1 day off owed after a 2-4 day stretch, 2 days after 5+). Soft — these
  // happen when coverage left no rested alternative.
  const datesByUser: Record<string, string[]> = {};
  for (const a of schedule.assignments) (datesByUser[a.userId] ||= []).push(a.date);
  const dayDiff = (a: string, b: string) =>
    Math.round((new Date(b + 'T00:00:00').getTime() - new Date(a + 'T00:00:00').getTime()) / 86400000);
  for (const [uid, dates] of Object.entries(datesByUser)) {
    const u = db.users.find((x) => x.id === uid);
    if (!u) continue;
    dates.sort();
    // collapse into stretches of consecutive days
    const stretches: { start: string; end: string; len: number }[] = [];
    let start = dates[0], prev = dates[0];
    for (const d of dates.slice(1)) {
      if (dayDiff(prev, d) === 1) { prev = d; continue; }
      stretches.push({ start, end: prev, len: dayDiff(start, prev) + 1 });
      start = prev = d;
    }
    stretches.push({ start, end: prev, len: dayDiff(start, prev) + 1 });
    for (let i = 1; i < stretches.length; i++) {
      const rest = dayDiff(stretches[i - 1].end, stretches[i].start) - 1;
      const need = recoveryNeed(stretches[i - 1].len);
      if (rest < need) {
        warnings.push(
          `${u.name} returns on ${stretches[i].start} with only ${rest} day${rest === 1 ? '' : 's'} off after a ${stretches[i - 1].len}-day stretch (ideally ${need}).`
        );
      }
    }
  }
  warnings.push(...computeCaps(db, schedule).warnings);
  return { counts, warnings, overnightShares };
}

// The block a build is for, as generateSchedule and generatorFigures take it.
export interface GeneratorBlock {
  startDate: string; endDate: string; userIds?: string[]; shiftTypeIds?: string[];
  personValues?: Record<string, PersonValues>; contractorShifts?: ContractorShift[];
}

// The generator's own figures for a block, worked out before it fills any
// seat: who it schedules and what each person owes and asked for. The
// generator steers by these; the agent-pass preview (and the agent, #124)
// reuse them rather than re-deriving them (ADR 0007). Keyed by user id;
// claim and unaffordable keys are `userId|date`. Plain data: nothing in it
// changes as seats are filled.
export interface GeneratorFigures {
  // Included people as the schedule sees them (personOnSchedule).
  people: User[];
  // The seats the generator fills: the block's slots less contractor shifts.
  seats: Slot[];
  // Required shifts: the requirement set on the schedule (ADR 0012).
  required: Record<string, number>;
  // Must-off days in the block, per person.
  mustOffDates: Record<string, string[]>;
  // Year balances (floored at 0) before this block, per person per vacation year.
  balances: Record<string, Record<number, number>>;
  // Must-off days the person's balance can't cover, keyed `userId|date`.
  unaffordable: Set<string>;
  // Preferred-off asks per person in the block and their median (stored on
  // the schedule as preferenceStats).
  stats: PreferenceStats;
  // How many of each over-asker's preferred-off days keep full claim (the outlier cap).
  caps: Record<string, number>;
  // Preference standing as of the block's start.
  standings: Record<string, number>;
  // Claim strength per `userId|date`: the person's standing for a
  // preferred-off day, DEMOTED_CLAIM past the outlier cap, STRONG_CLAIM for
  // an unaffordable must-off day.
  claims: Map<string, number>;
  // Overnight targets.
  overnightTargets: Record<string, number>;
  // Workable holidays in the block's calendar year (and any cross-year tail).
  holidayDates: Set<string>;
  // Workable holidays each person worked in earlier blocks this calendar year.
  holidaysBefore: Record<string, number>;
  // settings.holidaysRequiredPerYear.
  holidaysRequired: number;
  // Pacing (GLOSSARY.md "Pacing"): per person, the most counting shifts they
  // may hold through each date of the block, keyed by date. Null when the
  // capacity check leaves no seat open (shared/capacity.ts): nothing is paced.
  pacing: Record<string, Record<string, number>> | null;
}

// Pacing's allowance for a run: the longest finite maximum run among the
// counting shift types, or, if none has one, the longest minimum run; at
// least 1.
function pacingBuffer(countingTypes: ShiftType[]): number {
  const bounds = countingTypes.map(runBounds);
  const maxRuns = bounds.map((b) => b.max).filter(Number.isFinite);
  return Math.max(1, ...(maxRuns.length ? maxRuns : bounds.map((b) => b.min)));
}

// Each person's pace through the block: through date d they may hold
// ceil(required × share) + buffer counting shifts, where the share is their
// schedulable days up to and including d over their schedulable days in the
// whole block. Measured against their own schedulable days, someone with
// must-off days late in the block isn't held back early in it.
function pacingFor(
  people: User[], required: Record<string, number>, buffer: number, dates: string[],
  schedulableOn: (u: User) => (date: string) => boolean
): Record<string, Record<string, number>> {
  return Object.fromEntries(people.map((u) => {
    const days = dates.map(schedulableOn(u));
    const total = days.filter(Boolean).length;
    let sofar = 0;
    return [u.id, Object.fromEntries(dates.map((d, i) => {
      if (days[i]) sofar++;
      const share = total ? sofar / total : 1;
      return [d, Math.ceil(required[u.id] * share) + buffer];
    }))];
  }));
}

// A person's day facts as the generator sees them: a must-off day's
// affordability is the build's (`unaffordable`, keyed `userId|date`).
function generatorDayFacts(db: Db, userId: string, unaffordable: Set<string>): DayFacts {
  const mustOff = new Set(db.timeOff.filter((t) => t.type === 'vacation' && t.userId === userId).map((t) => t.date));
  return {
    mustOff: (date) => (mustOff.has(date) ? { affordable: !unaffordable.has(`${userId}|${date}`) } : null),
    isAway: (date) => isAway(db, userId, date),
    ...outsideShiftFactsOf(db, userId),
  };
}

export function generatorFigures(
  db: Db, { startDate, endDate, userIds, shiftTypeIds, personValues, contractorShifts = [] }: GeneratorBlock
): GeneratorFigures {
  // Each person as this schedule sees them: their required shifts are the
  // schedule's, so every read (what they need, eligibility, charges) uses
  // them.
  const people = includedUsers(db, { userIds }).map((u) => personOnSchedule({ personValues }, u));
  const shiftById = Object.fromEntries(db.shiftTypes.map((s) => [s.id, s]));
  // Contractor shifts are left alone: the generator fills only the other seats.
  const seats = withoutContractorShifts(scheduleSlots(db, { startDate, endDate, shiftTypeIds }), contractorShifts);
  // Each person's overnight target, worked out once per build from their
  // overnight preference and the seats being filled.
  const targets = overnightTargetsFor(people, seats, shiftById);

  // Affordability check, per vacation year: when someone's must-off days in
  // this block falling in one vacation year outnumber that year's balance,
  // ALL their must-offs in THAT year are unaffordable: strong claims, honored
  // when possible, schedulable over when coverage requires it. Must-offs in a
  // year they can afford stay protected.
  // Holiday fairness counts per calendar year; vacation per vacation year.
  const blockYear = Number(startDate.slice(0, 4));
  const blockYears = vacationYearsOf({ startDate, endDate });
  // Year balances (floored) before this block. Unlike holiday seeding and
  // standing, these count every saved schedule: a balance belongs to the
  // vacation year, so charges a later block (built first) already made count
  // here too.
  const balances: Record<string, Record<number, number>> = Object.fromEntries(
    people.map((u) => [u.id, Object.fromEntries(blockYears.map((y) => [y, Math.max(0, yearBalance(db, u, y).balance)]))])
  );
  const range = { startDate, endDate, userIds };
  const mustOffDates: Record<string, string[]> = Object.fromEntries(
    people.map((u) => [u.id, mustOffInRange(db, u.id, range).map((t) => t.date)])
  );
  const unaffordable = new Set<string>();
  for (const u of people) {
    for (const d of unaffordableMustOffDays(mustOffDates[u.id], { startDate, endDate }, (y) => balances[u.id][y] ?? 0))
      unaffordable.add(`${u.id}|${d}`);
  }

  // Preference claims: outlier caps for this block plus standing earned in
  // earlier blocks. db.schedules holds every other saved schedule, later
  // blocks built first included, so standing is limited to earlier blocks.
  const { stats, caps } = computeCaps(db, range);
  const standings = preferenceStandings(db, startDate);
  const claims = preferenceClaims(db, range, caps, standings);
  for (const key of unaffordable) claims.set(key, STRONG_CLAIM);

  // Required shifts are the one measure of "needs shifts": the generator works
  // to give everyone theirs, and settlement charges vacation only for a shortfall
  // that's left at the end. It is also the generator's limit: no one is given
  // more (ADR 0012). Must-off days don't lower it.
  const required: Record<string, number> = Object.fromEntries(people.map((u) => [u.id, requiredShifts(u)]));

  // Pacing applies only when the capacity check leaves seats open (the
  // build confirmation's figures: required shifts lowered to each person's
  // schedulable days): otherwise every seat may be needed and nothing is
  // held back.
  const capacity = scheduleCapacity(db, {
    startDate, endDate, shiftTypeIds, contractorShifts,
    personValues: Object.fromEntries(people.map((u) => [u.id, { requiredShifts: required[u.id] }])),
  });
  const countingTypes = includedShiftTypes(db, { shiftTypeIds }).filter(isCountingShiftType);
  const seatDates = new Set(seats.map((s) => s.date));
  const pacing = seatsLeftOpen(capacity) > 0
    ? pacingFor(people, required, pacingBuffer(countingTypes), [...eachDate(startDate, endDate)], (u) => {
      const facts = generatorDayFacts(db, u.id, unaffordable);
      return (d) => isSchedulableDay(u, d, facts, seatDates.has(d));
    })
    : null;

  // Holiday fairness (soft): only WORKABLE holidays are schedulable/counted,
  // seeded from earlier blocks (ones that end before this block starts) in
  // this calendar year. A later block built first doesn't count. Resolve
  // workable holidays across the whole block year (so earlier-block seeding
  // sees them) plus any cross-year tail of this run.
  const holYearEnd = endDate > `${blockYear}-12-31` ? endDate : `${blockYear}-12-31`;
  const holidayDates = new Set(
    holidayDatesInRange((db.holidays || []).filter((h) => h.workable), `${blockYear}-01-01`, holYearEnd).map((o) => o.date)
  );
  const holidaysBefore: Record<string, number> = Object.fromEntries(people.map((u) => [u.id, 0]));
  for (const s of earlierBlocks(db.schedules || [], startDate)) {
    if (!s.startDate.startsWith(String(blockYear))) continue;
    for (const a of s.assignments || []) {
      if (holidayDates.has(a.date) && a.userId in holidaysBefore) holidaysBefore[a.userId]++;
    }
  }

  return {
    people, seats, required, mustOffDates, balances, unaffordable, stats, caps, standings, claims,
    overnightTargets: targets, holidayDates, holidaysBefore,
    holidaysRequired: Math.max(0, Number(db.settings.holidaysRequiredPerYear) || 0),
    pacing,
  };
}

// `personValues` are the schedule's required shifts per person (ADR 0006);
// left out, everyone's usual values are used.
export function generateSchedule(db: Db, block: GeneratorBlock) {
  const { startDate, endDate, userIds, shiftTypeIds, personValues, contractorShifts = [] } = block;
  const figures = generatorFigures(db, block);
  const employees = figures.people;
  const shiftById = Object.fromEntries(db.shiftTypes.map((s) => [s.id, s]));
  const shiftTypes = includedShiftTypes(db, { shiftTypeIds });
  const slots = figures.seats;

  // Slots are processed one day at a time; the order *within* each day is
  // decided per-day, by run urgency, just before that day is filled (see the
  // greedy pass). A static order would let types at the top of the list poach
  // the run-holders of types further down. Counting and standby seats are kept
  // apart: every counting seat in the block is filled (repair and the open-shift
  // retry included) before any standby seat, so a standby shift never takes a
  // day someone could have worked a counting shift.
  const slotsByDate = gmap<Slot[]>();
  const countingByDate = gmap<Slot[]>();
  const standbyByDate = gmap<Slot[]>();
  for (const slot of slots) {
    const seatsOfKindByDate = isCountingShiftType(shiftById[slot.shiftTypeId]) ? countingByDate : standbyByDate;
    for (const m of [slotsByDate, seatsOfKindByDate]) {
      if (!m.has(slot.date)) m.set(slot.date, []);
      m.get(slot.date).push(slot);
    }
  }
  const typeIndex: Record<string, number> = Object.fromEntries(shiftTypes.map((s, i) => [s.id, i]));
  const overnightTarget = gmap<number>(Object.entries(figures.overnightTargets));

  const yearBalanceOf = (uid: string) => (year: number) => figures.balances[uid]?.[year] ?? 0;
  const range = { startDate, endDate, userIds };
  const mustOffDates = gmap<string[]>(Object.entries(figures.mustOffDates));
  const unaffordable = figures.unaffordable;

  const { stats, standings, claims } = figures;
  const claimOf = (userId: string, date: string) => claims.get(`${userId}|${date}`) ?? 0;
  const required = gmap<number>(Object.entries(figures.required));

  // Holiday fairness (soft): `holWorked` is a live counter, seeded from
  // earlier blocks (figures.holidaysBefore), then kept current by
  // give()/take() so the second holiday in a run goes to someone who hasn't
  // worked one yet.
  const { holidayDates } = figures;
  const reqHolidays = figures.holidaysRequired;
  const holWorked = gmap<number>(Object.entries(figures.holidaysBefore));

  const countingShifts = gmap<number>(employees.map((u) => [u.id, 0])); // per person
  const overnights = gmap<number>(employees.map((u) => [u.id, 0])); // overnight counting shifts held
  const held = gmap<Assignment[]>(employees.map((u) => [u.id, []])); // assignments per user
  const heldByDate = gmap<Get<Assignment>>(employees.map((u) => [u.id, gmap<Assignment>()])); // date -> assignment
  const typeCount = gmap<Map<string, number>>(employees.map((u) => [u.id, new Map()])); // shiftTypeId -> n
  const assignments: Assignment[] = [];
  const unfilled: Slot[] = [];

  // Eligibility goes through the shared module with the generator's policy,
  // reading each person's shifts from the live indexes above.
  const heldView = gmap<HeldShifts>(
    employees.map((u) => [u.id, indexedHeldShifts(u.id, { list: held, byDate: heldByDate, counts: countingShifts })])
  );
  const factsView = gmap<DayFacts>(employees.map((u) => [u.id, generatorDayFacts(db, u.id, unaffordable)]));
  // The most counting shifts each person may hold through a date
  // (figures.pacing), when the block is paced.
  const countingCeilingOf = gmap<((date: string) => number) | undefined>(employees.map((u) => {
    const mine = figures.pacing?.[u.id];
    return [u.id, mine && ((date: string) => mine[date] ?? Infinity)];
  }));
  // `policy` is GREEDY_PASS_POLICY in the greedy pass, which keeps everyone to
  // their pace; repair, rescue chains and the open-shift retry ignore pacing.
  const eligible = (u: User, date: string, st: ShiftType, policy = GENERATOR_POLICY) =>
    checkEligibility({
      person: u, date, shiftType: st, held: heldView.get(u.id), facts: factsView.get(u.id),
      shiftTypes: shiftById, policy, countingCeilingThrough: countingCeilingOf.get(u.id),
    }).eligible;

  const give = (a: Assignment, u: User) => {
    a.userId = u.id;
    const st = shiftById[a.shiftTypeId];
    if (isCountingShiftType(st)) countingShifts.set(u.id, countingShifts.get(u.id) + 1);
    if (isOvernightCountingShift(st)) overnights.set(u.id, overnights.get(u.id) + 1);
    held.get(u.id).push(a);
    heldByDate.get(u.id).set(a.date, a);
    const tc = typeCount.get(u.id);
    tc.set(a.shiftTypeId, (tc.get(a.shiftTypeId) || 0) + 1);
    if (holidayDates.has(a.date)) holWorked.set(u.id, holWorked.get(u.id) + 1);
  };

  const take = (a: Assignment) => {
    const u = a.userId;
    const st = shiftById[a.shiftTypeId];
    if (isCountingShiftType(st)) countingShifts.set(u, countingShifts.get(u) - 1);
    if (isOvernightCountingShift(st)) overnights.set(u, overnights.get(u) - 1);
    held.set(u, held.get(u).filter((x) => x !== a));
    heldByDate.get(u).delete(a.date);
    const tc = typeCount.get(u);
    tc.set(a.shiftTypeId, (tc.get(a.shiftTypeId) || 0) - 1);
    if (holidayDates.has(a.date)) holWorked.set(u, holWorked.get(u) - 1);
  };

  // --- Charge-risk model -----------------------------------------------
  // Predicts vacation charges as generation proceeds, so the greedy fill and
  // repair pass can steer toward AVOIDABLE-charge-free outcomes without
  // touching the settlement itself (below) — predictedCharge is the final
  // settle's own per-person step, reading the live counting shifts and held
  // dates, so "predicted" and "actual" never disagree.
  const employeeById = gmap<User>(employees.map((u) => [u.id, u]));
  const heavy = heavyAskers(db, range);

  const { predictedCharge, couldBeCharged } = chargeModel({
    required: (uid) => required.get(uid),
    counting: (uid) => countingShifts.get(uid),
    mustOffDates: (uid) => mustOffDates.get(uid),
    worked: (uid, date) => heldByDate.get(uid).has(date),
    yearBalance: yearBalanceOf,
  });

  // Date-level approximation of "could this person legally work something
  // between fromDate and the end of the block" — the coarse hard gates that
  // are cheap to check per day (a tighter per-slot check would need to
  // enumerate every slot on every remaining date, which is unaffordable
  // inside a sort comparator). None of the inputs (vacation/away/start/slot
  // presence) change once generation starts, so precompute a per-user suffix
  // count over the block's dates once — an O(days) walk per user instead of
  // an O(days) walk per (candidate, slot) comparison, which is what made this
  // quadratic-ish (many slots share the same calendar date) before.
  const blockDates = [...eachDate(startDate, endDate)];
  const blockDateIndex = new Map<string, number>(blockDates.map((d, i) => [d, i]));
  const schedulableSuffix = gmap<Int32Array>(
    employees.map((u): [string, Int32Array] => {
      const arr = new Int32Array(blockDates.length + 1);
      for (let i = blockDates.length - 1; i >= 0; i--) {
        const d = blockDates[i];
        const ok = isSchedulableDay(u, d, factsView.get(u.id), slotsByDate.has(d));
        arr[i] = arr[i + 1] + (ok ? 1 : 0);
      }
      return [u.id, arr];
    })
  );
  const schedulableRemaining = (uid: string, fromDate: string) => {
    const idx = blockDateIndex.get(fromDate);
    return idx === undefined ? 0 : schedulableSuffix.get(uid)[idx];
  };
  // Slack: schedulable days left from `date` beyond the counting shifts still
  // needed to reach required shifts.
  // Floored at 0: once someone's required shifts are mathematically out of
  // reach (negative raw slack), further deepening that shortfall doesn't make
  // today's shift any more "theirs" to claim — it would just take a slot away
  // from someone who could still make their own number, without changing the
  // already-lost person's outcome (their shortfall is capped by settlement
  // regardless of which specific days they missed). Flooring lets "tighter
  // first" mean "most urgent among those who can still be saved," rather than
  // "most hopeless wins."
  const rawSlack = (uid: string, date: string) =>
    schedulableRemaining(uid, date) - Math.max(0, required.get(uid) - countingShifts.get(uid));
  const slack = (uid: string, date: string) => Math.max(0, rawSlack(uid, date));

  // At risk of a charge, during the greedy pass: no slack left (the
  // schedulable days from `date` on are no more than the counting shifts
  // still needed) and a shortfall could be charged. Before that, a missed day
  // can still be made up later in the block. The repair passes use the real
  // predictedCharge instead.
  const atRiskNow = (uid: string, date: string) => rawSlack(uid, date) <= 0 && couldBeCharged(uid);

  // A person's own risk of a charge outranks their own preference — never
  // anyone else's. Used ONLY in the greedy comparator's tier-1 claim check;
  // `claimOf` itself (donation sorting, unaffordable must-off claims, etc.) is
  // untouched.
  const effectiveClaim = (uid: string, date: string) => {
    const c = claimOf(uid, date);
    if (c > 0 && atRiskNow(uid, date)) return 0;
    return c;
  };

  // Is there a preferred-off day for this user within the next `span` days
  // (used so a new run isn't started on someone about to want time off)?
  const hasPrefSoon = (uid: string, date: string, span: number) => {
    let cur = date;
    for (let i = 0; i < span; i++) {
      if (claimOf(uid, cur) > 0) return true;
      cur = nextDay(cur);
    }
    return false;
  };

  // 1 when assigning `st` on `date` would cut into the recovery days owed for
  // the user's most recent stretch of consecutive worked days (outside shifts
  // included); 0 otherwise. Continuing the same shift type with no gap is a
  // run continuation, governed by the run caps — not a return from rest.
  const recoveryPenalty = (u: User, date: string, st: ShiftType) => {
    const byDate = heldByDate.get(u.id);
    const facts = factsView.get(u.id);
    const worked = (d: string) => byDate.has(d) || !!facts.outsideShift(d);
    let gap = 0;
    let cursor = prevDay(date);
    while (cursor >= startDate && !worked(cursor)) {
      gap++;
      cursor = prevDay(cursor);
    }
    if (cursor < startDate) return 0; // hasn't worked yet this block
    if (gap === 0 && byDate.get(cursor)?.shiftTypeId === st.id) return 0;
    let streak = 0;
    while (cursor >= startDate && worked(cursor)) {
      streak++;
      cursor = prevDay(cursor);
    }
    return gap < recoveryNeed(streak) ? 1 : 0;
  };

  // Greedy pass. The rotation cursor persists across schedule generations
  // (db.meta.rotationCursor) so exact ties don't favor the same people in
  // every block.
  let rotation = db.meta?.rotationCursor || 0;
  // How far a person is below their overnight target: their target × the
  // counting shifts they hold so far, less the overnight counting shifts they
  // hold. Positive is below target, negative above.
  const overnightGap = (uid: string) => overnightTarget.get(uid) * countingShifts.get(uid) - overnights.get(uid);
  // `overnightTargetTier: false` leaves out the overnight target tier (the
  // open-shift retry doesn't consider it). `policy` is the eligibility policy:
  // the greedy pass's keeps everyone to their pace.
  const fillSlot = (slot: Slot, { overnightTargetTier = true, policy = GENERATOR_POLICY } = {}) => {
    const st = shiftById[slot.shiftTypeId];
    const candidates = employees.filter((u) => eligible(u, slot.date, st, policy));
    if (candidates.length === 0) {
      unfilled.push(slot);
      return;
    }
    const slotOvernight = isOvernight(st);
    const grouped = isGrouped(st);
    // Standby slots invert the need-based tiers: people who still need
    // counting shifts are *reserved* (standby would burn their day), and
    // standby duty rotates by who has done it least.
    const slotCounts = isCountingShiftType(st);
    const needDir = slotCounts ? 1 : -1;
    const { min: minRun, max: maxRun } = runBounds(st);
    // Per-candidate run signals. `sticky` = mid-run below the target (continue
    // hard), `eligible` = within the target band (continue unless someone is
    // below their required shifts), `atCap` = at the max run (rotate off). `typeCnt`
    // and `lookahead` drive who *starts* a new run: spread the type across the
    // team, and avoid starting on someone who wants time off soon.
    const sig = gmap<Sig>(
      candidates.map((u): [string, Sig] => {
        const r = grouped ? runLengthBefore(heldByDate.get(u.id), st.id, slot.date) : 0;
        return [u.id, {
          sticky: grouped && r >= 1 && r < minRun ? 0 : 1,
          eligible: grouped && r >= minRun && r < maxRun ? 0 : 1,
          atCap: grouped && r >= maxRun ? 1 : 0,
          typeCnt: grouped ? typeCount.get(u.id).get(st.id) || 0 : 0,
          stCnt: slotCounts ? 0 : typeCount.get(u.id).get(st.id) || 0,
          lookahead: grouped && r === 0 && hasPrefSoon(u.id, slot.date, minRun) ? 1 : 0,
          rec: recoveryPenalty(u, slot.date, st),
        }];
      })
    );
    // Charge-risk slack, precomputed per candidate (once per slot, like
    // `sig` above) rather than inside the comparator — schedulableRemaining
    // walks the remaining dates, so computing it per-comparison would be
    // quadratic in candidate count.
    const slackOf = gmap<number>(candidates.map((u) => [u.id, slack(u.id, slot.date)]));
    candidates.sort((a, b) => {
      const A = sig.get(a.id), B = sig.get(b.id);
      // A person's own risk of a vacation charge outranks their own
      // preference (effectiveClaim zeroes their claim once they have no
      // slack left and could be charged) — never anyone else's claim.
      const claimA = effectiveClaim(a.id, slot.date);
      const claimB = effectiveClaim(b.id, slot.date);
      if (claimA !== claimB) return claimA - claimB;
      // Holiday fairness (only on workable-holiday dates, so normal days are
      // unaffected): those who still owe their required count first, then the
      // fewest holidays worked this year.
      if (holidayDates.has(slot.date)) {
        const belowA = holWorked.get(a.id) < reqHolidays ? 0 : 1;
        const belowB = holWorked.get(b.id) < reqHolidays ? 0 : 1;
        if (belowA !== belowB) return belowA - belowB;
        if (holWorked.get(a.id) !== holWorked.get(b.id))
          return holWorked.get(a.id) - holWorked.get(b.id);
      }
      if (A.sticky !== B.sticky) return A.sticky - B.sticky;
      const belowReqA = countingShifts.get(a.id) < required.get(a.id) ? 0 : 1;
      const belowReqB = countingShifts.get(b.id) < required.get(b.id) ? 0 : 1;
      if (belowReqA !== belowReqB) return (belowReqA - belowReqB) * needDir;
      // Charge-avoidance tiebreak: on counting slots whoever has the least
      // slack toward their own required shifts (tightest remaining runway)
      // goes first; on standby slots the most slack goes first, since they can
      // best afford to lose the day. Ties fall through to the tiers below,
      // rotation remains the final decider.
      const slackDiff = slackOf.get(a.id) - slackOf.get(b.id);
      if (slackDiff !== 0) return slackDiff * needDir;
      // Charged shortfall first: among people still below required, whoever's
      // shortfall would be charged to vacation goes before whoever's would be
      // an uncovered shortfall. Counting slots only: standby fills no seat.
      if (slotCounts && belowReqA === 0 && belowReqB === 0) {
        const chargeA = couldBeCharged(a.id) ? 0 : 1;
        const chargeB = couldBeCharged(b.id) ? 0 : 1;
        if (chargeA !== chargeB) return chargeA - chargeB;
      }
      if (A.eligible !== B.eligible) return A.eligible - B.eligible;
      if (A.atCap !== B.atCap) return A.atCap - B.atCap;
      // Rested people before early returns: recovery outranks the desire for
      // extra shifts, but never required shifts or the run caps above.
      if (A.rec !== B.rec) return A.rec - B.rec;
      if (A.typeCnt !== B.typeCnt) return A.typeCnt - B.typeCnt;
      if (A.lookahead !== B.lookahead) return A.lookahead - B.lookahead;
      if (A.stCnt !== B.stCnt) return A.stCnt - B.stCnt; // rotate standby duty
      // Overnight target: an overnight slot goes first to whoever is furthest
      // below their overnight target, a day counting slot to whoever is
      // furthest above it. Standby slots skip this tier.
      if (overnightTargetTier && slotCounts) {
        const gapDiff = (overnightGap(b.id) - overnightGap(a.id)) * (slotOvernight ? 1 : -1);
        if (Math.abs(gapDiff) > OVERNIGHT_TOLERANCE) return gapDiff;
      }
      if (slotCounts && countingShifts.get(a.id) !== countingShifts.get(b.id))
        return countingShifts.get(a.id) - countingShifts.get(b.id);
      const ia = (employees.indexOf(a) + rotation) % employees.length;
      const ib = (employees.indexOf(b) + rotation) % employees.length;
      return ia - ib;
    });
    const a: Assignment = { date: slot.date, shiftTypeId: slot.shiftTypeId, userId: '' };
    give(a, candidates[0]);
    assignments.push(a);
    rotation++;
  };

  // Process day by day. Each day's slots are ordered by run urgency, computed
  // from the state at the start of that day: active runs still below their
  // minimum go first, then active runs inside the band, then new-run starts,
  // then ungrouped types. A run continuation therefore always claims its
  // holder before any other type can poach them. Ties within a class rotate
  // daily so list position never decides who goes first long-term. Each phase
  // ranks only its own types: counting types in phase 1, standby in phase 2.
  const nTypes = Math.max(1, shiftTypes.length);
  const dayIndexOf = (date: string) =>
    Math.round((new Date(date + 'T00:00:00').getTime() - new Date(startDate + 'T00:00:00').getTime()) / 86400000);
  const greedyPass = (byDate: Get<Slot[]>) => {
    for (const [date, daySlots] of byDate) {
      const urgency: Record<string, number> = {};
      const dayTypes = new Set(daySlots.map((s) => s.shiftTypeId));
      for (const t of shiftTypes) {
        if (!dayTypes.has(t.id)) continue;
        if (!isGrouped(t)) { urgency[t.id] = 3; continue; }
        const { min, max } = runBounds(t);
        let best = 2; // no continuable run -> a new run starts today
        for (const u of employees) {
          const r = runLengthBefore(heldByDate.get(u.id), t.id, date);
          if (r >= 1 && r < max && eligible(u, date, t, GREEDY_PASS_POLICY)) {
            best = Math.min(best, r < min ? 0 : 1);
            if (best === 0) break;
          }
        }
        urgency[t.id] = best;
      }
      const dayRot = dayIndexOf(date);
      daySlots.sort((a, b) => {
        if (urgency[a.shiftTypeId] !== urgency[b.shiftTypeId])
          return urgency[a.shiftTypeId] - urgency[b.shiftTypeId];
        const ia = (typeIndex[a.shiftTypeId] + dayRot) % nTypes;
        const ib = (typeIndex[b.shiftTypeId] + dayRot) % nTypes;
        return ia - ib;
      });
      for (const slot of daySlots) fillSlot(slot, { policy: GREEDY_PASS_POLICY });
    }
  };

  // Phase 1: counting seats only, each person kept to their pace (in a block
  // with more counting seats than required shifts). Repair, rescue chains and
  // the open-shift retry below also see only counting seats, and ignore pacing.
  greedyPass(countingByDate);

  // A shift sits at a run boundary (first/last day) unless the donor works the
  // same type on both neighboring days. Pulling from a boundary disturbs a run
  // least; non-grouped types are always "boundaries" (neutral).
  const atRunBoundary = (a: Assignment) => {
    const st = shiftById[a.shiftTypeId];
    if (!isGrouped(st)) return true;
    const byDate = heldByDate.get(a.userId);
    const sameType = (d: string) => byDate.get(d)?.shiftTypeId === a.shiftTypeId;
    return !(sameType(prevDay(a.date)) && sameType(nextDay(a.date)));
  };

  // Repair pass: hand a shift to someone below their required shifts from a
  // donor who can take an open shift in its place, when the receiver can
  // legally take the shift. A donor is never left below required: that would
  // only move a shortfall (and maybe a vacation charge) from one person to
  // another.
  // Prefer takeovers that avoid the receiver's preferred-off days and that pull
  // from a run boundary rather than splitting a run mid-stream.
  //
  // Two charge-avoidance extensions on top of the original single-hop pass:
  //  - Receivers are processed in charge-urgency order first (biggest
  //    predicted vacation charge, tie-broken by standing, then original
  //    order), THEN the remaining below-required users in their original order
  //    — so a transfer that can prevent a charge gets first crack at a shift.
  //  - When the single-hop transfer can't close the gap of a receiver with a
  //    predicted charge, a bounded (depth <= 3, fan-out <= REPAIR_FAN_OUT) rescue chain is
  //    tried: pull
  //    from a donor whose day isn't a protected (modest-asker) preference,
  //    recursively finding THAT donor a replacement so nobody is left below
  //    their own required shifts without one.
  // No one is given more than their required shifts (ADR 0012), so a donor
  // is at their required shifts, not above: they hand the shift over only
  // when they can take an open shift in its place, and so stay whole. Tried
  // for the first REPAIR_FAN_OUT donatable shifts only, like a rescue chain's fan-out.
  const trySingleHop = (u: User) => {
    const donatable = assignments
      .filter(
        (a) =>
          a.userId !== u.id &&
          // Moving a standby shift can't raise anyone's count.
          isCountingShiftType(shiftById[a.shiftTypeId]) &&
          eligible(u, a.date, shiftById[a.shiftTypeId])
      )
      .sort((a, b) => {
        const claimA = claimOf(u.id, a.date);
        const claimB = claimOf(u.id, b.date);
        if (claimA !== claimB) return claimA - claimB;
        const recA = recoveryPenalty(u, a.date, shiftById[a.shiftTypeId]);
        const recB = recoveryPenalty(u, b.date, shiftById[b.shiftTypeId]);
        if (recA !== recB) return recA - recB;
        const boundA = atRunBoundary(a) ? 0 : 1;
        const boundB = atRunBoundary(b) ? 0 : 1;
        if (boundA !== boundB) return boundA - boundB;
        return countingShifts.get(b.userId) - countingShifts.get(a.userId);
      });
    for (const a of donatable.slice(0, REPAIR_FAN_OUT)) {
      const donor = employeeById.get(a.userId);
      take(a);
      give(a, u);
      // The donor's replacement: an open shift they may take now.
      const i = unfilled.findIndex((sl) => eligible(donor, sl.date, shiftById[sl.shiftTypeId]));
      if (i !== -1) {
        const sl = unfilled.splice(i, 1)[0];
        const na: Assignment = { date: sl.date, shiftTypeId: sl.shiftTypeId, userId: '' };
        give(na, donor);
        assignments.push(na);
        return true;
      }
      take(a);
      give(a, donor);
    }
    return false;
  };

  // A donor's day is protected — never taken as part of someone else's rescue
  // — when it's a genuine, full-strength preferred-off day from someone who
  // isn't a heavy asker. Demoted excess days (DEMOTED_CLAIM) and heavy
  // askers' days are consumable.
  const isProtected = (donorId: string, date: string) => {
    const c = claimOf(donorId, date);
    return c > 0 && c !== DEMOTED_CLAIM && !heavy.has(donorId);
  };

  const totalPredictedCharge = () => {
    let sum = 0;
    for (const u of employees) sum += predictedCharge(u.id);
    return sum;
  };

  // Attempts to hand `p` one more counting shift by pulling it from another
  // holder (and, if that leaves the donor short of their own required shifts,
  // finding the donor a replacement in turn — recursively, up to depth 3).
  // Every move is applied immediately via take/give so nested checks see the
  // post-move state; a branch that dead-ends rolls its own moves back before
  // trying the next candidate.
  // Depth (<=3) and fan-out (REPAIR_FAN_OUT) bound the cost of any ONE tryRescue call,
  // but not the total across every employee with a predicted charge and every
  // rescue round — in a heavily oversubscribed block (many people simultaneously short),
  // that product can still be large. A shared work budget across the whole
  // rescue phase caps the aggregate cost outright: once exhausted, further
  // rescue attempts simply decline (the existing single-hop pass and
  // settlement's charge accounting still apply — this only gives up on
  // *additional* charge-avoidance search, never on correctness).
  let rescueBudget = 1200;
  const tryRescue = (p: User, depth: number, visited: Set<string>): boolean => {
    if (depth > 3 || rescueBudget-- <= 0) return false;
    // Protected days (a modest asker's genuine preferred-off day, worked
    // anyway) are never eligible at all — not merely deprioritized — per the
    // "may NEVER be taken" rule. Everything else sorts run-boundary first,
    // then donor counting shifts DESC.
    //
    // Cheap checks (identity/standby/visited/protection) and the sort run over
    // the full assignment list first; `eligible` — which walks rest-rule
    // math per candidate — only runs against the already-best-ordered
    // prefix, stopping as soon as the fan-out cap is filled. Checking
    // `eligible` before slicing (the naive order) would pay its cost for
    // every assignment in the schedule at every recursion node, which is
    // what made this quadratic-ish in practice.
    const ranked = assignments
      .filter(
        (a) =>
          a.userId !== p.id &&
          isCountingShiftType(shiftById[a.shiftTypeId]) &&
          !visited.has(`${a.date}|${a.shiftTypeId}`) &&
          !isProtected(a.userId, a.date)
      )
      .sort((a, b) => {
        const boundA = atRunBoundary(a) ? 0 : 1;
        const boundB = atRunBoundary(b) ? 0 : 1;
        if (boundA !== boundB) return boundA - boundB;
        return countingShifts.get(b.userId) - countingShifts.get(a.userId);
      });
    const candidates: Assignment[] = [];
    for (const a of ranked) {
      if (eligible(p, a.date, shiftById[a.shiftTypeId])) {
        candidates.push(a);
        if (candidates.length >= REPAIR_FAN_OUT) break;
      }
    }

    for (const s of candidates) {
      const donorId = s.userId;
      const donor = employeeById.get(donorId);
      const slotKey = `${s.date}|${s.shiftTypeId}`;

      visited.add(slotKey);
      take(s);
      give(s, p);

      // Allowed outright when the donor is left whole (still at/above their
      // own required shifts — the hard rule that a donor is never left below
      // them without a replacement). This condition also guarantees no NEW
      // predictedCharge for the donor, since predictedCharge is necessarily
      // 0 once countingShifts >= required.
      if (countingShifts.get(donorId) >= required.get(donorId)) {
        return true;
      }

      // Donor is left short: find them a replacement — an open slot they can
      // take, or (recursively) a shift of their own to pull from someone else.
      const unfilledIdx = unfilled.findIndex((sl) => eligible(donor, sl.date, shiftById[sl.shiftTypeId]));
      if (unfilledIdx !== -1) {
        const sl = unfilled[unfilledIdx];
        const na: Assignment = { date: sl.date, shiftTypeId: sl.shiftTypeId, userId: '' };
        give(na, donor);
        assignments.push(na);
        unfilled.splice(unfilledIdx, 1);
        return true;
      }
      if (tryRescue(donor, depth + 1, visited)) return true;

      // Dead end down this branch: roll back and try the next candidate.
      take(s);
      give(s, donor);
      visited.delete(slotKey);
    }
    return false;
  };

  // Single-hop fixpoint: converges quickly on its own (each pass either moves
  // at least one shift toward someone's required shifts or does nothing, so
  // it's bounded by the number of such moves possible). Charge-urgency order
  // (biggest predicted charge first, then standing DESC, then original order)
  // decides who gets first crack within each pass; everyone else below
  // required follows in roster order.
  const runSingleHopFixpoint = () => {
    let progressed = false;
    let localChanged = true;
    while (localChanged) {
      localChanged = false;
      const chargeSnapshot = gmap<number>(employees.map((u) => [u.id, predictedCharge(u.id)]));
      const predictedCharged = employees.filter((u) => chargeSnapshot.get(u.id) > 0);
      predictedCharged.sort((a, b) => {
        const byCharge = chargeSnapshot.get(b.id) - chargeSnapshot.get(a.id);
        if (byCharge !== 0) return byCharge;
        return (standings[b.id] ?? 1) - (standings[a.id] ?? 1);
      });
      const predictedChargedIds = new Set(predictedCharged.map((u) => u.id));
      const rest = employees.filter((u) => !predictedChargedIds.has(u.id) && countingShifts.get(u.id) < required.get(u.id));
      for (const u of [...predictedCharged, ...rest]) {
        if (countingShifts.get(u.id) < required.get(u.id) && trySingleHop(u)) {
          localChanged = true;
          progressed = true;
        }
      }
    }
    return progressed;
  };

  runSingleHopFixpoint();

  // Rescue chains are tried in bounded sweeps AFTER single-hop has already
  // converged, rather than interleaved into every single-hop pass — a sweep
  // that makes no progress would otherwise force a full extra fixpoint
  // re-scan of everyone, and a sweep is far more expensive per employee than
  // a single-hop attempt (bounded recursive search vs. one filter+sort). Each
  // round tries every employee still with a predicted charge (worst-to-best
  // charge, standing breaks ties) once; a productive round re-runs single-hop (a rescue can
  // free up a fresh donor for someone else) and loops, capped defensively at
  // employees.length + 1 rounds.
  let rescueRounds = 0;
  let rescueProgressed = true;
  while (rescueProgressed && rescueRounds <= employees.length) {
    rescueRounds++;
    rescueProgressed = false;
    const chargeSnapshot = gmap<number>(employees.map((u) => [u.id, predictedCharge(u.id)]));
    const predictedCharged = employees.filter((u) => chargeSnapshot.get(u.id) > 0);
    predictedCharged.sort((a, b) => {
      const byCharge = chargeSnapshot.get(b.id) - chargeSnapshot.get(a.id);
      if (byCharge !== 0) return byCharge;
      return (standings[b.id] ?? 1) - (standings[a.id] ?? 1);
    });
    for (const u of predictedCharged) {
      if (predictedCharge(u.id) > 0) {
        const before = totalPredictedCharge();
        if (tryRescue(u, 0, new Set()) && totalPredictedCharge() < before) {
          rescueProgressed = true;
        }
      }
    }
    if (rescueProgressed) runSingleHopFixpoint();
  }

  // Retry open shifts: repair can free someone for a seat no one was eligible
  // for in the greedy pass. Each open shift goes through fillSlot again, so it
  // is ranked by the greedy comparator and goes only to someone below their
  // required shifts (eligibility blocks anyone who has them, ADR 0012).
  // A slot still with no one eligible goes back to `unfilled`. Repair doesn't
  // run again: giving out an open shift never leaves anyone further below
  // their required shifts.
  for (const slot of unfilled.splice(0)) fillSlot(slot, { overnightTargetTier: false });

  // Phase 2: standby seats, day by day in the gaps phase 1 left, ranked by the
  // same comparator; then one retry of any still open. Repair never moves
  // standby shifts, so it doesn't run again.
  const openCounting = unfilled.splice(0);
  greedyPass(standbyByDate);
  for (const slot of unfilled.splice(0)) fillSlot(slot, { overnightTargetTier: false });
  unfilled.unshift(...openCounting);

  // Settle vacation through the shared settlement (settleSchedule, the one
  // settlement path): shortfall against the person's required shifts is
  // covered by vacation charges on the must-off days that caused it, earliest
  // first, each dated on its day and limited by that day's vacation-year
  // balance (never negative). A must-off day the person ended up working
  // (possible once their must-off days were unaffordable) didn't
  // cause any shortfall, so it is never charged — otherwise the charge could
  // land in a different vacation year from the day actually taken off.
  // Giveaway and legacy charges would count first, but a schedule being built
  // has none (a Rebuild discards the old one's). Same step as the charge-risk
  // model's prediction.
  const draft: ScheduleDraft = {
    startDate, endDate, userIds: userIds ?? db.users.map((u) => u.id), shiftTypeIds, personValues, contractorShifts,
    assignments, unfilled,
  };
  const { vacationCharges } = settleSchedule(db, draft);
  draft.vacationCharges = vacationCharges;
  return applySummary({
    assignments,
    unfilled,
    vacationCharges,
    preferenceStats: stats,
    nextRotationCursor: employees.length ? rotation % employees.length : 0,
  }, summarizeSchedule(db, draft));
}
