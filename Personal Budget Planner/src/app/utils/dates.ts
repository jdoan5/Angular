/**
 * Date helpers that work in the user's local time zone.
 *
 * Transactions store plain `yyyy-mm-dd` strings and months are `yyyy-mm`
 * keys. Both are always built from the local getters (never `toISOString()`,
 * which is UTC), so an entry made at 8:30 pm in New York stays on today.
 */

const pad2 = (n: number): string => String(n).padStart(2, '0');

const MONTH_KEY = /^(\d{4})-(\d{2})$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `yyyy-mm-dd` for `d` in local time. */
export function localISODate(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** `yyyy-mm` for `d` in local time. */
export function monthKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** Splits a `yyyy-mm` key into a year and a 1-based month. Throws on a bad key. */
function parseMonthKey(key: string): [year: number, month: number] {
  const match = MONTH_KEY.exec(key);
  const month = match ? Number(match[2]) : 0;
  if (!match || month < 1 || month > 12) {
    throw new RangeError(`Invalid month key: "${key}"`);
  }
  return [Number(match[1]), month];
}

/** The month `n` months after `key` (negative `n` goes back). Pure string math. */
export function addMonths(key: string, n: number): string {
  const [year, month] = parseMonthKey(key);
  const index = year * 12 + (month - 1) + Math.trunc(n);
  const newYear = Math.floor(index / 12);
  const newMonth = index - newYear * 12 + 1;
  return `${String(newYear).padStart(4, '0')}-${pad2(newMonth)}`;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Number of days in the `yyyy-mm` month. */
export function daysInMonth(key: string): number {
  const [year, month] = parseMonthKey(key);
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Local midnight on the 1st of the `yyyy-mm` month, e.g. for DatePipe labels. */
export function monthDate(key: string): Date {
  const [year, month] = parseMonthKey(key);
  // setFullYear, because new Date(26, …) would mean 1926.
  const d = new Date(2000, 0, 1);
  d.setFullYear(year, month - 1, 1);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Milliseconds from `now` until the next local midnight (always > 0). */
export function msUntilNextLocalMidnight(now: Date = new Date()): number {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return Math.max(1, next.getTime() - now.getTime());
}

/** True for a real calendar date written as `yyyy-mm-dd`. */
export function isISODate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(`${match[1]}-${match[2]}`);
}
