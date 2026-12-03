/**
 * Money helpers. Sums and comparisons are done in whole cents so that, for
 * example, 18.03 + 49.99 + 31.98 is exactly $100.00 in any order.
 */

/**
 * Whole cents for a dollar amount, rounding half away from zero.
 *
 * `n * 100` is first trimmed to 15 significant digits to drop binary noise,
 * so 10.005 (stored as 10.00499999...) becomes 1001 cents, matching the
 * decimal the user typed.
 */
export function toCents(n: number): number {
  const scaled = Number((n * 100).toPrecision(15));
  const cents = Math.sign(scaled) * Math.round(Math.abs(scaled));
  return cents === 0 ? 0 : cents; // never -0
}

/**
 * Amounts and limits must be under this many cents ($1,000,000,000). It keeps
 * every sum far from overflow and well inside exact integer range.
 */
export const MAX_CENTS = 1e11;

/**
 * Whole cents for `n`, or null when `n` isn't finite or its size rounds to
 * $1,000,000,000 or more. Checks the rounded value, because `n * 100` can
 * overflow to Infinity for a finite `n`.
 */
export function boundedCents(n: number): number | null {
  const cents = toCents(n);
  return Number.isFinite(cents) && Math.abs(cents) < MAX_CENTS ? cents : null;
}

/** Dollars for a whole number of cents. */
export function fromCents(c: number): number {
  return c / 100;
}

/** Total of dollar amounts, in whole cents. */
export function sumCents(values: number[]): number {
  return values.reduce((sum, v) => sum + toCents(v), 0);
}

/** A dollar amount rounded to the nearest cent. */
export function roundMoney(n: number): number {
  return fromCents(toCents(n));
}
