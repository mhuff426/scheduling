// Admin review of flagged preference notes (#120, ADR 0007): an admin clears
// a flag, so the note may reach the agent, or upholds it, so it stays unused.
// The decision sits on the note beside the flag and its reason; editing the
// note replaces it (people.ts), which drops the decision and screens again.
// Whether a note may reach the agent is mayReachAgent (shared/preferenceNote.ts).
import { notify } from './notifications.js';
import { PREFERENCE_NOTE_REVIEW_TOLD } from '../shared/preferenceNote.js';
import { ok, refuse, requireCan, type CommandContext, type Outcome } from './outcome.js';
import type { Db, PreferenceNote } from '../shared/types.js';

export interface NoteReview {
  id: string;        // the writer's id
  decision: unknown; // 'cleared' | 'upheld'
  text: unknown;     // the note's text as the admin read it
}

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
  notify(db, id, PREFERENCE_NOTE_REVIEW_TOLD[decision]);
  return ok(note);
}
