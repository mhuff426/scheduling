// tsx shared/overnightPreference.test.ts
// What an overnight preference may be: a whole percentage in 5% steps from 0
// to 100, or No preference.
import assert from 'assert';
import { overnightPreferenceFrom } from './overnightPreference.js';

// Whole multiples of 5 from 0 to 100 are kept, as numbers or as typed.
for (const pct of [0, 5, 70, 100]) assert.strictEqual(overnightPreferenceFrom(pct), pct, `keeps ${pct}`);
assert.strictEqual(overnightPreferenceFrom('45'), 45);
assert.strictEqual(overnightPreferenceFrom(' 60 '), 60);

// No preference: null, or an empty box.
assert.strictEqual(overnightPreferenceFrom(null), null);
assert.strictEqual(overnightPreferenceFrom(''), null);

// Anything else isn't an overnight preference.
for (const bad of [7, -5, 105, 2.5, 'lots', '  ', undefined, true, {}]) {
  assert.strictEqual(overnightPreferenceFrom(bad), undefined, `refuses ${String(bad)}`);
}

console.log('overnightPreference tests passed');
