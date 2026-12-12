// tsx server/overnightTargets.test.ts
// Overnight targets: how each person's overnight preference becomes the share
// of their counting shifts the generator aims to make overnight.
import assert from 'assert';
import { overnightTargets, type PersonOvernightPreference } from './overnightTargets.js';

// A person with overnight preference `preference` (a whole percentage, or null for No
// preference), with 10 required shifts unless given.
const p = (id: string, preference: number | null, requiredShifts = 10): PersonOvernightPreference => ({ id, preference, requiredShifts });

// Targets are fractions; compare to a few decimal places.
function assertTargets(actual: Record<string, number>, expected: Record<string, number>, msg: string) {
  assert.deepStrictEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), msg);
  for (const [id, t] of Object.entries(expected)) {
    assert.ok(Math.abs(actual[id] - t) < 1e-9, `${msg}: ${id} is ${actual[id]}, expected ${t}`);
  }
}

// ---- everyone on No preference: everyone gets the roster overnight share
assertTargets(
  overnightTargets([p('a', null), p('b', null), p('c', null)], { overnight: 12, counting: 30 }),
  { a: 0.4, b: 0.4, c: 0.4 },
  '12 of 30 counting seats are overnight'
);

// ---- a lone 90% preference among No preference: the 90% is kept, the others come down
{
  // 15 of 30 seats are overnight (50%). A's 90% takes 9 of them, leaving 6 for
  // B and C: each comes down 20 points, to 30%.
  assertTargets(
    overnightTargets([p('a', 90), p('b', null), p('c', null)], { overnight: 15, counting: 30 }),
    { a: 0.9, b: 0.3, c: 0.3 },
    'too few overnight seats'
  );
}

// ---- everyone asking 20% at a 50% roster share: everyone goes up to 50%
assertTargets(
  overnightTargets([p('a', 20), p('b', 20), p('c', 20)], { overnight: 15, counting: 30 }),
  { a: 0.5, b: 0.5, c: 0.5 },
  'too many overnight seats'
);

// ---- the above-share preferences alone want more than there is: they are scaled down evenly
{
  // 9 of 30 seats are overnight (30%). A and B prefer 10 + 8 = 18 of them:
  // C comes down to 0 and A and B get half their preferences.
  assertTargets(
    overnightTargets([p('a', 100), p('b', 80), p('c', null)], { overnight: 9, counting: 30 }),
    { a: 0.5, b: 0.4, c: 0 },
    'above-share preferences scaled down'
  );
}

// ---- targets stay within 0% and 100%
{
  // Floor: 12 of 30 overnight (40%). A keeps 100% (10 seats), leaving 2 for B
  // (asking 10%) and C (No preference, 40%). Equal points down would take B
  // below 0%, so B stops at 0% and C comes down to 20%.
  assertTargets(
    overnightTargets([p('a', 100), p('b', 10), p('c', null)], { overnight: 12, counting: 30 }),
    { a: 1, b: 0, c: 0.2 },
    'the 0% floor'
  );
  // Cap: 15 of 30 overnight (50%), preferences of 90%, 0% and 0% want only 9. A stops
  // at 100%, and B and C go up 25 points to take the rest.
  assertTargets(
    overnightTargets([p('a', 90), p('b', 0), p('c', 0)], { overnight: 15, counting: 30 }),
    { a: 1, b: 0.25, c: 0.25 },
    'the 100% cap'
  );
}

// ---- a block with no overnight shifts: every target is 0
assertTargets(
  overnightTargets([p('a', 90), p('b', null), p('c', 20)], { overnight: 0, counting: 30 }),
  { a: 0, b: 0, c: 0 },
  'no overnight seats'
);
assertTargets(
  overnightTargets([p('a', 90), p('b', null)], { overnight: 0, counting: 0 }),
  { a: 0, b: 0 },
  'no counting seats at all'
);

// ---- people with different required shifts are weighted accordingly
{
  // 15 of 30 overnight (50%). A, with 20 required shifts, prefers 60%: 12 seats.
  // That leaves 3 for B's 10 required shifts, so B comes down to 30%. (Were
  // they weighted equally, B would come down only to 40%.)
  assertTargets(
    overnightTargets([p('a', 60, 20), p('b', null, 10)], { overnight: 15, counting: 30 }),
    { a: 0.6, b: 0.3 },
    'weighted by required shifts'
  );
}

// ---- nobody has required shifts: the preferences weigh equally
assertTargets(
  overnightTargets([p('a', 90, 0), p('b', null, 0), p('c', null, 0)], { overnight: 15, counting: 30 }),
  { a: 0.9, b: 0.3, c: 0.3 },
  'equal weights when no one has required shifts'
);

console.log('All overnight target tests passed.');
