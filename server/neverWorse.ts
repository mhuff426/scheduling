// The never-worse limits (ADR 0007): an agent version may be saved only if,
// compared with the generator draft it came from, it adds no open shift,
// raises nobody's uncovered shortfall and doesn't raise the team's total
// vacation charges. Both sides are settled as a dry run with the one
// settlement path (ADR 0004); nothing is stored.

import { addDaysLocal } from '../shared/blocks.js';
import { isCountingShiftType, personOnSchedule, settleSchedule, shortfall, vacationCharged } from '../shared/settlement.js';
import { seatKey } from '../shared/slots.js';
import { isOvernight } from './eligibility.js';
import { DEMOTED_CLAIM, generatorFigures, STRONG_CLAIM, type GeneratorFigures } from './scheduler.js';
import { draftData, type DraftContext, type DraftVersion } from './draftMoves.js';
import type { Db, User, VersionMetrics } from '../shared/types.js';

export type BrokenLimit =
  | { limit: 'open shift'; date: string; shiftTypeId: string; message: string }
  | { limit: 'uncovered shortfall'; userId: string; before: number; after: number; message: string }
  | { limit: 'vacation charges'; before: number; after: number; message: string };

export interface Comparison {
  // True when every limit holds.
  ok: boolean;
  // Which limits broke, and for whom.
  broken: BrokenLimit[];
}

/** Compares `version` with `ctx.generatorDraft` on the never-worse limits. */
export function compareWithDraft(ctx: Pick<DraftContext, 'db' | 'generatorDraft' | 'replaces' | 'name'>, version: DraftVersion): Comparison {
  const data = draftData(ctx);
  const name = (u: User) => (ctx.name ?? ((p: User) => p.name))(u);
  const draft = outcome(data, ctx.generatorDraft);
  const after = outcome(data, version);
  const broken: BrokenLimit[] = [];

  // Open shifts, seat by seat: filling one and opening another still adds one.
  const draftOpen = new Map<string, number>();
  for (const s of ctx.generatorDraft.unfilled) draftOpen.set(seatKey(s), (draftOpen.get(seatKey(s)) ?? 0) + 1);
  for (const s of version.unfilled) {
    const left = draftOpen.get(seatKey(s)) ?? 0;
    if (left > 0) { draftOpen.set(seatKey(s), left - 1); continue; }
    const st = data.shiftTypes.find((t) => t.id === s.shiftTypeId);
    broken.push({ limit: 'open shift', date: s.date, shiftTypeId: s.shiftTypeId,
      message: `It adds an open shift: ${st ? st.name : s.shiftTypeId} on ${s.date}.` });
  }

  for (const user of data.users) {
    const before = draft.uncovered.get(user.id) ?? 0;
    const now = after.uncovered.get(user.id) ?? 0;
    if (now > before)
      broken.push({ limit: 'uncovered shortfall', userId: user.id, before, after: now,
        message: `It raises ${name(user)}'s uncovered shortfall from ${before} to ${now}.` });
  }

  if (after.charges > draft.charges)
    broken.push({ limit: 'vacation charges', before: draft.charges, after: after.charges,
      message: `It raises the team's total vacation charges from ${draft.charges} to ${after.charges}.` });

  return { ok: broken.length === 0, broken };
}

/**
 * The preview's figures for one side (the draft or an agent version). Vacation
 * charges and uncovered shortfall are settled as a dry run like the
 * comparison; the rest read the generator's own figures for the block
 * (generatorFigures, on the data as the build read it), so both sides are
 * judged by what the generator steered by.
 */
export function versionMetrics(ctx: Pick<DraftContext, 'db' | 'replaces'>, version: DraftVersion): VersionMetrics {
  const data = draftData(ctx);
  const { charges, uncovered } = outcome(data, version);
  let shortfallTotal = 0;
  for (const n of uncovered.values()) shortfallTotal += n;
  const figures = generatorFigures(data, version);
  return {
    preferredOffHonoured: preferredOffHonoured(figures, version),
    openShifts: version.unfilled.length,
    vacationCharges: charges,
    uncoveredShortfall: shortfallTotal,
    overnightTargetDistance: overnightTargetDistance(data, figures, version),
    runSwitches: runSwitches(version),
    holidaySpread: holidaySpread(figures, version),
  };
}

// Each claimed day off (generatorFigures.claims) the version keeps the
// person off, split by claim strength.
function preferredOffHonoured(figures: GeneratorFigures, version: DraftVersion): VersionMetrics['preferredOffHonoured'] {
  const working = new Set(version.assignments.map((a) => `${a.userId}|${a.date}`));
  const tally = () => ({ honoured: 0, of: 0 });
  const out = { full: tally(), demoted: tally(), unaffordableMustOff: tally() };
  for (const [key, claim] of figures.claims) {
    const bucket = claim === STRONG_CLAIM ? out.unaffordableMustOff : claim === DEMOTED_CLAIM ? out.demoted : out.full;
    bucket.of++;
    if (!working.has(key)) bucket.honoured++;
  }
  return out;
}

// How far each person is from their overnight target, in shifts, added up:
// |target × counting shifts held − overnight counting shifts held|, the gap
// the generator's overnight tier closes (and the summary's overnight share,
// counted in shifts). Rounded to a tenth.
function overnightTargetDistance(data: Db, figures: GeneratorFigures, version: DraftVersion): number {
  const byId = new Map(data.shiftTypes.map((s) => [s.id, s]));
  let total = 0;
  for (const u of figures.people) {
    let counting = 0, overnight = 0;
    for (const a of version.assignments) {
      const st = byId.get(a.shiftTypeId);
      if (a.userId !== u.id || !st || !isCountingShiftType(st)) continue;
      counting++;
      if (isOvernight(st)) overnight++;
    }
    total += Math.abs((figures.overnightTargets[u.id] ?? 0) * counting - overnight);
  }
  return Math.round(total * 10) / 10;
}

// Days someone works a different shift type from the day before: within a
// stretch of consecutive worked days (as the summary's recovery check
// collapses them), each change of shift type breaks a run.
function runSwitches(version: DraftVersion): number {
  const byPerson = new Map<string, Map<string, string>>();
  for (const a of version.assignments) {
    if (!byPerson.has(a.userId)) byPerson.set(a.userId, new Map());
    byPerson.get(a.userId)!.set(a.date, a.shiftTypeId);
  }
  let switches = 0;
  for (const days of byPerson.values()) {
    for (const [date, shiftTypeId] of days) {
      const before = days.get(addDaysLocal(date, -1));
      if (before !== undefined && before !== shiftTypeId) switches++;
    }
  }
  return switches;
}

// Fewest to most workable holidays worked this calendar year, among the
// people included: the generator's holiday tally (earlier blocks, then this
// version's holidays), as its holiday fairness tier counts it.
function holidaySpread(figures: GeneratorFigures, version: DraftVersion): VersionMetrics['holidaySpread'] {
  const tally = { ...figures.holidaysBefore };
  for (const a of version.assignments)
    if (figures.holidayDates.has(a.date) && a.userId in tally) tally[a.userId]++;
  const counts = Object.values(tally);
  return counts.length ? { fewest: Math.min(...counts), most: Math.max(...counts) } : { fewest: 0, most: 0 };
}

// A version settled as a dry run: the team's total vacation charges and each
// person's uncovered shortfall (the shortfall no charge covers).
function outcome(data: Db, version: DraftVersion) {
  const settlement = settleSchedule(data, version);
  const settled = { ...version, vacationCharges: settlement.vacationCharges, extraElections: settlement.extraElections };
  const uncovered = new Map<string, number>();
  for (const id of Object.keys(settlement.people)) {
    const user = data.users.find((u) => u.id === id);
    if (!user) continue;
    uncovered.set(id, Math.max(0, shortfall(data, settled, personOnSchedule(settled, user)) - vacationCharged(settled, id)));
  }
  return { charges: settlement.vacationCharges.length, uncovered };
}
