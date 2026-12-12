// Overnight targets: each included person's overnight preference turned into
// their overnight target for one block, the share of their counting shifts
// the generator aims to make overnight (a fraction from 0 to 1).

export interface OvernightAsker {
  id: string;
  // The overnight preference: a whole percentage from 0 to 100, or null for
  // No preference (which asks for the roster overnight share).
  preference: number | null;
  // Required shifts on this schedule: weights the ask, so asks compare in seats.
  requiredShifts: number;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
// Seat totals closer than this are equal (they are sums of fractions).
const EPSILON = 1e-9;

// How many percentage points (as a fraction) to move every ask in `dir` (-1
// down, +1 up), each held within 0 and 1, so their weighted total reaches
// `goal`. The total is piecewise linear in the move, so walk its breakpoints
// (where an ask reaches 0 or 1) until the goal falls inside a piece.
function uniformMove(asks: number[], weights: number[], dir: -1 | 1, goal: number): number {
  const total = (d: number) => asks.reduce((sum, a, i) => sum + weights[i] * clamp01(a + dir * d), 0);
  const room = (a: number) => (dir < 0 ? a : 1 - a); // how far an ask can move
  const breakpoints = [...new Set([0, ...asks.map(room)])].sort((x, y) => x - y);
  for (let k = 0; k < breakpoints.length; k++) {
    const lo = breakpoints[k];
    const moving = asks.reduce((w, a, i) => w + (room(a) > lo ? weights[i] : 0), 0);
    if (moving === 0) return lo;
    const d = lo + Math.abs(goal - total(lo)) / moving;
    if (k + 1 === breakpoints.length || d <= breakpoints[k + 1]) return d;
  }
  return 0;
}

// Each person's overnight target, keyed by id, from everyone's asks (their
// preference, or the roster overnight share for No preference) weighted by
// required shifts, and the block's overnight and counting seats after
// contractor shifts:
// - too few overnight seats: asks above the roster share are kept and
//   everyone else comes down by the same points, never below 0; if that's
//   still too much, the above-share asks are scaled down evenly;
// - too many: everyone goes up by the same points, capped at 1.
// See docs/scheduler-algorithm.md, "How overnight preferences become targets".
export function overnightTargets(
  people: OvernightAsker[],
  seats: { overnight: number; counting: number }
): Record<string, number> {
  const rosterShare = seats.counting ? seats.overnight / seats.counting : 0;
  const asks = people.map((u) => (u.preference == null ? rosterShare : u.preference / 100));
  // Weighted by required shifts; equally when no one has any.
  const anyRequired = people.some((u) => u.requiredShifts > 0);
  const weights = people.map((u) => (anyRequired ? Math.max(0, u.requiredShifts) : 1));
  // The overnight seats to share out, in the same units as the weighted asks.
  const supply = rosterShare * weights.reduce((s, w) => s + w, 0);
  const demand = asks.reduce((s, a, i) => s + weights[i] * a, 0);
  let targets = asks;
  if (demand > supply + EPSILON) {
    // Too few: asks above the roster share are kept; everyone else comes down.
    const above = asks.map((a) => a > rosterShare);
    const kept = asks.reduce((s, a, i) => s + (above[i] ? weights[i] * a : 0), 0);
    if (kept >= supply - EPSILON) {
      // Still too much with everyone else at 0%: scale the above-share asks
      // down evenly to fit.
      targets = asks.map((a, i) => (above[i] ? (a * supply) / kept : 0));
    } else {
      const rest = people.map((_, i) => i).filter((i) => !above[i]);
      const d = uniformMove(rest.map((i) => asks[i]), rest.map((i) => weights[i]), -1, supply - kept);
      targets = asks.map((a, i) => (above[i] ? a : clamp01(a - d)));
    }
  } else if (demand < supply - EPSILON) {
    // Too many: everyone goes up by the same points, capped at 100%.
    const d = uniformMove(asks, weights, 1, supply);
    targets = asks.map((a) => clamp01(a + d));
  }
  return Object.fromEntries(people.map((u, i) => [u.id, targets[i]]));
}
