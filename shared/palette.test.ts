// tsx shared/palette.test.ts
// The palette people (and shift types) are coloured from, and the one rule
// that picks a colour given the colours already in use (#133).
import assert from 'assert';
import { PALETTE, pickColor } from './palette.js';
import { safeBg } from '../client/src/contrast.js';

// ---- 15 distinct colours, each already AAA (7:1) against the chip text, so
// safeBg leaves every one as it is ----
{
  assert.strictEqual(PALETTE.length, 15);
  assert.strictEqual(new Set(PALETTE.map((c) => c.toLowerCase())).size, 15, 'all distinct');
  for (const c of PALETTE) {
    assert.match(c, /^#[0-9a-f]{6}$/, `${c} is a lower-case hex colour`);
    assert.strictEqual(safeBg(c), c, `${c} clears 7:1 against the chip text`);
  }
}

// ---- pick rule: the first colour no one uses ----
{
  assert.strictEqual(pickColor([]), PALETTE[0], 'nothing in use');
  assert.strictEqual(pickColor([PALETTE[0], PALETTE[1]]), PALETTE[2]);
  assert.strictEqual(pickColor([PALETTE[1], PALETTE[3]]), PALETTE[0], 'a gap is filled first');
  assert.strictEqual(pickColor([PALETTE[0].toUpperCase()]), PALETTE[1], 'case does not matter');
  assert.strictEqual(pickColor(['#888', '#6366f1']), PALETTE[0], 'colours outside the palette take nothing');
}

// ---- pick rule: once all 15 are taken, the least-used one; ties go to palette order ----
{
  const all = [...PALETTE];
  assert.strictEqual(pickColor(all), PALETTE[0], 'all used once: the first');
  assert.strictEqual(pickColor([...all, PALETTE[0], PALETTE[1]]), PALETTE[2], 'first two used twice');
  assert.strictEqual(pickColor([...all, ...all.filter((c) => c !== PALETTE[9])]), PALETTE[9], 'only one used once');
  assert.strictEqual(pickColor([...all, ...all, PALETTE[14]].filter((c) => c !== PALETTE[7])), PALETTE[7], 'least used wins over order');
}

console.log('palette: ok');
