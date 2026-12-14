// Settlement: the accounting that turns a schedule's outcome into vacation
// charges, extra days and year balances (see GLOSSARY.md). Pure and shared by
// the server and the browser — every settlement rule lives here, so the two
// can't drift apart. Each function takes only the slice of state it reads, so
// the browser's per-tab data satisfies it.

import type { Assignment, ExtraElection, PersonValues, ShiftType, TimeOff, User, VacationCharge } from './types.js';

// The one counting rule: a shift counts toward required shifts and the shift
// maximum when its shift type exists and isn't standby. Shifts of a deleted
// shift type (undefined) don't count.
export function isCountingShiftType(st: Pick<ShiftType, 'standby'> | undefined): boolean {
  return !!st && !st.standby;
}

// Whether a shift type is scheduled: any saved schedule (past, current or
// future) has a person on a shift of that type (ADR 0005). Unfilled slots and
// contractor shifts don't count, and neither does a generated schedule that
// hasn't been saved: pass only saved schedules. Both the standby lock and the
// delete refusal (ADR 0009) rest on this one check.
export function isShiftTypeScheduled(
  data: { schedules: { assignments: Assignment[] }[] },
  st: Pick<ShiftType, 'id'>
): boolean {
  return data.schedules.some((s) => s.assignments.some((a) => a.shiftTypeId === st.id && !!a.userId));
}

// Whether a shift type's standby setting is locked: the reason it can't
// change, or null when it can. It locks once the shift type is scheduled, so
// past schedules keep meaning what they meant when they were worked (ADR 0005).
export function standbyLock(
  data: { schedules: { assignments: Assignment[] }[] },
  st: Pick<ShiftType, 'id' | 'name'>
): string | null {
  return isShiftTypeScheduled(data, st) ? `${st.name} is already scheduled; make a new shift type to change standby.` : null;
}

// Why a shift type can't be deleted, or null when it can: a scheduled type is
// retired instead (ADR 0009), since its shifts would stop counting.
export function deleteLock(
  data: { schedules: { assignments: Assignment[] }[] },
  st: Pick<ShiftType, 'id' | 'name'>
): string | null {
  return isShiftTypeScheduled(data, st) ? `${st.name} is already scheduled, so it can't be deleted. Retire it instead.` : null;
}

// Why a shift type can't be retired, or null when it can: only a scheduled
// type is retired; one never scheduled is deleted instead (ADR 0009).
export function retireLock(
  data: { schedules: { assignments: Assignment[] }[] },
  st: Pick<ShiftType, 'id' | 'name'>
): string | null {
  return isShiftTypeScheduled(data, st) ? null : `${st.name} was never scheduled, so delete it instead.`;
}

// The shift types a new schedule can include: every one not retired.
export const activeShiftTypes = <T extends Pick<ShiftType, 'retired'>>(shiftTypes: T[]): T[] =>
  shiftTypes.filter((s) => !s.retired);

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

// The days charged as vacation to cover a shortfall against the required
// shifts: must-off days in the block the person did NOT work, earliest
// first, one per shortfall shift, skipping a day once its vacation year's
// balance (floored at zero) is used up. Each vacation year's balance is its
// own limit. A worked must-off day (possible once it was unaffordable) caused
// no shortfall, so it is never charged. Fixed charges (giveaway and legacy,
// by date) count toward the required shifts first, and a day already
// carrying one is never charged again. Whatever is left of the shortfall
// once this runs out is an uncovered shortfall.
export function shortfallCharges({ required, counting, fixed = [], mustOffDates, worked, yearBalance }: {
  required: number; counting: number; fixed?: string[]; mustOffDates: string[];
  worked: (date: string) => boolean; yearBalance: (year: number) => number;
}): string[] {
  let short = Math.max(0, required - counting - fixed.length);
  const left = new Map<number, number>();
  const charged: string[] = [];
  const taken = new Set(fixed);
  for (const date of [...mustOffDates].sort()) {
    if (short <= 0) break;
    if (worked(date) || taken.has(date)) continue;
    taken.add(date);
    const year = vacationYearOf(date);
    if (!left.has(year)) left.set(year, Math.max(0, yearBalance(year)));
    if (left.get(year)! <= 0) continue;
    left.set(year, left.get(year)! - 1);
    charged.push(date);
    short--;
  }
  return charged;
}

// How much of an extra-day election no longer fits in `extra` extra days, in
// the trim order: incentive days first, then the earlier vacation year's days
// as far as that year's balance (before the trim) can absorb, the rest from
// the later year — and anything still left from whichever years have elected
// days remaining, overdrawing them. No election, or one that fits, cuts
// nothing.
export function electionTrim(
  el: ExtraElection | undefined, extra: number, balance: (year: number) => number
): ExtraElection {
  const over = Math.max(0, electedVacation(el) + (el?.incentive || 0) - extra);
  const incentive = Math.min(over, el?.incentive || 0);
  const vacationByYear: Record<number, number> = {};
  let rest = over - incentive;
  const years = electedYears(el);
  const cut = (y: number, n: number) => {
    if (n <= 0) return;
    vacationByYear[y] = (vacationByYear[y] || 0) + n;
    rest -= n;
  };
  // Earlier years first, each only as far as its balance can absorb (days
  // already used from it can't be taken back)...
  for (const y of years.slice(0, -1)) cut(y, Math.min(rest, electedVacationInYear(el, y), Math.max(0, balance(y))));
  // ...then the rest from the later year, and anything still left from
  // whichever years have elected days remaining.
  for (const y of [...years].reverse()) cut(y, Math.min(rest, electedVacationInYear(el, y) - (vacationByYear[y] || 0)));
  return { incentive, vacationByYear };
}

// The election left once a trim's cut (electionTrim) comes off it: the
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

// The must-off days a person has inside a schedule's dates: the days a
// shortfall charge can land on.
export function mustOffInRange<T extends Pick<TimeOff, 'userId' | 'date' | 'type'>>(
  data: { timeOff: T[] }, userId: string, { startDate, endDate }: { startDate: string; endDate: string }
): T[] {
  return data.timeOff.filter((t) => t.userId === userId && t.type === 'vacation' && t.date >= startDate && t.date <= endDate);
}

const isFixedCharge = (c: VacationCharge) => c.cause !== 'shortfall';

// One person's settlement on one schedule, from their standing on it: the
// step every settlement goes through (the generator calls it directly, with
// its live mid-build state, to predict charges). Fixed charges (giveaway and
// legacy) are kept and count toward required shifts first. When the extra
// days left are fewer than elected, the election is trimmed in the trim
// order (electionTrim). Then the shortfall is charged from scratch on
// unworked must-off days (shortfallCharges), against each year's balance
// after the trim. `yearBalance` is the person's balance across every
// schedule, leaving out this schedule's shortfall charges. Trimming happens
// only when the person isn't short, and a short person charges only once
// the election is trimmed to nothing, so neither step feeds the other.
export function settlePerson({ required, counting, fixed, mustOffDates, worked, election, yearBalance }: {
  required: number; counting: number; fixed: string[]; mustOffDates: string[];
  worked: (date: string) => boolean; election?: ExtraElection; yearBalance: (year: number) => number;
}): { shortfallCharges: string[]; electionCut: ExtraElection } {
  const electionCut = electionTrim(election, Math.max(0, counting + fixed.length - required), yearBalance);
  return {
    electionCut,
    shortfallCharges: shortfallCharges({
      required, counting, fixed, mustOffDates, worked,
      yearBalance: (y) => yearBalance(y) - electedVacationInYear(electionCut, y),
    }),
  };
}

// What settling a schedule did to one person, for the callers that confirm,
// refuse or notify on it.
export interface PersonSettlement {
  // Charges settling adds (new shortfall charges, and any giveaway charges
  // passed in) and removes (shortfall charges no longer needed).
  chargesAdded: VacationCharge[];
  chargesRemoved: VacationCharge[];
  // The shortfall the person's giveaway and legacy charges don't cover: what
  // shortfall charges then cover, as far as unworked must-off days and year
  // balances allow (the rest is an uncovered shortfall).
  shortfallToCover: number;
  electionBefore: ExtraElection | undefined;
  electionAfter: ExtraElection | undefined;
  // Vacation years settling leaves below zero that it lowered: a trim took
  // back elected days already used, or a giveaway charge took a day there
  // wasn't. A year that was already negative and didn't go lower isn't one.
  overdrawnYears: number[];
}

export interface Settlement {
  // The schedule's charges and elections once settled. Pure: the caller
  // stores them.
  vacationCharges: VacationCharge[];
  extraElections: Record<string, ExtraElection>;
  // Every person settled, keyed by user id.
  people: Record<string, PersonSettlement>;
}

type SettlingSchedule = SettledSchedule & SettledYearSchedule & {
  id?: string; startDate: string; endDate: string; userIds?: string[] | null;
  personValues?: Record<string, PersonValues>;
};

type SettlingData = {
  shiftTypes: ShiftType[]; users: (SettledPerson & Pick<User, 'vacationDays'>)[];
  timeOff: Pick<TimeOff, 'userId' | 'date' | 'type'>[];
  schedules?: (SettledYearSchedule & { id?: string })[];
};

// Settles a whole schedule from its current assignments (ADR 0004): the one
// settlement path. Everyone on the schedule (its included people, and
// anyone holding a shift, a charge or an election on it) is settled through
// settlePerson. Giveaway and legacy charges stay as they are; shortfall
// charges are recomputed, keeping the ones still needed. `giveawayCharges`
// are new fixed charges to add first (a claimed giveaway). `data.schedules`
// may or may not hold this schedule (a build's draft isn't saved yet): it is
// left out and the schedule as passed counts instead. Settling a schedule
// whose assignments haven't changed gives back the same charges and
// elections.
export function settleSchedule(
  data: SettlingData,
  schedule: SettlingSchedule,
  { giveawayCharges = [] }: { giveawayCharges?: VacationCharge[] } = {}
): Settlement {
  const others = (data.schedules || []).filter((s) => s !== schedule && !(schedule.id && s.id === schedule.id));
  const before = schedule.vacationCharges || [];
  const fixedAll = [...before.filter(isFixedCharge), ...giveawayCharges];
  const electionsBefore = schedule.extraElections || {};
  const onSchedule = new Set([
    ...schedule.assignments.map((a) => a.userId),
    ...[...before, ...giveawayCharges].map((c) => c.userId),
    ...Object.keys(electionsBefore),
  ]);
  const included = (id: string) => !Array.isArray(schedule.userIds) || schedule.userIds.includes(id) || onSchedule.has(id);
  const people = data.users.filter((u) => included(u.id));

  // Shortfall charges are left out of every balance this schedule settles
  // against; its fixed charges and elections stay in.
  const unsettled = { vacationCharges: fixedAll, extraElections: electionsBefore };
  const extraElections: Record<string, ExtraElection> = { ...electionsBefore };
  const shortfallDates = new Map<string, Set<string>>();
  const toCover = new Map<string, number>();
  for (const user of people) {
    const person = personOnSchedule(schedule, user);
    const election = electionsBefore[user.id];
    const required = requiredShifts(person);
    const counting = countingShifts(data, schedule, user.id);
    const fixed = fixedAll.filter((c) => c.userId === user.id).map((c) => c.date);
    toCover.set(user.id, Math.max(0, required - counting - fixed.length));
    const { shortfallCharges: dates, electionCut } = settlePerson({
      required, counting, fixed,
      mustOffDates: mustOffInRange(data, user.id, schedule).map((t) => t.date),
      worked: (date) => schedule.assignments.some((a) => a.userId === user.id && a.date === date),
      election,
      yearBalance: (y) => yearBalance({ schedules: [...others, unsettled] }, user, y).balance,
    });
    shortfallDates.set(user.id, new Set(dates));
    if (election && electionCut.incentive + electedVacation(electionCut) > 0)
      extraElections[user.id] = applyElectionCut(election, electionCut);
  }

  // Unchanged charges keep their places; new ones go at the end.
  const vacationCharges: VacationCharge[] = [];
  const removed: VacationCharge[] = [];
  for (const c of before) {
    const still = shortfallDates.get(c.userId);
    if (isFixedCharge(c) || !still) vacationCharges.push(c);
    else if (still.delete(c.date)) vacationCharges.push(c);
    else removed.push(c);
  }
  const added: VacationCharge[] = [...giveawayCharges];
  for (const user of people)
    for (const date of shortfallDates.get(user.id)!) added.push({ userId: user.id, date, cause: 'shortfall' });
  vacationCharges.push(...added);

  const settled = { vacationCharges, extraElections };
  const report: Record<string, PersonSettlement> = {};
  for (const user of people) {
    const years = new Set([
      ...vacationYearsOf(schedule),
      ...[...before, ...vacationCharges].filter((c) => c.userId === user.id).map((c) => vacationYearOf(c.date)),
      ...electedYears(electionsBefore[user.id]),
    ]);
    const balance = (s: SettledYearSchedule, y: number) => yearBalance({ schedules: [...others, s] }, user, y).balance;
    report[user.id] = {
      chargesAdded: added.filter((c) => c.userId === user.id),
      chargesRemoved: removed.filter((c) => c.userId === user.id),
      shortfallToCover: toCover.get(user.id)!,
      electionBefore: electionsBefore[user.id],
      electionAfter: extraElections[user.id],
      overdrawnYears: [...years].sort((a, b) => a - b)
        .filter((y) => balance(settled, y) < 0 && balance(settled, y) < balance(schedule, y)),
    };
  }
  return { vacationCharges, extraElections, people: report };
}

export interface GiveawayCost {
  // Losing the shift leaves the giver short once their giveaway and legacy
  // charges count, so claiming it charges them one vacation day, dated on
  // the shift's day. Standby shifts never count, so giving one away never
  // needs a day.
  needsDay: boolean;
  // The vacation year that day (and so the charge) belongs to.
  chargeYear: number;
  // Posting is refused only when a day is needed and the charge year has none
  // left (an election trim isn't considered until claim time).
  canPost: boolean;
  // The schedule settled as the claim settles it: the shift with the claimer
  // (or with nobody, for a preview), plus the giveaway charge when a day is
  // needed. The claim checks it for overdrawn years and stores it.
  settlement: Settlement;
}

// What giving `offered` away costs its giver: a dry run of settleSchedule on
// the schedule as the claim would leave it (ADR 0004), so the preview, the
// posting check and the claim can't disagree. Pure.
export function giveawayCost(
  data: SettlingData, schedule: SettlingSchedule, giverId: string,
  offered: { date: string; shiftTypeId: string }, claimerId?: string
): GiveawayCost {
  const isOffered = (a: Assignment) =>
    a.userId === giverId && a.date === offered.date && a.shiftTypeId === offered.shiftTypeId;
  const after = {
    ...schedule,
    assignments: claimerId
      ? schedule.assignments.map((a) => (isOffered(a) ? { ...a, userId: claimerId } : a))
      : schedule.assignments.filter((a) => !isOffered(a)),
  };
  const withoutCharge = settleSchedule(data, after);
  const needsDay = isCountingShiftType(data.shiftTypes.find((s) => s.id === offered.shiftTypeId)) &&
    (withoutCharge.people[giverId]?.shortfallToCover ?? 0) > 0;
  const chargeYear = vacationYearOf(offered.date);
  const giver = data.users.find((u) => u.id === giverId);
  return {
    needsDay,
    chargeYear,
    canPost: !needsDay || (!!giver && yearBalance(data, giver, chargeYear).balance > 0),
    settlement: needsDay
      ? settleSchedule(data, after, { giveawayCharges: [{ userId: giverId, date: offered.date, cause: 'giveaway' }] })
      : withoutCharge,
  };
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
