// Cadence-based schedule blocks. Pure date math shared by server and client.
// Always local-time (never toISOString) to avoid off-by-one timezone bugs.

import type { Cadence, LengthUnit } from './types.js';

export interface Block {
  index: number;
  startDate: string;
  endDate: string;
}

export const UNITS: LengthUnit[] = ['days', 'weeks', 'months', 'quarters', 'years'];
const DAYS_PER: Record<string, number> = { days: 1, weeks: 7 };
const MONTHS_PER: Record<string, number> = { months: 1, quarters: 3, years: 12 };

const pad = (n: number): string => String(n).padStart(2, '0');
const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = (s: string): Date => new Date(s + 'T00:00:00');

export function todayYmd(): string {
  return ymd(new Date());
}

/** Whether `s` is a YYYY-MM-DD date string. */
export const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Whether `s` is an HH:MM clock time (a shift type's or outside shift type's start or end). */
export const isTime = (s: unknown): s is string => typeof s === 'string' && /^\d{2}:\d{2}$/.test(s);

export function addDaysLocal(dateStr: string, n: number): string {
  const d = parse(dateStr);
  d.setDate(d.getDate() + n);
  return ymd(d);
}

// Add n calendar months, clamping the day to the target month's length
// (e.g. Jan 31 + 1 month -> Feb 28/29).
export function addMonthsLocal(dateStr: string, n: number): string {
  const d = parse(dateStr);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return ymd(d);
}

// Validates an untrusted cadence payload (request body / form state).
export function isValidCadence(c: any): c is Cadence {
  return !!c
    && /^\d{4}-\d{2}-\d{2}$/.test(c.anchorDate || '')
    && UNITS.includes(c.lengthUnit)
    && Number.isInteger(c.lengthValue) && c.lengthValue >= 1;
}

export const sameCadence = (a: Cadence | null | undefined, b: Cadence | null | undefined): boolean =>
  !!a && !!b
  && a.anchorDate === b.anchorDate && a.lengthUnit === b.lengthUnit && a.lengthValue === b.lengthValue;

// The cadence change rule, shared by the settings command and the Settings
// form: what's wrong with saving `next` over `existing` as of `today`, or null.
// A changed cadence must start after today; the first one may start today.
// Saving the cadence unchanged is never a problem.
export function cadenceChangeProblem(existing: Cadence | null | undefined, next: Cadence, today: string): string | null {
  if (sameCadence(existing, next)) return null;
  if (existing && next.anchorDate <= today) return 'A new schedule start date must be in the future.';
  if (!existing && next.anchorDate < today) return 'The schedule start date cannot be in the past.';
  return null;
}

// First day of block i (i >= 0), counting from the anchor.
export function blockStart(cadence: Cadence, i: number): string {
  const { anchorDate, lengthUnit, lengthValue } = cadence;
  if (lengthUnit in DAYS_PER) {
    return addDaysLocal(anchorDate, i * lengthValue * DAYS_PER[lengthUnit]);
  }
  return addMonthsLocal(anchorDate, i * lengthValue * MONTHS_PER[lengthUnit]);
}

// Inclusive date range of block i: end = day before the next block starts.
export function blockRange(cadence: Cadence, i: number): Block {
  const startDate = blockStart(cadence, i);
  const endDate = addDaysLocal(blockStart(cadence, i + 1), -1);
  return { index: i, startDate, endDate };
}

// Smallest block index whose end is today or later — the "current" block
// (or block 0 if the anchor is in the future). Rolls past blocks off.
export function currentBlockIndex(cadence: Cadence, today: string): number {
  for (let i = 0; i < 100000; i++) {
    if (blockRange(cadence, i).endDate >= today) return i;
  }
  return 0;
}

// The selectable window: the blocks a schedule can be built or rebuilt for,
// the current one and the next 4. Shared, so the server's checks and the
// Admin tab agree.
export const selectableBlocks = (cadence: Cadence, today: string): Block[] => upcomingBlocks(cadence, today, 5);

// The current block plus the next (count-1) blocks.
export function upcomingBlocks(cadence: Cadence, today: string, count = 5): Block[] {
  const start = currentBlockIndex(cadence, today);
  const out: Block[] = [];
  for (let k = 0; k < count; k++) out.push(blockRange(cadence, start + k));
  return out;
}
