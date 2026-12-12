// A generator draft (GLOSSARY.md): the schedule as the generator built it for
// a Build or Rebuild, not yet saved. Making one touches no data; saving it
// (saveDraft in ./schedules.ts) stores the schedule, moves the rotation cursor
// and settles it (ADR 0004). Between the two the agent pass (ADR 0007) can hold
// the draft, apply moves to a copy of its schedule, and then save either.
//
// The draft is plain data (JSON-safe), so it can be kept in memory or stored
// as a pending preview.

import { createHash } from 'crypto';
import type { Db, Schedule } from '../shared/types.js';

export interface GeneratorDraft {
  // The unsaved schedule: what saving stores. A Build's has a new id and
  // version 1; a Rebuild's keeps the old schedule's id, one version on.
  schedule: Schedule;
  // The schedule a Rebuild replaces (its id and the version the draft was
  // made from), or null for a Build.
  replaces: { id: string; version: number } | null;
  // Where saving moves the rotation cursor.
  nextRotationCursor: number;
  // A fingerprint of everything the build read (see draftFingerprint): saving
  // is refused when the data no longer matches it.
  fingerprint: string;
}

export const STALE_DRAFT = 'This changed since the draft was made — run again';

/**
 * A fingerprint of everything a Build or Rebuild reads: people, must-off and
 * preferred-off days, away time, shift types, role tags, settings, holidays,
 * schedules (a trade, election or reassignment bumps its schedule) and the
 * rotation cursor. Preference notes are left out: the generator doesn't read
 * them, and screening one mid-run mustn't make the draft stale.
 */
export function draftFingerprint(db: Db): string {
  const read = {
    users: db.users.map(({ preferenceNote: _note, ...u }) => u),
    roles: db.roles,
    shiftTypes: db.shiftTypes,
    settings: db.settings,
    timeOff: db.timeOff,
    awayTime: db.awayTime,
    holidays: db.holidays,
    schedules: db.schedules,
    rotationCursor: db.meta?.rotationCursor ?? 0,
  };
  return createHash('sha256').update(canonicalJson(read)).digest('hex');
}

// JSON with object keys sorted, so the same data always gives the same text
// whatever order its keys were set in (loading from MySQL vs a command).
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
