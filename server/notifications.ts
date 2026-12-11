// Notifications: the messages in each person's Trades inbox. Trade steps
// notify the people a trade concerns; re-settling a schedule (ADR 0004)
// notifies everyone whose settlement someone else's action changed.

import { newId } from './db.js';
import { electedVacationInYear, electedYears, type Settlement } from '../shared/settlement.js';
import type { Db, ExtraElection, Schedule } from '../shared/types.js';

// Adds an unread notification for `userId`, about `tradeId` when a trade
// caused it.
export function notify(db: Db, userId: string, message: string, tradeId?: string) {
  db.notifications.push({
    id: newId('n'),
    userId,
    message,
    ...(tradeId === undefined ? {} : { tradeId }),
    read: false,
    createdAt: new Date().toISOString(),
  });
}

// "a", "a and b", "a, b and c".
function list(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

// An election in words: "1 day as incentive pay and 2 vacation days in
// 2099", or "nothing".
function electionLabel(el: ExtraElection | undefined): string {
  const parts = [
    ...(el?.incentive ? [`${count(el.incentive, 'day')} as incentive pay`] : []),
    ...electedYears(el).map((y) => `${count(electedVacationInYear(el, y), 'vacation day')} in ${y}`),
  ];
  return parts.length ? list(parts) : 'nothing';
}

// Tells each person whose charges or election `settled` changed what changed
// on `schedule`, `because` of someone else's action ("an admin reassigned a
// shift"). The person who acted (`actorId`) isn't told about their own
// action, and people whose settlement didn't change aren't told anything.
// These notifications belong to no trade.
export function notifySettlementChanges(
  db: Db, schedule: Pick<Schedule, 'startDate' | 'endDate'>, settled: Pick<Settlement, 'people'>,
  { actorId, because }: { actorId: string; because: string }
) {
  for (const [userId, p] of Object.entries(settled.people)) {
    if (userId === actorId) continue;
    const before = electionLabel(p.electionBefore);
    const after = electionLabel(p.electionAfter);
    const changes = [
      ...(p.chargesAdded.length ? [`vacation charged on ${list(p.chargesAdded.map((c) => c.date))}`] : []),
      ...(p.chargesRemoved.length ? [`no longer charged on ${list(p.chargesRemoved.map((c) => c.date))}`] : []),
      ...(before !== after ? [`extra-day election trimmed from ${before} to ${after}`] : []),
    ];
    if (!changes.length) continue;
    if (p.overdrawnYears.length)
      changes.push(`this overdraws your ${list(p.overdrawnYears.map(String))} vacation year${p.overdrawnYears.length === 1 ? '' : 's'}`);
    notify(db, userId,
      `Your settlement on the ${schedule.startDate} → ${schedule.endDate} schedule changed after ${because}: ${changes.join('; ')}.`);
  }
}
