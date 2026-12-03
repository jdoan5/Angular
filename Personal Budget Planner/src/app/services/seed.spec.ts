import { Transaction } from '../models/transaction';
import { localISODate, monthKey } from '../utils/dates';
import { sumCents } from '../utils/money';
import { normaliseTransactions } from './normalise';
import { SEED_ID_PREFIX, seedBudgets, seedTransactions } from './seed';

// Every "now" is built with a local constructor, so the expectations are the
// same in New York, Berlin and Tokyo.

function totals(rows: Transaction[], month: string) {
  const inMonth = rows.filter((t) => t.date.startsWith(month));
  return {
    income: sumCents(inMonth.filter((t) => t.type === 'income').map((t) => t.amount)) / 100,
    expense: sumCents(inMonth.filter((t) => t.type === 'expense').map((t) => t.amount)) / 100,
    count: inMonth.length,
  };
}

describe('seedTransactions', () => {
  afterEach(() => vi.useRealTimers());

  it('on Dec 3 at noon: this month to date plus a full November, nothing after today', () => {
    const now = new Date(2026, 11, 3, 12, 0);
    const rows = seedTransactions(now);
    const today = localISODate(now);

    expect(rows.every((t) => t.date <= today)).toBe(true);
    expect(new Set(rows.map((t) => t.date.slice(0, 7)))).toEqual(new Set(['2026-12', '2026-11']));
    expect(totals(rows, '2026-12')).toEqual({ income: 4950, expense: 2283.9, count: 11 });
    expect(totals(rows, '2026-11')).toEqual({ income: 4800, expense: 2250.9, count: 11 });
  });

  it('puts salary and rent on the 1st of both months', () => {
    const rows = seedTransactions(new Date(2026, 11, 3, 12, 0));
    const firsts = rows.filter((t) => t.category === 'Salary' || t.category === 'Housing').map((t) => t.date);
    expect(firsts.sort()).toEqual(['2026-11-01', '2026-11-01', '2026-12-01', '2026-12-01']);
    expect(firsts.every((d) => d.endsWith('-01'))).toBe(true);
  });

  it('moves rows that would be in the future to today', () => {
    const rows = seedTransactions(new Date(2026, 11, 3, 12, 0));
    expect(rows.find((t) => t.description === 'Logo design')?.date).toBe('2026-12-03');
    expect(rows.find((t) => t.description === 'Groceries' && t.date.startsWith('2026-12'))?.date).toBe('2026-12-03');
    expect(rows.find((t) => t.description === 'Gym membership' && t.date.startsWith('2026-12'))?.date).toBe('2026-12-03');
    // Last month keeps its real days.
    expect(rows.find((t) => t.description === 'Website update')?.date).toBe('2026-11-12');
  });

  it('on the morning of the 1st, keeps the paycheck in the new month (east-of-UTC regression)', () => {
    const now = new Date(2026, 11, 1, 8, 30);
    const rows = seedTransactions(now);
    expect(rows.filter((t) => t.date.startsWith('2026-12')).every((t) => t.date === '2026-12-01')).toBe(true);
    expect(totals(rows, '2026-12').income).toBe(4950);
  });

  it('crosses the year boundary in January', () => {
    const rows = seedTransactions(new Date(2027, 0, 2, 9, 0));
    expect(new Set(rows.map((t) => t.date.slice(0, 7)))).toEqual(new Set(['2027-01', '2026-12']));
    expect(rows.every((t) => t.date <= '2027-01-02')).toBe(true);
  });

  it('only ever uses the current and previous month, on any day of the year', () => {
    for (let day = 0; day < 366; day += 1) {
      const now = new Date(2026, 0, 1 + day, 23, 59);
      const current = monthKey(now);
      const previous = monthKey(new Date(now.getFullYear(), now.getMonth() - 1, 1));
      const rows = seedTransactions(now);
      expect(rows.every((t) => t.date <= localISODate(now))).toBe(true);
      expect(rows.every((t) => t.date.startsWith(current) || t.date.startsWith(previous))).toBe(true);
    }
  });

  it('uses unique, repeatable seed- ids across both months', () => {
    const a = seedTransactions(new Date(2026, 11, 3, 12, 0));
    const b = seedTransactions(new Date(2026, 11, 3, 12, 0));
    expect(a.map((t) => t.id)).toEqual(Array.from({ length: 22 }, (_, i) => `${SEED_ID_PREFIX}${i}`));
    expect(b.map((t) => t.id)).toEqual(a.map((t) => t.id));
  });

  it('defaults to now and passes the load normaliser untouched', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0));
    const rows = seedTransactions();
    expect(totals(rows, '2026-12').income).toBe(4950);
    expect(normaliseTransactions(rows)).toEqual({ items: rows, dropped: 0 });
  });
});

describe('seedBudgets', () => {
  it('has starter limits for the main expense categories and none for Other', () => {
    const budgets = seedBudgets();
    expect(budgets.find((b) => b.category === 'Housing')?.limit).toBe(1500);
    expect(budgets.find((b) => b.category === 'Other')).toBeUndefined();
    expect(sumCents(budgets.map((b) => b.limit))).toBe(292000);
  });
});
