// tsx shared/preferenceNote.test.ts
// The one rule for whether a preference note may reach the agent (ADR 0007,
// #120): it passed screening, or an admin cleared its flag. Every other
// status, and no note at all, keeps it away.
import assert from 'assert';
import { mayReachAgent, preferenceNoteFlagState } from './preferenceNote.js';

const text = 'Mornings, please.';
const flagged = { text, status: 'flagged', flag: 'rules-out', reason: 'Rules out every night.' } as const;

assert.strictEqual(mayReachAgent({ text, status: 'passed' }), true, 'passed');
assert.strictEqual(mayReachAgent({ ...flagged, review: 'cleared' }), true, 'flagged, cleared by an admin');

assert.strictEqual(mayReachAgent({ text, status: 'unscreened' }), false, 'not yet screened');
assert.strictEqual(mayReachAgent(flagged), false, 'flagged, not yet reviewed');
assert.strictEqual(mayReachAgent({ ...flagged, review: 'upheld' }), false, 'flagged, upheld by an admin');
assert.strictEqual(mayReachAgent(undefined), false, 'no note');

// A decision only counts on a flagged note: one left behind on any other
// status (which editing never does) doesn't let it through.
assert.strictEqual(mayReachAgent({ text, status: 'unscreened', review: 'cleared' }), false, 'unscreened, stray clear');

// Where a note stands with flagging and review, as Admin and Preferences show it.
assert.strictEqual(preferenceNoteFlagState({ text, status: 'passed' }), 'not-flagged');
assert.strictEqual(preferenceNoteFlagState(flagged), 'awaiting-review');
assert.strictEqual(preferenceNoteFlagState({ ...flagged, review: 'cleared' }), 'cleared');
assert.strictEqual(preferenceNoteFlagState({ ...flagged, review: 'upheld' }), 'upheld');
assert.strictEqual(preferenceNoteFlagState({ text, status: 'unscreened', review: 'upheld' }), 'not-flagged', 'stray decision');

console.log('preferenceNote: ok');
