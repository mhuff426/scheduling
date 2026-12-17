// What the agent is told about a block (#124, ADR 0007): the generator's own
// figures (scheduler.ts generatorFigures), never re-derived, and only what is
// needed to schedule. People appear here by user id; the Claude agent swaps
// in the run's opaque ids (./opaqueIds.ts) before anything is sent. No
// names, away-time labels or away memos are read into these figures.
import { generatorFigures, heavyAskers, runBounds } from './scheduler.js';
import { draftData, type DraftContext } from './draftMoves.js';
import { isOvernight } from './eligibility.js';
import { hasRequiredRole } from '../shared/roles.js';
import { isAway, outsideShiftFactsOf } from '../shared/dayFacts.js';
import { isCountingShiftType, shiftMaximum } from '../shared/settlement.js';
import { contractorShiftsOf, includedShiftTypes } from '../shared/slots.js';
import { addDaysLocal } from '../shared/blocks.js';
import type { Slot } from '../shared/types.js';

export interface AgentShiftType {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  overnight: boolean;
  // Standby shifts don't count toward required shifts or the shift maximum.
  countsTowardRequired: boolean;
  // Run limits: how many days in a row someone should hold this shift type
  // (maxRun null: no upper limit). 1 and null: the type has no run target.
  minRun: number;
  maxRun: number | null;
}

export interface AgentPersonFigures {
  id: string;
  requiredShifts: number;
  shiftMaximum: number | null; // null: no maximum
  maxConsecutiveNights: number | null; // their own limit, if they have one
  shiftTypes: string[]; // the shift types their roles allow
  preferenceStanding: number; // 0.5..1.25, 1 is neutral
  heavyAsker: boolean; // their preferred days give way first
  // Each preferred-off day's claim strength; overCap: an ask beyond the
  // outlier cap, kept at the demoted claim.
  preferredOff: { date: string; claim: number; overCap: boolean }[];
  // Must-off days. An unaffordable one (more must-offs than balance that
  // vacation year) carries a strong claim: it may be kept where the draft
  // had them working, never newly given.
  mustOff: { date: string; affordable: boolean; claim: number | null }[];
  away: string[]; // dates they are away: never schedulable
  // Their outside shifts' times only (no type), for the block and a day
  // either side: no shift that date, 8 hours of rest either side, and
  // overnight ones count toward the consecutive-night limit. An end before
  // the start ends the next morning.
  busy: { date: string; start: string; end: string }[];
  overnightTarget: number; // share of their counting shifts that should be overnight
  holidaysWorkedThisYear: number; // workable holidays worked in earlier blocks this calendar year
  vacationBalances: Record<number, number>; // by vacation year, before this block
}

export interface AgentFigures {
  block: { startDate: string; endDate: string };
  shiftTypes: AgentShiftType[];
  holidays: { workable: string[]; requiredPerYear: number };
  // Seats held by contractors: they can't be moved.
  contractorShifts: Slot[];
  people: AgentPersonFigures[];
}

/** The generator's figures for the run's block, as the build read the data. */
export function agentFigures(ctx: DraftContext): AgentFigures {
  const draft = ctx.generatorDraft;
  const db = draftData(ctx);
  const { startDate, endDate } = draft;
  const f = generatorFigures(db, {
    startDate, endDate, userIds: draft.userIds ?? undefined, shiftTypeIds: draft.shiftTypeIds ?? undefined,
    personValues: draft.personValues, contractorShifts: contractorShiftsOf(draft),
  });
  // Not among the generator's figures, but read the same way it reads them.
  const shiftTypes = includedShiftTypes(db, { shiftTypeIds: draft.shiftTypeIds });
  const heavy = heavyAskers(db, { startDate, endDate, userIds: draft.userIds ?? undefined });
  const dates: string[] = [];
  for (let d = startDate; d <= endDate; d = addDaysLocal(d, 1)) dates.push(d);
  const nearDates = [addDaysLocal(startDate, -1), ...dates, addDaysLocal(endDate, 1)];

  return {
    block: { startDate, endDate },
    shiftTypes: shiftTypes.map((st) => {
      const { min, max } = runBounds(st);
      return {
        id: st.id, name: st.name, startTime: st.startTime, endTime: st.endTime,
        overnight: isOvernight(st), countsTowardRequired: isCountingShiftType(st), minRun: min, maxRun: Number.isFinite(max) ? max : null,
      };
    }),
    holidays: { workable: dates.filter((d) => f.holidayDates.has(d)), requiredPerYear: f.holidaysRequired },
    contractorShifts: contractorShiftsOf(draft).map(({ date, shiftTypeId }) => ({ date, shiftTypeId })),
    people: f.people.map((u) => {
      const claim = (date: string) => f.claims.get(`${u.id}|${date}`);
      const max = shiftMaximum(u);
      return {
        id: u.id,
        requiredShifts: Number(u.requiredShifts) || 0,
        shiftMaximum: Number.isFinite(max) ? max : null,
        maxConsecutiveNights: u.maxConsecutiveNights ?? null,
        shiftTypes: shiftTypes.filter((st) => hasRequiredRole(u, st)).map((st) => st.id),
        preferenceStanding: f.standings[u.id] ?? 1,
        heavyAsker: heavy.has(u.id),
        preferredOff: db.timeOff
          .filter((t) => t.userId === u.id && t.type === 'preferred' && t.date >= startDate && t.date <= endDate)
          .map((t) => ({ date: t.date, claim: claim(t.date) ?? 0, overCap: (claim(t.date) ?? 0) < (f.standings[u.id] ?? 1) })),
        mustOff: f.mustOffDates[u.id].map((date) => {
          const affordable = !f.unaffordable.has(`${u.id}|${date}`);
          return { date, affordable, claim: affordable ? null : claim(date) ?? null };
        }),
        away: dates.filter((d) => isAway(db, u.id, d)),
        busy: outsideShiftTimes(outsideShiftFactsOf(db, u.id).outsideShift, nearDates),
        overnightTarget: f.overnightTargets[u.id] ?? 0,
        holidaysWorkedThisYear: f.holidaysBefore[u.id] ?? 0,
        vacationBalances: f.balances[u.id],
      };
    }),
  };
}

// The times of the outside shifts on `dates`: times only, so neither the
// outside shift type's name nor its id reaches the agent.
function outsideShiftTimes(outsideShift: (date: string) => { startTime: string; endTime: string } | undefined, dates: string[]) {
  return dates.flatMap((date) => {
    const o = outsideShift(date);
    return o ? [{ date, start: o.startTime, end: o.endTime }] : [];
  });
}
