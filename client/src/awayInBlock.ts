// A person's away time as the build-schedule modal's people step shows it:
// the stretches overlapping the block, and whether they cover every day of
// the block that has a shift (the included shift types' due days, minus
// closed holidays). Must-off days are not away time and play no part.

import { scheduleSlots } from '../../shared/slots.js';
import type { AwayTime, Db } from '../../shared/types.js';

export interface AwayInBlock {
  stretches: AwayTime[]; // overlapping the block, earliest first
  entireBlock: boolean;  // away on every day of the block with a shift
}

export function awayInBlock(
  db: Pick<Db, 'awayTime' | 'shiftTypes' | 'holidays'>,
  userId: string,
  block: { startDate: string; endDate: string },
  shiftTypeIds: string[],
): AwayInBlock {
  const stretches = (db.awayTime || [])
    .filter((a) => a.userId === userId && a.start <= block.endDate && a.end >= block.startDate)
    .sort((a, b) => a.start.localeCompare(b.start));
  const shiftDays = new Set(scheduleSlots(db, { ...block, shiftTypeIds }).map((s) => s.date));
  const entireBlock = shiftDays.size > 0 &&
    [...shiftDays].every((date) => stretches.some((a) => a.start <= date && date <= a.end));
  return { stretches, entireBlock };
}
