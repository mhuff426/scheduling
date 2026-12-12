// The never-worse limits (ADR 0007): an agent version may be saved only if,
// compared with the generator draft it came from, it adds no open shift,
// raises nobody's uncovered shortfall and doesn't raise the team's total
// vacation charges. Both sides are settled as a dry run with the one
// settlement path (ADR 0004); nothing is stored.

import { personOnSchedule, settleSchedule, shortfall, vacationCharged } from '../shared/settlement.js';
import { seatKey } from '../shared/slots.js';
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
 * The preview's figures for one side (the draft or an agent version),
 * settled as a dry run like the comparison: open shifts, the team's total
 * vacation charges and total uncovered shortfall.
 */
export function versionMetrics(ctx: Pick<DraftContext, 'db' | 'replaces'>, version: DraftVersion): VersionMetrics {
  const { charges, uncovered } = outcome(draftData(ctx), version);
  let shortfallTotal = 0;
  for (const n of uncovered.values()) shortfallTotal += n;
  return { openShifts: version.unfilled.length, vacationCharges: charges, uncoveredShortfall: shortfallTotal };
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
