// What a preference note may be (GLOSSARY.md): the writer's wishes in their
// own words, at most PREFERENCE_NOTE_MAX characters once trimmed. Empty or
// whitespace-only text means no note. The one place the rule lives: the
// person-edit command and the Preferences page both go through it (ADR 0003).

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
} as const;
