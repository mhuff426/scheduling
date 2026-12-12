// tsx shared/dayChips.test.ts
// Month cell chips sit in one order (#134): shift type start time, then the
// person's name (a contractor shift by its label), whatever order they came in.
import assert from 'assert';
import { sortDayChips } from './dayChips.js';

const chip = (startTime: string, name: string) => ({ startTime, name });
const order = (chips: { startTime: string; name: string }[]) =>
  sortDayChips(chips).map((c) => `${c.startTime} ${c.name}`);

// Earlier shifts come first, wherever they were stored.
assert.deepStrictEqual(
  order([chip('19:00', 'Ann'), chip('07:00', 'Zoe'), chip('13:00', 'Bob')]),
  ['07:00 Zoe', '13:00 Bob', '19:00 Ann'],
);

// Within one start time, by name; contractor labels sort among people.
assert.deepStrictEqual(
  order([chip('07:00', 'Mia'), chip('19:00', 'Contractor'), chip('07:00', 'Acme Staffing'), chip('19:00', 'Bea'), chip('07:00', 'carl')]),
  ['07:00 Acme Staffing', '07:00 carl', '07:00 Mia', '19:00 Bea', '19:00 Contractor'],
);

// Leaves its input alone.
const input = [chip('19:00', 'Ann'), chip('07:00', 'Zoe')];
sortDayChips(input);
assert.deepStrictEqual(input.map((c) => c.name), ['Ann', 'Zoe']);

console.log('dayChips: ok');
