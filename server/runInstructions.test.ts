// Run instructions (#125): names swapped for the run's opaque ids before the
// agent sees them; names it can't match are sent as written and warned about.
// tsx server/runInstructions.test.ts
import assert from 'assert';
import { swapNames } from './runInstructions.js';

const people = [
  { id: 'u-bea', name: 'Bea Lindqvist' },
  { id: 'u-carl', name: 'Carl Ortiz' },
  { id: 'u-sam1', name: 'Sam Reyes' },
  { id: 'u-sam2', name: 'Sam Okafor' },
];
const ids: Record<string, string> = { 'u-bea': 'P31', 'u-carl': 'P47', 'u-sam1': 'P52', 'u-sam2': 'P68' };
const swap = (text: string, knownWords: string[] = []) => swapNames(text, people, (id) => ids[id], knownWords);

// ---- full names, unique first or last names, and possessives become ids ----
{
  const r = swap("Give Bea Lindqvist fewer nights. Carl's weekends matter more than Ortiz thinks; ask Bea.");
  assert.strictEqual(r.text, "Give P31 fewer nights. P47's weekends matter more than P47 thinks; ask P31.");
  assert.deepStrictEqual(r.unmatched, []);
}

// ---- a name at the start of a sentence is swapped too ----
{
  const r = swap('Bea wants mornings.\nCarl Ortiz prefers nights.');
  assert.strictEqual(r.text, 'P31 wants mornings.\nP47 prefers nights.');
}

// ---- a full name always matches, even when its first name is shared ----
{
  const r = swap('Keep Sam Reyes on days.');
  assert.strictEqual(r.text, 'Keep P52 on days.');
  assert.deepStrictEqual(r.unmatched, []);
}

// ---- a shared first name can't be matched: sent as written, warned about ----
{
  const r = swap('Sam needs Fridays off.');
  assert.strictEqual(r.text, 'Sam needs Fridays off.');
  assert.deepStrictEqual(r.unmatched, ['Sam']);
}

// ---- a name that isn't anyone's is sent as written and warned about once ----
{
  const r = swap('Give Zed Quinn the holidays, and let Zed Quinn rest after.');
  assert.strictEqual(r.text, 'Give Zed Quinn the holidays, and let Zed Quinn rest after.');
  assert.deepStrictEqual(r.unmatched, ['Zed Quinn']);
}

// ---- ordinary capitalised words aren't names: sentence starts, days, months, the shift types ----
{
  const r = swap('Spread the Night shifts evenly. Keep Mondays and Christmas Day fair in December, and I mean it.', ['Night', 'Christmas Day']);
  assert.deepStrictEqual(r.unmatched, []);
}

// ---- names are matched as whole words only, by case ----
{
  const r = swap('Beatrice and bea and Carlton are not people here.');
  assert.strictEqual(r.text, 'Beatrice and bea and Carlton are not people here.');
  assert.deepStrictEqual(r.unmatched, ['Carlton']);
}

// ---- empty instructions ----
assert.deepStrictEqual(swap(''), { text: '', unmatched: [] });

console.log('runInstructions tests passed');
