// Admin review of flagged preference notes (#120, ADR 0007): an admin clears
// a flag, so the note may reach the agent, or upholds it, so it stays unused.
// The decision sits on the note beside the flag and its reason; editing the
// note replaces it (people.ts), which drops the decision and screens again.
// Whether a note may reach the agent is mayReachAgent (shared/preferenceNote.ts).
import { notify } from './notifications.js';
import { ok, refuse, requireCan, type CommandContext, type Outcome } from './outcome.js';
import type { Db, PreferenceNote, PreferenceNoteReview } from '../shared/types.js';

export interface NoteReview {
  id: string;        // the writer's id
  decision: unknown; // 'cleared' | 'upheld'
  text: unknown;     // the note's text as the admin read it
}

// What the writer is told. Never the note's text or reason: the writer has
// those on their Preferences screen.
const TOLD: Record<PreferenceNoteReview, string> = {
  cleared: 'An admin cleared the flag on your preference note. It can be used when a schedule is reworked.',
  upheld: "An admin upheld the flag on your preference note. It isn't used when a schedule is reworked; edit it to have it screened again.",
};

/**
 * Records an admin's decision on `id`'s flagged note and tells the writer.
 * Refuses unless the note is flagged and still says `text`. Doesn't bump the
 * writer's version: a review isn't their edit, and mustn't make their next
 * save conflict.
 */
export function reviewPreferenceNote(
  db: Db, { actor }: CommandContext, { id, decision, text }: NoteReview
): Outcome<PreferenceNote> {
  const no = requireCan(actor, 'managePeople');
  if (no) return no;
  if (decision !== 'cleared' && decision !== 'upheld') return refuse('invalid', 'Choose Clear flag or Uphold.');
  const note = db.users.find((u) => u.id === id)?.preferenceNote;
  if (!note) return refuse('not_found', 'That person has no preference note.');
  if (note.text !== text) return refuse('stale', 'This note has changed since you read it. Reload to see it.');
  if (note.status !== 'flagged') return refuse('conflict', 'Only a flagged note can be reviewed.');
  note.review = decision;
  notify(db, id, TOLD[decision]);
  return ok(note);
}
