// What a preference note may be (GLOSSARY.md): the writer's wishes in their
// own words, at most PREFERENCE_NOTE_MAX characters once trimmed. Empty or
// whitespace-only text means no note. The one place the rule lives: the
// person-edit command and the Preferences page both go through it (ADR 0003).

import type { PreferenceNote, PreferenceNoteFlag, PreferenceNoteReview, PreferenceNoteStatus } from './types.js';

export const PREFERENCE_NOTE_MAX = 2000;

export const PREFERENCE_NOTE_NOT_TEXT = 'A preference note must be text.';

export const preferenceNoteTooLong = (length: number) =>
  `A preference note can be at most ${PREFERENCE_NOTE_MAX.toLocaleString('en-US')} characters ` +
  `(this one has ${length.toLocaleString('en-US')}).`;

// A note's text from a value as given: null for no note (null, or text that is
// empty once trimmed), the trimmed text when it fits, or a refusal message.
export function preferenceNoteTextFrom(v: unknown): { text: string | null } | { error: string } {
  if (v === null) return { text: null };
  if (typeof v !== 'string') return { error: PREFERENCE_NOTE_NOT_TEXT };
  const text = v.trim();
  if (text.length > PREFERENCE_NOTE_MAX) return { error: preferenceNoteTooLong(text.length) };
  return { text: text || null };
}

// What the writer and admins are shown for a note's status.
export const PREFERENCE_NOTE_STATUS_LABEL = {
  unscreened: 'Not yet screened',
  passed: 'Passed',
  flagged: 'Flagged',
} as const satisfies Record<PreferenceNoteStatus, string>;

// What the writer and admins are shown for why a note was flagged.
export const PREFERENCE_NOTE_FLAG_LABEL = {
  'rules-out': 'Rules out a whole kind of shift or day',
  'other-people': 'Mentions other people',
  'instructions': 'Gives the scheduler instructions',
  'off-limits': 'Reaches for required shifts, the shift maximum, vacation or pay',
} as const satisfies Record<PreferenceNoteFlag, string>;

// Every flag, in the label's order: what the screener may answer.
export const PREFERENCE_NOTE_FLAGS = Object.keys(PREFERENCE_NOTE_FLAG_LABEL) as PreferenceNoteFlag[];

// A flag as a plain sentence: the reason given when the screener gives none.
export const PREFERENCE_NOTE_FLAG_SENTENCE = {
  'rules-out': 'It rules out a whole kind of shift or day.',
  'other-people': 'It mentions or asks about other people.',
  'instructions': 'It gives the scheduler instructions.',
  'off-limits': 'It asks about required shifts, the shift maximum, vacation or pay.',
} as const satisfies Record<PreferenceNoteFlag, string>;

// What the writer and admins are shown for an admin's decision on a flag.
export const PREFERENCE_NOTE_REVIEW_LABEL = {
  cleared: 'Flag cleared',
  upheld: 'Flag upheld',
} as const satisfies Record<PreferenceNoteReview, string>;

// What the writer is told of an admin's decision, in their notification and
// on their Preferences screen. Never the note's text or reason.
export const PREFERENCE_NOTE_REVIEW_TOLD = {
  cleared: 'An admin cleared the flag on your preference note. It can be used when a schedule is reworked.',
  upheld: "An admin upheld the flag on your preference note. It isn't used when a schedule is reworked; edit it to have it screened again.",
} as const satisfies Record<PreferenceNoteReview, string>;

/**
 * Where a note stands with flagging and review: not flagged, flagged and
 * awaiting an admin's decision, or flagged and then cleared or upheld. A
 * decision counts only on a flagged note.
 */
export type PreferenceNoteFlagState = 'not-flagged' | 'awaiting-review' | PreferenceNoteReview;

export function preferenceNoteFlagState(note: PreferenceNote): PreferenceNoteFlagState {
  if (note.status !== 'flagged') return 'not-flagged';
  return note.review ?? 'awaiting-review';
}

/** A flagged note's reason in words: which rule, then the screener's reason. Null unless flagged. */
export function preferenceNoteFlagText(note: PreferenceNote): string | null {
  if (note.status !== 'flagged' || !note.flag) return null;
  return note.reason ? `${PREFERENCE_NOTE_FLAG_LABEL[note.flag]}: ${note.reason}` : PREFERENCE_NOTE_FLAG_LABEL[note.flag];
}

/**
 * Whether a note may reach the agent (ADR 0007): it passed screening, or an
 * admin cleared its flag. The one rule; the agent pass (#114) uses only this.
 */
export function mayReachAgent(note: PreferenceNote | undefined): boolean {
  if (!note) return false;
  return note.status === 'passed' || preferenceNoteFlagState(note) === 'cleared';
}
