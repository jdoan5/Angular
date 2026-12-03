import { DOCUMENT } from '@angular/common';
import { computed, DestroyRef, inject, Injectable, NgZone, signal } from '@angular/core';
import { CategoryBudget } from '../models/budget';
import { categoryColor, EXPENSE_CATEGORIES } from '../models/category';
import { Transaction } from '../models/transaction';
import { addMonths, monthKey, msUntilNextLocalMidnight } from '../utils/dates';
import { newId } from '../utils/ids';
import { boundedCents, fromCents, toCents } from '../utils/money';
import { Normalised, normaliseBudgets, normaliseTransaction, normaliseTransactions } from './normalise';
import { SEED_ID_PREFIX, seedBudgets, seedTransactions } from './seed';
import { StorageService } from './storage';

export const TX_KEY = 'pbp.transactions';
export const BUDGET_KEY = 'pbp.budgets';
export const UI_KEY = 'pbp.ui';

/** The midnight timer fires this long after midnight, so it never runs a hair early. */
const MIDNIGHT_MARGIN_MS = 1000;

export interface CategorySlice {
  category: string;
  amount: number;
  color: string;
}

export interface BudgetProgress {
  category: string;
  color: string;
  limit: number;
  spent: number;
  /** Spent / limit, clamped to [0, 1] for the bar width. */
  ratio: number;
  /** Raw percentage (can exceed 100). */
  percent: number;
  /** Spent is more than the limit, compared in whole cents. */
  over: boolean;
}

/** Small UI flags saved under `pbp.ui`. */
interface UiState {
  sampleBannerDismissed: boolean;
}

const DEFAULT_UI: UiState = { sampleBannerDismissed: false };

/** `yyyy-mm` of a `yyyy-mm-dd` date string. */
function monthOf(date: string): string {
  return date.slice(0, 7);
}

/** Whole cents of one type in a list of transactions. */
function centsOfType(list: Transaction[], type: Transaction['type']): number {
  let cents = 0;
  for (const t of list) if (t.type === type) cents += toCents(t.amount);
  return cents;
}

/**
 * Single source of truth for budget data.
 *
 * - Transactions and budgets live in signals and are saved to `localStorage`
 *   on every change (never on load, except to save the first-run sample data).
 * - Sample data is used only when nothing is saved yet. A saved `[]` stays
 *   empty; unreadable data starts empty and a copy is kept (see StorageService).
 *   If the browser throws while reading, the sample data is shown from memory
 *   and that key is not written, so saved data is never replaced.
 * - A `storage` listener picks up changes made in other tabs, so a stale tab
 *   doesn't overwrite them on its next save.
 * - `restore()` replaces both lists at once, from a backup file.
 * - All money sums are done in whole cents.
 * - The selected month follows today (across midnight, and when the tab comes
 *   back into view) while the user is on the current month.
 */
@Injectable({ providedIn: 'root' })
export class BudgetStore {
  private readonly storage = inject(StorageService);
  private readonly doc = inject(DOCUMENT);
  private readonly zone = inject(NgZone);

  private readonly transactionsSig = signal<Transaction[]>(this.loadTransactions());
  private readonly budgetsSig = signal<CategoryBudget[]>(this.loadBudgets());
  private readonly uiSig = signal<UiState>(this.loadUi());

  private readonly currentMonthSig = signal(monthKey());
  private readonly selectedMonthSig = signal(this.currentMonthSig());
  private midnightTimer: ReturnType<typeof setTimeout> | undefined;
  private destroyed = false;

  // ---- Transactions -------------------------------------------------------

  /** All transactions, newest first. */
  readonly transactions = computed(() =>
    [...this.transactionsSig()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
  );

  readonly budgets = this.budgetsSig.asReadonly();

  // ---- Month --------------------------------------------------------------

  /** Today's month, `yyyy-mm`. Updated by refreshToday(). */
  readonly currentMonth = this.currentMonthSig.asReadonly();

  /** The month the dashboard and budgets show, `yyyy-mm`. */
  readonly selectedMonth = this.selectedMonthSig.asReadonly();

  readonly isCurrentMonth = computed(() => this.selectedMonthSig() === this.currentMonthSig());

  /** Oldest and newest transaction months, or null when there are none. */
  private readonly monthRange = computed(() => {
    let oldest: string | null = null;
    let newest: string | null = null;
    for (const t of this.transactionsSig()) {
      const m = monthOf(t.date);
      if (oldest === null || m < oldest) oldest = m;
      if (newest === null || m > newest) newest = m;
    }
    return { oldest, newest };
  });

  /** True while there is an older month with transactions to go back to. */
  readonly canGoPrev = computed(() => {
    const { oldest } = this.monthRange();
    return oldest !== null && this.selectedMonthSig() > oldest;
  });

  /** True until the later of this month and the newest transaction's month. */
  readonly canGoNext = computed(() => {
    const { newest } = this.monthRange();
    const current = this.currentMonthSig();
    const last = newest !== null && newest > current ? newest : current;
    return this.selectedMonthSig() < last;
  });

  // ---- Totals for the selected month (computed in cents) ------------------

  /** Transactions that fall inside the selected month, newest first. */
  readonly monthTransactions = computed(() =>
    this.transactions().filter((t) => monthOf(t.date) === this.selectedMonthSig()),
  );

  private readonly monthIncomeCents = computed(() => centsOfType(this.monthTransactions(), 'income'));
  private readonly monthExpenseCents = computed(() => centsOfType(this.monthTransactions(), 'expense'));

  readonly monthIncome = computed(() => fromCents(this.monthIncomeCents()));
  readonly monthExpense = computed(() => fromCents(this.monthExpenseCents()));
  readonly monthNet = computed(() => fromCents(this.monthIncomeCents() - this.monthExpenseCents()));

  /** All-time net across every transaction. */
  readonly totalBalance = computed(() => {
    const all = this.transactionsSig();
    return fromCents(centsOfType(all, 'income') - centsOfType(all, 'expense'));
  });

  /** Selected month's spending per category, in cents. */
  private readonly spentCents = computed(() => {
    const totals = new Map<string, number>();
    for (const t of this.monthTransactions()) {
      if (t.type !== 'expense') continue;
      totals.set(t.category, (totals.get(t.category) ?? 0) + toCents(t.amount));
    }
    return totals;
  });

  /** Expense breakdown for the selected month, largest first. */
  readonly spendingByCategory = computed<CategorySlice[]>(() =>
    [...this.spentCents().entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([category, cents]) => ({
        category,
        amount: fromCents(cents),
        color: categoryColor(category, 'expense'),
      })),
  );

  /** Expense categories with a limit above zero, with their limit in cents. */
  private readonly limitedCategories = computed(() =>
    EXPENSE_CATEGORIES.map((c) => ({ name: c.name, limitCents: toCents(this.budgetFor(c.name)) })).filter(
      (c) => c.limitCents > 0,
    ),
  );

  /** Budget vs. actual for every expense category with a limit, highest percent first. */
  readonly budgetProgress = computed<BudgetProgress[]>(() => {
    const spent = this.spentCents();
    return this.limitedCategories()
      .map(({ name, limitCents }) => {
        const spentCents = spent.get(name) ?? 0;
        return {
          category: name,
          color: categoryColor(name, 'expense'),
          limit: fromCents(limitCents),
          spent: fromCents(spentCents),
          ratio: Math.min(spentCents / limitCents, 1),
          percent: (spentCents / limitCents) * 100,
          over: spentCents > limitCents,
        };
      })
      .sort((a, b) => b.percent - a.percent);
  });

  /** Sum of the monthly limits of the expense categories. */
  readonly totalBudget = computed(() =>
    fromCents(EXPENSE_CATEGORIES.reduce((sum, c) => sum + toCents(this.budgetFor(c.name)), 0)),
  );

  private readonly budgetedSpentCents = computed(() => {
    const spent = this.spentCents();
    return this.limitedCategories().reduce((sum, c) => sum + (spent.get(c.name) ?? 0), 0);
  });

  /** Selected month's spending in categories that have a limit. */
  readonly budgetedSpent = computed(() => fromCents(this.budgetedSpentCents()));

  /** Selected month's spending in categories without a limit. */
  readonly unbudgetedSpent = computed(() => fromCents(this.monthExpenseCents() - this.budgetedSpentCents()));

  // ---- Sample data --------------------------------------------------------

  /** True while any sample transaction is still in the list. */
  readonly hasSampleData = computed(() =>
    this.transactionsSig().some((t) => t.id.startsWith(SEED_ID_PREFIX)),
  );

  readonly sampleBannerDismissed = computed(() => this.uiSig().sampleBannerDismissed);

  constructor() {
    const destroyRef = inject(DestroyRef);
    const win = this.doc.defaultView;
    if (!win) return;

    const onStorage = (e: StorageEvent) => this.applyStorageEvent(e);
    const onFocus = () => this.refreshToday();
    const onVisibility = () => {
      if (this.doc.visibilityState === 'visible') this.refreshToday();
    };
    // Outside the Angular zone: a day-long timer there would keep the app
    // from ever becoming stable. The signal writes still schedule rendering.
    this.zone.runOutsideAngular(() => {
      win.addEventListener('storage', onStorage);
      win.addEventListener('focus', onFocus);
      this.doc.addEventListener('visibilitychange', onVisibility);
      this.scheduleMidnight();
    });

    destroyRef.onDestroy(() => {
      this.destroyed = true;
      win.removeEventListener('storage', onStorage);
      win.removeEventListener('focus', onFocus);
      this.doc.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(this.midnightTimer);
      this.midnightTimer = undefined;
    });
  }

  // ---- Transaction and budget changes -------------------------------------

  /** Adds a transaction (amount rounded to cents). Returns false if the data is unusable. */
  addTransaction(data: Omit<Transaction, 'id'>): boolean {
    const tx = normaliseTransaction({ ...data, id: newId() });
    if (!tx) return false;
    this.saveTransactions([tx, ...this.transactionsSig()]);
    return true;
  }

  /** Replaces a transaction, keeping its id. Returns false if not found or the data is unusable. */
  updateTransaction(id: string, data: Omit<Transaction, 'id'>): boolean {
    const tx = normaliseTransaction({ ...data, id });
    const list = this.transactionsSig();
    if (!tx || !list.some((t) => t.id === id)) return false;
    this.saveTransactions(list.map((t) => (t.id === id ? tx : t)));
    return true;
  }

  deleteTransaction(id: string): void {
    const list = this.transactionsSig();
    if (!list.some((t) => t.id === id)) return;
    this.saveTransactions(list.filter((t) => t.id !== id));
  }

  /**
   * Sets (or clears, when `limit` is 0) the monthly limit for a category.
   * Limits apply to every month. Negative limits become 0. Returns false, and
   * changes nothing, unless `limit` is finite and under $1,000,000,000.
   */
  setBudget(category: string, limit: number): boolean {
    const cents = boundedCents(limit);
    if (cents === null) return false;
    const value = fromCents(Math.max(0, cents));
    const list = this.budgetsSig();
    const next = list.some((b) => b.category === category)
      ? list.map((b) => (b.category === category ? { ...b, limit: value } : b))
      : [...list, { category, limit: value }];
    this.budgetsSig.set(next);
    this.storage.set(BUDGET_KEY, next);
    return true;
  }

  budgetFor(category: string): number {
    return this.budgetsSig().find((b) => b.category === category)?.limit ?? 0;
  }

  /** "Start fresh": removes every transaction (the saved [] is never reseeded) and keeps the budget limits. */
  resetAll(): void {
    this.saveTransactions([]);
    this.goToCurrentMonth();
  }

  /**
   * Replaces every transaction and budget limit with a backup's. The lists are
   * checked again here, so the store stays the one gatekeeper. Both keys are
   * written even if the first write fails; returns true only if both saved.
   * Memory holds the restored data either way, and a failed write raises the
   * storage notice. `pbp.ui` (the banner flag) is left alone. Goes back to the
   * current month. Other tabs pick the change up through their storage listener.
   */
  restore(transactions: readonly Transaction[], budgets: readonly CategoryBudget[]): boolean {
    const nextTransactions = normaliseTransactions(transactions).items;
    const nextBudgets = normaliseBudgets(budgets).items;
    this.transactionsSig.set(nextTransactions);
    this.budgetsSig.set(nextBudgets);
    const transactionsSaved = this.storage.set(TX_KEY, nextTransactions);
    const budgetsSaved = this.storage.set(BUDGET_KEY, nextBudgets);
    this.goToCurrentMonth();
    return transactionsSaved && budgetsSaved;
  }

  dismissSampleBanner(): void {
    const next: UiState = { ...this.uiSig(), sampleBannerDismissed: true };
    this.uiSig.set(next);
    this.storage.set(UI_KEY, next);
  }

  // ---- Month navigation ---------------------------------------------------

  prevMonth(): void {
    if (this.canGoPrev()) this.selectedMonthSig.update((m) => addMonths(m, -1));
  }

  nextMonth(): void {
    if (this.canGoNext()) this.selectedMonthSig.update((m) => addMonths(m, 1));
  }

  /** Shows today's month and resumes following today. */
  goToCurrentMonth(): void {
    this.selectedMonthSig.set(this.currentMonthSig());
    this.refreshToday();
  }

  /**
   * Re-reads the clock. If the user was on the current month, the selected
   * month moves along with it; if they were browsing another month, it stays.
   * Runs on window focus, when the tab becomes visible, and just after local
   * midnight.
   */
  refreshToday(): void {
    const previous = this.currentMonthSig();
    const now = monthKey();
    if (this.selectedMonthSig() === previous) this.selectedMonthSig.set(now);
    this.currentMonthSig.set(now);
    this.scheduleMidnight();
  }

  // ---- Loading and syncing ------------------------------------------------

  private loadTransactions(): Transaction[] {
    const read = this.storage.read(TX_KEY);
    // Storage refuses writes to a key it couldn't read, so this stays in memory.
    if (read.state === 'unavailable') return seedTransactions();
    if (read.state === 'absent') {
      const seed = seedTransactions();
      this.storage.set(TX_KEY, seed);
      return seed;
    }
    if (read.state === 'corrupt') return [];
    return this.keepValid(TX_KEY, read.raw, normaliseTransactions(read.value));
  }

  private loadBudgets(): CategoryBudget[] {
    const read = this.storage.read(BUDGET_KEY);
    if (read.state === 'unavailable') return seedBudgets();
    if (read.state === 'absent') {
      const seed = seedBudgets();
      this.storage.set(BUDGET_KEY, seed);
      return seed;
    }
    if (read.state === 'corrupt') return [];
    return this.keepValid(BUDGET_KEY, read.raw, normaliseBudgets(read.value));
  }

  private loadUi(): UiState {
    return this.parseUi(this.storage.get<unknown>(UI_KEY, null));
  }

  private parseUi(value: unknown): UiState {
    const dismissed =
      typeof value === 'object' && value !== null && (value as Partial<UiState>).sampleBannerDismissed === true;
    return { sampleBannerDismissed: dismissed };
  }

  /** The usable items; if anything had to be dropped, keeps a copy of the raw string first. */
  private keepValid<T>(key: string, raw: string, result: Normalised<T>): T[] {
    if (result.dropped > 0) this.storage.keepCopy(key, raw);
    return result.items;
  }

  /** Applies another tab's change. Never writes back, so tabs can't ping-pong. */
  private applyStorageEvent(e: StorageEvent): void {
    if (e.storageArea && !this.isLocalStorage(e.storageArea)) return;
    if (e.key === null) {
      // localStorage.clear() in another tab: mirror it, without reseeding.
      this.transactionsSig.set([]);
      this.budgetsSig.set([]);
      this.uiSig.set(DEFAULT_UI);
      for (const key of [TX_KEY, BUDGET_KEY, UI_KEY]) this.storage.markReadable(key);
      return;
    }
    // Memory now matches what is saved, so a key that failed to load can be written again.
    if (e.key === TX_KEY || e.key === BUDGET_KEY || e.key === UI_KEY) this.storage.markReadable(e.key);
    if (e.key === TX_KEY) {
      this.transactionsSig.set(this.fromEvent(TX_KEY, e.newValue, normaliseTransactions));
    } else if (e.key === BUDGET_KEY) {
      this.budgetsSig.set(this.fromEvent(BUDGET_KEY, e.newValue, normaliseBudgets));
    } else if (e.key === UI_KEY) {
      const read = this.storage.parse(UI_KEY, e.newValue);
      this.uiSig.set(read.state === 'ok' ? this.parseUi(read.value) : DEFAULT_UI);
    }
  }

  private fromEvent<T>(key: string, raw: string | null, normalise: (v: unknown) => Normalised<T>): T[] {
    const read = this.storage.parse(key, raw);
    return read.state === 'ok' ? this.keepValid(key, read.raw, normalise(read.value)) : [];
  }

  private isLocalStorage(area: Storage): boolean {
    try {
      return area === this.storage.localStorage();
    } catch {
      return false;
    }
  }

  private saveTransactions(list: Transaction[]): void {
    this.transactionsSig.set(list);
    this.storage.set(TX_KEY, list);
  }

  private scheduleMidnight(): void {
    clearTimeout(this.midnightTimer);
    this.midnightTimer = undefined;
    if (this.destroyed || !this.doc.defaultView) return;
    this.midnightTimer = this.zone.runOutsideAngular(() =>
      setTimeout(() => {
        this.midnightTimer = undefined;
        this.refreshToday();
      }, msUntilNextLocalMidnight() + MIDNIGHT_MARGIN_MS),
    );
  }
}
