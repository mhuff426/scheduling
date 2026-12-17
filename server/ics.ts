// Builds an iCalendar (.ics) file from a person's shifts and outside shifts so they can be
// imported into Google Calendar, Apple Calendar, Outlook, etc.
// Times are emitted as floating local times, which is the right behavior for
// shift work (an 8am shift is 8am wherever the workplace is).

import type { Db, Schedule, User } from '../shared/types.js';

function icsEscape(s: string): string {
  return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
}

function dt(date: string, time: string): string {
  return date.replace(/-/g, '') + 'T' + time.replace(':', '') + '00';
}

function addDays(date: string, n: number): string {
  const d = new Date(date + 'T00:00:00');
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

// One calendar event: something the person works, at a type's times.
type IcsEvent = { uid: string; date: string; startTime: string; endTime: string; name: string; description: string };

/**
 * A person's calendar export of one schedule: their shifts on it, plus their
 * own outside shifts within its dates, labelled with the outside shift
 * type's name and times (#151). Nobody else's outside shifts are ever read.
 */
export function scheduleIcs(db: Db, schedule: Schedule, person: User): string {
  const events: IcsEvent[] = [];
  for (const a of schedule.assignments) {
    if (a.userId !== person.id) continue;
    const st = db.shiftTypes.find((s) => s.id === a.shiftTypeId);
    if (!st) continue;
    events.push({
      uid: `${schedule.id}-${a.date}-${st.id}-${person.id}`, date: a.date, startTime: st.startTime, endTime: st.endTime,
      name: st.name, description: `${st.name} shift for ${person.name}`,
    });
  }
  for (const o of db.outsideShifts ?? []) {
    if (o.userId !== person.id || o.date < schedule.startDate || o.date > schedule.endDate) continue;
    const ot = (db.outsideShiftTypes ?? []).find((t) => t.id === o.outsideShiftTypeId);
    if (!ot) continue;
    events.push({
      uid: `${schedule.id}-${o.id}`, date: o.date, startTime: ot.startTime, endTime: ot.endTime,
      name: ot.name, description: `${ot.name} outside shift for ${person.name}`,
    });
  }
  events.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  return buildIcs(person, events);
}

function buildIcs(user: User, events: IcsEvent[]): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//ShiftScheduler//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEscape(user.name + ' — Work Shifts')}`,
  ];
  for (const e of events) {
    // Overnight shift: end time at or before start time rolls to the next day.
    const endDate = e.endTime <= e.startTime ? addDays(e.date, 1) : e.date;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.uid}@shiftscheduler`,
      `DTSTAMP:${stamp}`,
      `DTSTART:${dt(e.date, e.startTime)}`,
      `DTEND:${dt(endDate, e.endTime)}`,
      `SUMMARY:${icsEscape(e.name)}`,
      `DESCRIPTION:${icsEscape(e.description)}`,
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}
