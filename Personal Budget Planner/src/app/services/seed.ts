import { CategoryBudget } from '../models/budget';
import { Transaction } from '../models/transaction';
import { localISODate } from '../utils/dates';

/** Prefix of every sample transaction id; the app uses it to label sample data. */
export const SEED_ID_PREFIX = 'seed-';

type SeedRow = Omit<Transaction, 'id' | 'date'> & { day: number };

/** This month's sample rows. Salary and rent are on the 1st. */
const CURRENT_MONTH: SeedRow[] = [
  { type: 'income', amount: 4200, category: 'Salary', description: 'Monthly paycheck', day: 1 },
  { type: 'income', amount: 750, category: 'Freelance', description: 'Logo design', day: 12 },
  { type: 'expense', amount: 1450, category: 'Housing', description: 'Rent', day: 1 },
  { type: 'expense', amount: 318.42, category: 'Food', description: 'Groceries', day: 4 },
  { type: 'expense', amount: 64, category: 'Food', description: 'Dinner out', day: 9 },
  { type: 'expense', amount: 88.5, category: 'Transport', description: 'Gas', day: 6 },
  { type: 'expense', amount: 112, category: 'Utilities', description: 'Electricity', day: 5 },
  { type: 'expense', amount: 60, category: 'Utilities', description: 'Internet', day: 5 },
  { type: 'expense', amount: 15.99, category: 'Entertainment', description: 'Streaming', day: 8 },
  { type: 'expense', amount: 45, category: 'Health', description: 'Gym membership', day: 3 },
  { type: 'expense', amount: 129.99, category: 'Shopping', description: 'New headphones', day: 11 },
];

/** Last month: the same bills, with different everyday amounts. */
const PREVIOUS_MONTH: SeedRow[] = [
  { type: 'income', amount: 4200, category: 'Salary', description: 'Monthly paycheck', day: 1 },
  { type: 'income', amount: 600, category: 'Freelance', description: 'Website update', day: 12 },
  { type: 'expense', amount: 1450, category: 'Housing', description: 'Rent', day: 1 },
  { type: 'expense', amount: 342.17, category: 'Food', description: 'Groceries', day: 4 },
  { type: 'expense', amount: 52.5, category: 'Food', description: 'Dinner out', day: 9 },
  { type: 'expense', amount: 76.25, category: 'Transport', description: 'Gas', day: 6 },
  { type: 'expense', amount: 124, category: 'Utilities', description: 'Electricity', day: 5 },
  { type: 'expense', amount: 60, category: 'Utilities', description: 'Internet', day: 5 },
  { type: 'expense', amount: 15.99, category: 'Entertainment', description: 'Streaming', day: 8 },
  { type: 'expense', amount: 45, category: 'Health', description: 'Gym membership', day: 3 },
  { type: 'expense', amount: 84.99, category: 'Shopping', description: 'Running shoes', day: 11 },
];

/**
 * Sample data shown on first run so the dashboard isn't empty: a full
 * previous month, plus this month up to today. This month's rows that would
 * fall after today are moved to today, so nothing is dated in the future.
 * Dates are local `yyyy-mm-dd`; ids are `seed-0` … `seed-21`.
 */
export function seedTransactions(now: Date = new Date()): Transaction[] {
  const year = now.getFullYear();
  const month = now.getMonth();
  const today = now.getDate();
  let seq = 0;
  const build = (rows: SeedRow[], monthOffset: number, clampToToday: boolean): Transaction[] =>
    rows.map(({ day, ...row }) => ({
      ...row,
      id: `${SEED_ID_PREFIX}${seq++}`,
      date: localISODate(new Date(year, month + monthOffset, clampToToday ? Math.min(day, today) : day)),
    }));
  return [...build(CURRENT_MONTH, 0, true), ...build(PREVIOUS_MONTH, -1, false)];
}

/** Starter monthly limits. They are kept when the user starts fresh. */
export function seedBudgets(): CategoryBudget[] {
  return [
    { category: 'Housing', limit: 1500 },
    { category: 'Food', limit: 500 },
    { category: 'Transport', limit: 200 },
    { category: 'Utilities', limit: 250 },
    { category: 'Entertainment', limit: 150 },
    { category: 'Health', limit: 120 },
    { category: 'Shopping', limit: 200 },
  ];
}
