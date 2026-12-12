// Run instructions (#125, GLOSSARY.md): the admin's guidance for one agent
// pass. The agent sees people only by the run's opaque ids (ADR 0007), so the
// server swaps each person's name in the instructions for their id before
// they are sent. A name it can't match (no one has it, or two people share
// it) is sent as written, and the preview warns "Couldn't match a name".
//
// Matching is by whole word and by case: a person's full name, or a first or
// last name no one else has. Anything else that looks like a name (a
// capitalised word mid-sentence that isn't a day, a month or one of the
// app's own words such as a shift type) is reported as unmatched.

import type { Db } from '../shared/types.js';

export interface NameSwap {
  /** The instructions with every matched name replaced by the person's id. */
  text: string;
  /** Names it couldn't match, as written, each once, in the order they appear. */
  unmatched: string[];
}

const LETTER = String.raw`[\p{L}\p{N}]`;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ORDINARY = ['I', ...DAYS, ...DAYS.map((d) => `${d}s`), ...MONTHS];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordsOf = (name: string) => name.trim().split(/\s+/).filter(Boolean);

/**
 * Swaps people's names in `text` for `idOf(userId)`. `knownWords` are the
 * app's own capitalised words (shift type, role and holiday names) that are
 * never taken for a name.
 */
export function swapNames(
  text: string, people: { id: string; name: string }[], idOf: (userId: string) => string, knownWords: string[] = [],
): NameSwap {
  // Every way to name someone: full names always; a single word of a name
  // only when no one else's name has that word (else it is ambiguous).
  const aliases = new Map<string, string>();
  const owners = new Map<string, Set<string>>();
  for (const p of people) {
    for (const w of wordsOf(p.name)) {
      if (!owners.has(w)) owners.set(w, new Set());
      owners.get(w)!.add(p.id);
    }
  }
  const ambiguous = new Set<string>();
  for (const [w, who] of owners) {
    if (who.size === 1) aliases.set(w, [...who][0]);
    else ambiguous.add(w);
  }
  for (const p of people) {
    const full = wordsOf(p.name).join(' ');
    if (full) aliases.set(full, p.id);
  }

  let swapped = text;
  if (aliases.size) {
    const names = [...aliases.keys()].sort((a, b) => b.length - a.length).map((n) => escape(n).replace(/ /g, '\\s+'));
    const pattern = new RegExp(`(?<!${LETTER})(${names.join('|')})(?!${LETTER})`, 'gu');
    swapped = text.replace(pattern, (m) => idOf(aliases.get(m.split(/\s+/).join(' '))!));
  }
  return { text: swapped, unmatched: unmatchedNames(swapped, ambiguous, knownWords) };
}

// Capitalised words left in the text that look like names: a run of them,
// less any that start a sentence or are ordinary or the app's own words. A
// shared name is reported wherever it is, sentence start included.
function unmatchedNames(text: string, ambiguous: Set<string>, knownWords: string[]): string[] {
  const known = new Set([...ORDINARY, ...knownWords.flatMap(wordsOf)].map((w) => w.toLowerCase()));
  const found: string[] = [];
  const add = (name: string) => { if (name && !found.includes(name)) found.push(name); };
  const run = /\p{Lu}\p{Ll}+(?:\s+\p{Lu}\p{Ll}+)*/gu;
  for (const m of text.matchAll(run)) {
    if (new RegExp(`${LETTER}$`, 'u').test(text.slice(0, m.index))) continue; // inside a word
    const before = text.slice(0, m.index).trimEnd();
    const startsSentence = !before || /[.!?:;\n\-*•("“]$/.test(before);
    let words = m[0].split(/\s+/);
    for (const w of words) if (ambiguous.has(w)) add(w);
    if (startsSentence) words = words.slice(1);
    // Possessives: "Zed's" is matched as "Zed" by the pattern already.
    const name: string[] = [];
    for (const w of words) {
      if (known.has(w.toLowerCase()) || ambiguous.has(w)) {
        add(name.join(' '));
        name.length = 0;
      } else name.push(w);
    }
    add(name.join(' '));
  }
  return found;
}

/**
 * The run instructions with people's names swapped by `idOf` (the run's
 * opaque ids; by default left as user ids, for finding unmatched names).
 * Shift type, role and holiday names are never taken for people's.
 */
export function instructionNames(db: Db, instructions: string, idOf: (userId: string) => string = (id) => id): NameSwap {
  const known = [...db.shiftTypes.map((s) => s.name), ...db.roles.map((r) => r.name), ...db.holidays.map((h) => h.name)];
  return swapNames(instructions, db.users, idOf, known);
}
