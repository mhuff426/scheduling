// Per-run opaque ids (ADR 0007): the agent sees people only as P<number>,
// handed out at random for each run, so nothing in what is sent to Claude
// links back to a person (user ids such as `u-bea` would leak names), and
// one run's ids say nothing about another's.
import { randomInt } from 'crypto';

export interface OpaqueIds {
  /** The person's opaque id in this run. Throws for someone not in the run. */
  of(userId: string): string;
  /** The user id behind an opaque id, or undefined when it isn't one of this run's. */
  userOf(opaque: string): string | undefined;
  /** `text` with every opaque id of this run replaced by the person's name: for the admin. */
  toNames(text: string): string;
}

const TOKEN = /\bP\d+\b/g;

/** Opaque ids for `people`, in random order; `pick(n)` draws from 0..n-1 (crypto by default). */
export function opaqueIds(people: { id: string; name: string }[], pick: (n: number) => number = randomInt): OpaqueIds {
  // Draw from ten times as many numbers as people (two digits at least), so
  // an id says nothing about how many people there are or where they sit.
  const span = Math.max(90, people.length * 10);
  const used = new Set<number>();
  const toOpaque = new Map<string, string>();
  const toUser = new Map<string, string>();
  const names = new Map<string, string>();
  for (const p of people) {
    let n: number;
    do n = 10 + pick(span); while (used.has(n));
    used.add(n);
    toOpaque.set(p.id, `P${n}`);
    toUser.set(`P${n}`, p.id);
    names.set(`P${n}`, p.name);
  }
  return {
    of(userId) {
      const id = toOpaque.get(userId);
      if (!id) throw new Error('opaqueIds: that person is not in this run');
      return id;
    },
    userOf: (opaque) => toUser.get(opaque),
    toNames: (text) => text.replace(TOKEN, (t) => names.get(t) ?? t),
  };
}
