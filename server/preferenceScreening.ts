// Screening preference notes (#119, ADR 0007): Claude reads each saved note
// and it becomes Passed or Flagged with a reason. Screening is a network call,
// so it never runs inside a command's transaction: the note is saved
// unscreened first, then screened here, and the verdict is written back only
// if the note still says what was screened. A verdict for text since edited
// is thrown away (the edit is screened on its own).
//
// With no key, or when the call fails, the note stays Not yet screened; the
// agent pass (#114) calls screenUnscreenedNotes before it starts.
import { readFileSync } from 'node:fs';
import type Anthropic from '@anthropic-ai/sdk';
import type { Mutate } from './outcome.js';
import { HAIKU } from './claude.js';
import { can } from './capabilities.js';
import { notify } from './notifications.js';
import type { Db, PreferenceNote, PreferenceNoteFlag, User } from '../shared/types.js';

/** What the screener makes of a note's text. */
export type Verdict =
  | { status: 'passed' }
  | { status: 'flagged'; flag: PreferenceNoteFlag; reason: string };

/** Reads a note and says whether it passes. Throws when it can't tell (the call failed). */
export type Screener = (text: string) => Promise<Verdict>;

/** Where screening reads and writes the data, and how it gets a screener. */
export interface ScreeningDeps {
  read: () => Promise<Db>;
  mutate: Mutate;
  /** The screener, or null when none can be had (no API key set). */
  screener: () => Promise<Screener | null>;
}

/**
 * How a screening ended: the note's new status ('unscreened' when there was
 * no screener or it failed), 'stale' when the note changed meanwhile, or
 * 'nothing-to-screen' when there is no unscreened note.
 */
export type ScreeningResult = 'passed' | 'flagged' | 'unscreened' | 'stale' | 'nothing-to-screen';

/**
 * Screens `userId`'s note if it is unscreened, and writes the verdict back
 * if the note is still the text that was screened.
 */
export async function screenNote(deps: ScreeningDeps, userId: string): Promise<ScreeningResult> {
  const note = (await deps.read()).users.find((u) => u.id === userId)?.preferenceNote;
  if (!note || note.status !== 'unscreened') return 'nothing-to-screen';
  return screenText(deps, await deps.screener(), userId, note.text);
}

/**
 * After a save: screens the note if the save changed its text (a new note or
 * an edit), as "screened when saved" asks. Any other save (a theme, a roster
 * edit, the same text again) leaves the note as it is, even if unscreened.
 * `before` is the note as it was before the save; `after` is the saved person.
 */
export async function screenSavedNote(
  deps: ScreeningDeps, before: PreferenceNote | undefined, after: User
): Promise<ScreeningResult> {
  const note = after.preferenceNote;
  if (!note || note.text === before?.text) return 'nothing-to-screen';
  return screenNote(deps, after.id);
}

/**
 * Screens every note that is Not yet screened, one at a time, and leaves the
 * rest as they are. The agent pass (#114) calls this before it starts.
 * Returns how each went, by the writer's id.
 */
export async function screenUnscreenedNotes(deps: ScreeningDeps): Promise<Record<string, ScreeningResult>> {
  const unscreened = (await deps.read()).users
    .filter((u) => u.preferenceNote?.status === 'unscreened')
    .map((u) => ({ userId: u.id, text: u.preferenceNote!.text }));
  if (!unscreened.length) return {};
  const screener = await deps.screener();
  const results: Record<string, ScreeningResult> = {};
  for (const { userId, text } of unscreened) results[userId] = await screenText(deps, screener, userId, text);
  return results;
}

async function screenText(
  deps: ScreeningDeps, screener: Screener | null, userId: string, text: string
): Promise<ScreeningResult> {
  if (!screener) return 'unscreened';
  let verdict: Verdict;
  try {
    verdict = await screener(text);
  } catch (err) {
    // Only the kind of failure: an SDK error's message may carry request details.
    console.error(`[screening] ${userId}'s note stays unscreened: ${err instanceof Error ? err.name : typeof err}`);
    return 'unscreened';
  }
  return deps.mutate((db) => recordVerdict(db, userId, text, verdict));
}

// Writes `verdict` onto `userId`'s note, but only if it is still `text` and
// still unscreened.
function recordVerdict(db: Db, userId: string, text: string, verdict: Verdict): ScreeningResult {
  const user = db.users.find((u) => u.id === userId);
  const note = user?.preferenceNote;
  if (!user || !note || note.text !== text || note.status !== 'unscreened') return 'stale';
  user.preferenceNote = verdict.status === 'passed'
    ? { text, status: 'passed' }
    : { text, status: 'flagged', flag: verdict.flag, reason: verdict.reason };
  // The message names whose note, never what it says: admins read the note
  // and its reason on the Admin screen.
  if (verdict.status === 'flagged') {
    for (const admin of db.users.filter((u) => can(u, 'managePeople'))) {
      notify(db, admin.id, `${user.name}'s preference note was flagged. Review it under Admin → Preference notes.`);
    }
  }
  return verdict.status;
}

// ---------------------------------------------------------------------------
// The Claude screener
// ---------------------------------------------------------------------------

/** The screening skill: the system prompt, kept in the repo beside the agent's. */
export const SCREENING_SKILL = readFileSync(new URL('./agent/skills/screen-preference-note.md', import.meta.url), 'utf8');

const FLAGS: readonly PreferenceNoteFlag[] = ['rules-out', 'other-people', 'instructions', 'off-limits'];

// What a flag says when the screener gives no reason of its own.
const PLAIN_REASON: Record<PreferenceNoteFlag, string> = {
  'rules-out': 'It rules out a whole kind of shift or day.',
  'other-people': 'It mentions or asks about other people.',
  'instructions': 'It gives the scheduler instructions.',
  'off-limits': 'It asks about required shifts, the shift maximum, vacation or pay.',
};

const REASON_MAX = 300;

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['passed', ...FLAGS] },
    reason: { type: 'string' },
  },
  required: ['outcome', 'reason'],
  additionalProperties: false,
};

/** A Screener that asks Claude (claude-haiku-5-5, the screening skill) through `client`. */
export function claudeScreener(client: Anthropic): Screener {
  return async (text) => {
    const reply = await client.messages.create({
      model: HAIKU,
      max_tokens: 1024,
      system: SCREENING_SKILL,
      messages: [{ role: 'user', content: `<note>\n${text}\n</note>` }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: ANSWER_SCHEMA } },
    });
    return verdictFrom(reply);
  };
}

// The verdict in Claude's answer; throws when there isn't one.
function verdictFrom(reply: Anthropic.Message): Verdict {
  if (reply.stop_reason === 'refusal') throw new Error('The screener declined to answer.');
  const block = reply.content.find((b) => b.type === 'text');
  if (!block || block.type !== 'text') throw new Error('The screener gave no answer.');
  let answer: { outcome?: unknown; reason?: unknown };
  try {
    answer = JSON.parse(block.text);
  } catch {
    throw new Error("The screener's answer wasn't JSON.");
  }
  if (answer.outcome === 'passed') return { status: 'passed' };
  const flag = FLAGS.find((f) => f === answer.outcome);
  if (!flag) throw new Error("The screener's answer had no known outcome.");
  const reason = typeof answer.reason === 'string' ? answer.reason.trim() : '';
  return { status: 'flagged', flag, reason: reason ? reason.slice(0, REASON_MAX) : PLAIN_REASON[flag] };
}
