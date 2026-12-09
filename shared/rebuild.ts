// Rebuild (GLOSSARY.md): the rules the server's command and the build modal
// both need. Pure; shared by server and client (ADR 0003).

import type { Db, Schedule } from './types.js';

/** Whether a schedule's block has started (its first day is today or earlier): it can't be rebuilt. */
export const blockHasStarted = (schedule: Pick<Schedule, 'startDate'>, today: string) => schedule.startDate <= today;

// What rebuilding a schedule discards that employees would notice: its
// trades (every one on the schedule, whatever its status), the people with
// an extra-day election, and its giveaway vacation charges. Shortfall and
// legacy charges are worked out again by the new build, so they aren't
// listed.
export interface RebuildDiscards {
  trades: number;
  elections: number;
  giveawayCharges: number;
}

export function rebuildDiscards(db: Pick<Db, 'trades'>, schedule: Schedule): RebuildDiscards {
  const elected = Object.values(schedule.extraElections || {}).filter(
    (e) => e.incentive > 0 || Object.values(e.vacationByYear || {}).some((n) => n > 0)
  );
  return {
    trades: (db.trades || []).filter((t) => t.scheduleId === schedule.id).length,
    elections: elected.length,
    giveawayCharges: (schedule.vacationCharges || []).filter((c) => c.cause === 'giveaway').length,
  };
}

export const discardsAnything = (d: RebuildDiscards) => d.trades + d.elections + d.giveawayCharges > 0;
