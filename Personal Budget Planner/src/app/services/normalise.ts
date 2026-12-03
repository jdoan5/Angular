import { CategoryBudget } from '../models/budget';
import { otherCategory } from '../models/category';
import { Transaction } from '../models/transaction';
import { isISODate } from '../utils/dates';
import { boundedCents, fromCents } from '../utils/money';

/** Result of cleaning data read from storage. `dropped` counts what could not be kept. */
export interface Normalised<T> {
  items: T[];
  dropped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number from a number or a numeric string, else NaN. */
function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

/**
 * One transaction, or null if it can't be used. Requires a string id, a type
 * of income or expense, an amount that rounds to between $0.01 and
 * $999,999,999.99 (stored rounded to cents) and a `yyyy-mm-dd` date. A
 * missing category becomes 'Other'; a missing description becomes ''.
 */
export function normaliseTransaction(value: unknown): Transaction | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const type = value['type'];
  const date = value['date'];
  if (typeof id !== 'string' || id === '') return null;
  if (type !== 'income' && type !== 'expense') return null;
  if (!isISODate(date)) return null;
  const cents = boundedCents(toNumber(value['amount']));
  if (cents === null || cents <= 0) return null;
  const category = value['category'];
  const description = value['description'];
  return {
    id,
    type,
    amount: fromCents(cents),
    category: typeof category === 'string' && category.trim() !== '' ? category : otherCategory(type).name,
    description: typeof description === 'string' ? description : '',
    date,
  };
}

/** A stored transactions value: must be an array; bad rows and repeated ids are dropped. */
export function normaliseTransactions(value: unknown): Normalised<Transaction> {
  if (!Array.isArray(value)) return { items: [], dropped: 1 };
  const seen = new Set<string>();
  const items: Transaction[] = [];
  for (const entry of value) {
    const tx = normaliseTransaction(entry);
    if (!tx || seen.has(tx.id)) continue;
    seen.add(tx.id);
    items.push(tx);
  }
  return { items, dropped: value.length - items.length };
}

/**
 * A stored budgets value: must be an array of { category, limit }, where the
 * limit is at least 0 and rounds to under $1,000,000,000. First entry per
 * category wins.
 */
export function normaliseBudgets(value: unknown): Normalised<CategoryBudget> {
  if (!Array.isArray(value)) return { items: [], dropped: 1 };
  const seen = new Set<string>();
  const items: CategoryBudget[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const category = entry['category'];
    const limit = toNumber(entry['limit']);
    if (typeof category !== 'string' || category === '' || seen.has(category)) continue;
    const cents = boundedCents(limit);
    if (cents === null || limit < 0) continue;
    seen.add(category);
    items.push({ category, limit: fromCents(cents) });
  }
  return { items, dropped: value.length - items.length };
}
