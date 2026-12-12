// The order chips sit in within a Month view day cell (#134): by shift type
// start time, then by name (a person's name, or a contractor shift's label),
// so the same shift is always in the same place in the cell.
export interface DayChipOrder { startTime: string; name: string }

export function sortDayChips<T extends DayChipOrder>(chips: readonly T[]): T[] {
  return [...chips].sort(
    (x, y) =>
      x.startTime.localeCompare(y.startTime) ||
      x.name.localeCompare(y.name, undefined, { sensitivity: 'base' }),
  );
}
