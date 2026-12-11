// Settlement: the accounting that turns a schedule's outcome into vacation
// charges, extra days and year balances (see GLOSSARY.md). Pure and shared by
// the server and the browser — every settlement rule lives here, so the two
// can't drift apart. Each function takes only the slice of state it reads, so
// the browser's per-tab data satisfies it.

import type { Assignment, ExtraElection, PersonValues, ShiftType, User, VacationCharge } from './types.js';

// The one counting rule: a shift counts toward required shifts and the shift
// maximum when its shift type exists and isn't standby. Shifts of a deleted
// shift type (undefined) don't count.
export function isCountingShiftType(st: Pick<ShiftType, 'standby'> | undefined): boolean {
  return !!st && !st.standby;
}

// Whether a shift type's standby setting is locked: the reason it can't
// change, or null when it can. It locks once the shift type is scheduled —
// any saved schedule (past, current or future) has a person on a shift of
// that type — so past schedules keep meaning what they meant when they were
// worked (ADR 0005). Unfilled slots don't count, and neither does a generated
// schedule that hasn't been saved: pass only saved schedules.
export function standbyLock(
  data: { schedules: { assignments: Assignment[] }[] },
  st: Pick<ShiftType, 'id' | 'name'>
): string | null {
  const scheduled = data.schedules.some((s) => s.assignments.some((a) => a.shiftTypeId === st.id && !!a.userId));
  return scheduled ? `${st.name} is already scheduled; make a new shift type to change standby.` : null;
}

// Counting shifts one person holds in a schedule (standby excluded).
export function countingShifts(
  data: { shiftTypes: ShiftType[] },
  schedule: { assignments: Assignment[] },
  userId: string
): number {
  const stById = new Map(data.shiftTypes.map((s) => [s.id, s]));
  return schedule.assignments.filter(
    (a) => a.userId === userId && isCountingShiftType(stById.get(a.shiftTypeId))
  ).length;
}

// A person's shift maximum per schedule: their maxShiftsOverride, or no
// maximum (Infinity) when it's absent, invalid or non-positive. (0/blank
// means "no override", not "no shifts" — exclude someone from the block for
// that.)
export function shiftMaximum(user: Pick<User, 'maxShiftsOverride'>): number {
  const o = Number(user.maxShiftsOverride);
  return Number.isFinite(o) && o > 0 ? o : Infinity;
}

// Counting shifts a person owes in one schedule: their personal requirement,
// lowered to their shift maximum when that is smaller. Never reduced by
// must-off days — vacation charges cover that gap instead.
export function requiredShifts(user: Pick<User, 'requiredShifts' | 'maxShiftsOverride'>): number {
  return Math.min(Number(user.requiredShifts) || 0, shiftMaximum(user));
}

type SettledPerson = Pick<User, 'id' | 'requiredShifts' | 'maxShiftsOverride'>;

// A person as one schedule settles them: their required shifts and shift
// maximum are the schedule's own copy (ADR 0006), never their usual values. A
// person the schedule has no values for (not included) owes nothing and has
// no maximum. Data predating per-schedule values has none at all and keeps
// the person's own (loading fills them in, so this only covers hand-built
// data). Every reader of required shifts or the shift maximum for a schedule
// goes through here.
export function personOnSchedule<P extends SettledPerson>(
  schedule: { personValues?: Record<string, PersonValues> }, person: P
): P {
  const all = schedule.personValues;
  if (!all) return person;
  const v = all[person.id];
  return { ...person, requiredShifts: v?.requiredShifts ?? null, maxShiftsOverride: v?.shiftMaximum ?? null };
}

// Whether a required shifts or shift maximum value is valid for a schedule:
// a whole number of 0 or more, or none (null).
export const isCountOrNone = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);

// A shift maximum as a schedule keeps it: 0 is no maximum (as in the roster,
// see shiftMaximum), so it is kept as none.
export const keptMaximum = (max: number | null): number | null => max || null;

// A person's values for a schedule from a required shifts and a shift
// maximum as given, or null when either isn't a whole number ≥ 0 or none.
// The one place both rules live: the Build and Rebuild commands and the
// build modal go through it (the migration through keptMaximum).
export function schedulePersonValues(requiredShifts: unknown, shiftMaximum: unknown): PersonValues | null {
  if (!isCountOrNone(requiredShifts) || !isCountOrNone(shiftMaximum)) return null;
  return { requiredShifts, shiftMaximum: keptMaximum(shiftMaximum) };
}

// A Required or Max field as typed: none when blank, a whole number ≥ 0, or
// undefined when it is neither.
export function countFromText(text: string): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  const n = /^\d+$/.test(t) ? Number(t) : undefined;
  return isCountOrNone(n) ? n : undefined;
}

// The values a new schedule starts from for a person: their usual required
// shifts and shift maximum.
export function usualValues(person: Pick<User, 'requiredShifts' | 'maxShiftsOverride'>): PersonValues {
  return { requiredShifts: person.requiredShifts ?? null, shiftMaximum: person.maxShiftsOverride ?? null };
}
type SettledSchedule = { assignments: Assignment[]; vacationCharges?: VacationCharge[] };

// The vacation year a day counts toward: currently its calendar year. The one
// place the vacation-year rule lives — every charge and election goes through
// it, so a configurable year (#33) only changes this function.
export function vacationYearOf(date: string): number {
  return Number(date.slice(0, 4));
}

// Every vacation year a schedule's days fall in, earliest first.
export function vacationYearsOf(schedule: { startDate: string; endDate: string }): number[] {
  const years: number[] = [];
  for (let y = vacationYearOf(schedule.startDate); y <= vacationYearOf(schedule.endDate); y++) years.push(y);
  return years;
}

// Vacation days charged to one person in a schedule, in every vacation year.
export function vacationCharged(schedule: { vacationCharges?: VacationCharge[] }, userId: string): number {
  return (schedule.vacationCharges || []).filter((c) => c.userId === userId).length;
}

// Vacation days charged to one person in a schedule in one vacation year.
export function vacationChargedInYear(
  schedule: { vacationCharges?: VacationCharge[] }, userId: string, year: number
): number {
  return (schedule.vacationCharges || []).filter((c) => c.userId === userId && vacationYearOf(c.date) === year).length;
}

// Vacation days an election puts into every vacation year.
export function electedVacation(el: ExtraElection | undefined): number {
  return Object.values(el?.vacationByYear || {}).reduce((t, n) => t + (Number(n) || 0), 0);
}

// Vacation days an election puts into one vacation year.
export function electedVacationInYear(el: ExtraElection | undefined, year: number): number {
  return Number(el?.vacationByYear?.[year]) || 0;
}

// The vacation years an election puts days into, earliest first. The one
// place that turns vacationByYear's keys (years as strings, the JSON/DB
// shape) back into years.
export function electedYears(el: ExtraElection | undefined): number[] {
  return Object.keys(el?.vacationByYear || {})
    .map(Number)
    .filter((y) => electedVacationInYear(el, y) > 0)
    .sort((a, b) => a - b);
}

// Counting shifts a person is below their required shifts (charges aside).
export function shortfall(data: { shiftTypes: ShiftType[] }, schedule: SettledSchedule, user: SettledPerson): number {
  return Math.max(0, requiredShifts(user) - countingShifts(data, schedule, user.id));
}

// Counting shifts plus vacation charges beyond required shifts — the
// currency a person can elect into extra vacation or incentive pay.
export function extraDays(data: { shiftTypes: ShiftType[] }, schedule: SettledSchedule, user: SettledPerson): number {
  return Math.max(
    0,
    countingShifts(data, schedule, user.id) + vacationCharged(schedule, user.id) - requiredShifts(user)
  );
}

type SettledYearSchedule = {
  vacationCharges?: VacationCharge[];
  extraElections?: Record<string, ExtraElection>;
};

// A person's year balance: vacation allowance + extra days elected as
// vacation into that year (earned) − vacation charges dated in that year
// (used), across every schedule. Not floored — callers that need "what's
// left" floor it.
export function yearBalance(
  data: { schedules?: SettledYearSchedule[] },
  user: Pick<User, 'id' | 'vacationDays'>,
  year: number
): { used: number; earned: number; balance: number } {
  let used = 0;
  let earned = 0;
  for (const s of data.schedules || []) {
    used += vacationChargedInYear(s, user.id, year);
    earned += electedVacationInYear(s.extraElections?.[user.id], year);
  }
  return { used, earned, balance: user.vacationDays + earned - used };
}

// The days charged as vacation to cover a shortfall against the full
// required shifts: must-off days in the block the person did NOT work,
// earliest first, one per shortfall shift, skipping a day once its vacation
// year's balance (floored at zero) is used up. Each vacation year's balance
// is its own limit. A worked must-off day (possible once it was unaffordable)
// caused no shortfall, so it is never charged. The generator's charge
// prediction and its settle step both call this, so they can't disagree.
export function shortfallCharges({ required, counting, mustOffDates, worked, yearBalance }: {
  required: number; counting: number; mustOffDates: string[];
  worked: (date: string) => boolean; yearBalance: (year: number) => number;
}): string[] {
  let short = Math.max(0, required - counting);
  const left = new Map<number, number>();
  const charged: string[] = [];
  for (const date of [...mustOffDates].sort()) {
    if (short <= 0) break;
    if (worked(date)) continue;
    const year = vacationYearOf(date);
    if (!left.has(year)) left.set(year, Math.max(0, yearBalance(year)));
    if (left.get(year)! <= 0) continue;
    left.set(year, left.get(year)! - 1);
    charged.push(date);
    short--;
  }
  return charged;
}

export interface GiveawayResult {
  // Losing the shift drops the giver below their required shifts, so
  // claiming it charges them one vacation day, dated on the shift's day.
  needsDay: boolean;
  // The vacation year that day (and so the charge) belongs to.
  chargeYear: number;
  // The giver's extra days once the shift (and any vacation day) settles.
  extraAfter: number;
  // How much of the giver's extra-day election no longer fits in
  // extraAfter: incentive days first, then the earlier vacation year's days
  // as far as that year's balance can absorb, the rest from the later year.
  electionCut: ExtraElection;
  // The charge year's balance before the giveaway.
  balanceBefore: number;
  // Balance afterwards of every year the giveaway touches: the charge year
  // when a day is needed, and every year the cut takes vacation days from.
  // Untouched years are left out.
  balancesAfter: Record<number, number>;
  // Posting is refused only when a day is needed and the charge year has none
  // left (the election cut isn't considered until claim time).
  canPost: boolean;
  // Claiming is refused when it would push any touched year below zero; an
  // untouched year, however negative, doesn't block it.
  canClaim: boolean;
}

// What giving `offered` away would do to the giver's settlement. Pure: the
// caller applies the result. Standby shifts never count, so giving
// one away never needs a day.
export function giveaway(
  data: { shiftTypes: ShiftType[]; schedules?: SettledYearSchedule[] },
  schedule: SettledSchedule & SettledYearSchedule,
  giver: SettledPerson & Pick<User, 'vacationDays'>,
  offered: { date: string; shiftTypeId: string }
): GiveawayResult {
  const losesCount = isCountingShiftType(data.shiftTypes.find((s) => s.id === offered.shiftTypeId)) ? 1 : 0;
  const counting = countingShifts(data, schedule, giver.id) - losesCount;
  const charged = vacationCharged(schedule, giver.id);
  const required = requiredShifts(giver);
  const needsDay = counting + charged < required;
  const chargeYear = vacationYearOf(offered.date);
  const extraAfter = Math.max(0, counting + charged + (needsDay ? 1 : 0) - required);

  // Balance of a year as the giveaway stands so far. Only years actually
  // charged or cut land in balancesAfter — those alone gate the claim.
  const balancesAfter: Record<number, number> = {};
  const balanceNow = (y: number) => balancesAfter[y] ?? yearBalance(data, giver, y).balance;
  const take = (y: number, n: number) => { balancesAfter[y] = balanceNow(y) - n; };
  const balanceBefore = balanceNow(chargeYear);
  if (needsDay) take(chargeYear, 1);

  const el = schedule.extraElections?.[giver.id];
  const over = Math.max(0, electedVacation(el) + (el?.incentive || 0) - extraAfter);
  const incentiveCut = Math.min(over, el?.incentive || 0);
  const vacationByYear: Record<number, number> = {};
  let rest = over - incentiveCut;
  const years = electedYears(el);
  const cut = (y: number, n: number) => {
    if (n <= 0) return;
    vacationByYear[y] = (vacationByYear[y] || 0) + n;
    take(y, n);
    rest -= n;
  };
  // Earlier years first, each only as far as its balance can absorb (days
  // already used from it can't be taken back)...
  for (const y of years.slice(0, -1)) cut(y, Math.min(rest, electedVacationInYear(el, y), Math.max(0, balanceNow(y))));
  // ...then the rest from the later year, and anything still left from
  // whichever years have elected days remaining (overdrawing them, which
  // blocks the claim).
  for (const y of [...years].reverse()) cut(y, Math.min(rest, electedVacationInYear(el, y) - (vacationByYear[y] || 0)));

  return {
    needsDay,
    chargeYear,
    extraAfter,
    electionCut: { incentive: incentiveCut, vacationByYear },
    balanceBefore,
    balancesAfter,
    canPost: !(needsDay && balanceBefore <= 0),
    canClaim: Object.values(balancesAfter).every((b) => b >= 0),
  };
}

// The election left once a giveaway's election cut comes off it: the
// incentive days and each year's elected vacation drop by the cut, and years
// left with no days disappear. Pure: returns a new election.
export function applyElectionCut(el: ExtraElection, cut: ExtraElection): ExtraElection {
  const vacationByYear: Record<number, number> = {};
  for (const y of electedYears(el)) {
    const left = electedVacationInYear(el, y) - electedVacationInYear(cut, y);
    if (left > 0) vacationByYear[y] = left;
  }
  return { vacationByYear, incentive: el.incentive - cut.incentive };
}

// The schedule's settlement in today's shape, from data saved before charges
// were dated and elections split by year: each legacy per-schedule charge
// count becomes that many `legacy` charges dated on the schedule's start
// date, and each election's vacation days move to the start date's vacation
// year — so no year balance changes. A fractional old count can't become
// whole charges or elected days without changing a balance, so it fails the
// migration, naming the schedule and person, instead of being rounded.
// Idempotent: data already in the new shape passes through.
export function migrateLegacySettlement(schedule: LegacySettlement): {
  vacationCharges: VacationCharge[]; extraElections: Record<string, ExtraElection>;
} {
  const wholeDays = (n: unknown, userId: string, what: string) => {
    const days = Number(n) || 0;
    if (!Number.isInteger(days)) {
      throw new Error(
        `Can't migrate schedule ${schedule.id ?? schedule.startDate}: user ${userId} has ${days} ${what}, ` +
        'which is not a whole number of days. Fix it by hand, then restart.'
      );
    }
    return days;
  };
  const vacationCharges: VacationCharge[] = schedule.vacationCharges ? [...schedule.vacationCharges] : [];
  if (!schedule.vacationCharges) {
    for (const [userId, n] of Object.entries(schedule.vacationCharged || {})) {
      const days = wholeDays(n, userId, 'legacy vacation charges');
      for (let i = 0; i < days; i++) vacationCharges.push({ userId, date: schedule.startDate, cause: 'legacy' });
    }
  }
  const year = vacationYearOf(schedule.startDate);
  const extraElections: Record<string, ExtraElection> = {};
  for (const [userId, e] of Object.entries(schedule.extraElections || {})) {
    if ('vacationByYear' in e) {
      extraElections[userId] = e;
    } else {
      const vacation = wholeDays(e.vacation, userId, 'elected vacation days');
      extraElections[userId] = { vacationByYear: vacation ? { [year]: vacation } : {}, incentive: Number(e.incentive) || 0 };
    }
  }
  return { vacationCharges, extraElections };
}

// A schedule's settlement as saved before per-day vacation years (#37), or
// already in today's shape: per-schedule charge counts and single-number
// elected vacation.
export interface LegacySettlement {
  id?: string;
  startDate: string;
  vacationCharged?: Record<string, number>;
  vacationCharges?: VacationCharge[];
  extraElections?: Record<string, ExtraElection | { vacation: number; incentive: number }>;
}
