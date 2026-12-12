// What an overnight preference may be (GLOSSARY.md): a whole percentage in 5%
// steps from 0 to 100, or No preference (null). The one place the rule lives:
// the person-edit command and the Preferences page both go through it (ADR
// 0003).

export const OVERNIGHT_PREFERENCE_MIN = 0;
export const OVERNIGHT_PREFERENCE_MAX = 100;
export const OVERNIGHT_PREFERENCE_STEP = 5;

export const OVERNIGHT_PREFERENCE_RULE =
  `Overnight preference must be a whole percentage in ${OVERNIGHT_PREFERENCE_STEP}% steps ` +
  `from ${OVERNIGHT_PREFERENCE_MIN}% to ${OVERNIGHT_PREFERENCE_MAX}%.`;

const isPercentage = (n: number) =>
  Number.isInteger(n) && n >= OVERNIGHT_PREFERENCE_MIN && n <= OVERNIGHT_PREFERENCE_MAX
  && n % OVERNIGHT_PREFERENCE_STEP === 0;

// An overnight preference from a value as given (a number, or text as typed):
// null for No preference (null or an empty box), the percentage when it's
// valid, or undefined when it's neither.
export function overnightPreferenceFrom(v: unknown): number | null | undefined {
  if (v === null || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return isPercentage(n) ? n : undefined;
}
