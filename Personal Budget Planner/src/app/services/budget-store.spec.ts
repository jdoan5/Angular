import { DOCUMENT } from '@angular/common';
import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { categoryColor } from '../models/category';
import { Transaction } from '../models/transaction';
import { BUDGET_KEY, BudgetStore, TX_KEY, UI_KEY } from './budget-store';
import { seedBudgets } from './seed';
import { StorageService } from './storage';

// Clock values are built with local constructors so each assertion holds in
// every time zone. Only Date is faked unless a test says otherwise.
const DEC_3_NOON = new Date(2026, 11, 3, 12, 0);

type NewTx = Omit<Transaction, 'id'>;

function expense(over: Partial<NewTx> = {}): NewTx {
  return { type: 'expense', amount: 10, category: 'Food', description: '', date: '2026-12-03', ...over };
}

function row(over: Partial<Transaction> = {}): Transaction {
  return { id: 'r1', type: 'expense', amount: 10, category: 'Food', description: 'x', date: '2026-12-03', ...over };
}

const injectors: EnvironmentInjector[] = [];

/** A store with its own injector: a second browser tab, or the same tab after a reload. */
function openTab(): BudgetStore {
  const injector = createEnvironmentInjector([BudgetStore, StorageService], TestBed.inject(EnvironmentInjector));
  injectors.push(injector);
  return injector.get(BudgetStore);
}

function win(): Window {
  return TestBed.inject(DOCUMENT).defaultView!;
}

/** What the browser does in every other tab after this tab writes `key`. */
function broadcast(key: string | null, newValue = key === null ? null : localStorage.getItem(key), storageArea: Storage = localStorage): void {
  win().dispatchEvent(new StorageEvent('storage', { key, newValue, storageArea }));
}

function stored<T = unknown>(key: string): T {
  return JSON.parse(localStorage.getItem(key)!) as T;
}

describe('BudgetStore', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
  });

  afterEach(() => {
    injectors.splice(0).forEach((i) => i.destroy());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  describe('first run', () => {
    it('at local Dec 3 noon shows $4,950 income for December and nothing dated after today', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.selectedMonth()).toBe('2026-12');
      expect(store.monthIncome()).toBe(4950);
      expect(store.monthExpense()).toBe(2283.9);
      expect(store.monthNet()).toBe(2666.1);
      expect(store.transactions().every((t) => t.date <= '2026-12-03')).toBe(true);
      expect(store.transactions()[0].date).toBe('2026-12-03');
    });

    it('saves the sample data and starter limits once, so a reload sees the same rows', () => {
      const store = TestBed.inject(BudgetStore);
      expect(stored<Transaction[]>(TX_KEY)).toHaveLength(22);
      expect(stored(BUDGET_KEY)).toEqual(seedBudgets());
      expect(openTab().transactions()).toEqual(store.transactions());
    });

    it('has a previous month to go back to, and no next month', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.canGoPrev()).toBe(true);
      expect(store.canGoNext()).toBe(false);
      store.prevMonth();
      expect(store.selectedMonth()).toBe('2026-11');
      expect(store.monthIncome()).toBe(4800);
      expect(store.canGoPrev()).toBe(false);
    });

    it('labels sample data until it is gone', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.hasSampleData()).toBe(true);
      const seedRow = store.transactions().find((t) => t.id.startsWith('seed-'))!;
      store.updateTransaction(seedRow.id, { ...seedRow, description: 'edited' });
      expect(store.hasSampleData()).toBe(true);
      for (const t of store.transactions()) store.deleteTransaction(t.id);
      expect(store.hasSampleData()).toBe(false);
    });
  });

  describe('loading saved data', () => {
    it.each(['{}', 'null', '"text"', '42'])('loads %s as an empty list, keeps a copy, and does not throw', (raw) => {
      localStorage.setItem(TX_KEY, raw);
      const store = TestBed.inject(BudgetStore);
      expect(store.transactions()).toEqual([]);
      expect(store.totalBalance()).toBe(0);
      expect(store.monthIncome()).toBe(0);
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).toBe(raw);
      expect(TestBed.inject(StorageService).problem()).toBe('recovered');
    });

    it('drops rows without a usable date, type, id or amount, and keeps the rest', () => {
      const raw = JSON.stringify([
        row({ id: 'ok' }),
        { id: 'no-date', type: 'expense', amount: 5, category: 'Food', description: '' },
        row({ id: 'bad-date', date: '2026-02-30' }),
        row({ id: 'bad-type', type: 'refund' as Transaction['type'] }),
        row({ id: 'zero', amount: 0 }),
        row({ id: 'negative', amount: -4 }),
        { ...row({ id: 'nan' }), amount: 'abc' },
        { ...row(), id: 7 },
        row({ id: 'ok' }), // repeated id
        'not a row',
      ]);
      localStorage.setItem(TX_KEY, raw);
      const store = TestBed.inject(BudgetStore);
      expect(store.transactions().map((t) => t.id)).toEqual(['ok']);
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).toBe(raw);
    });

    it('turns string amounts into numbers rounded to cents, and fills in a missing category and description', () => {
      localStorage.setItem(
        TX_KEY,
        JSON.stringify([
          { id: 'a', type: 'income', amount: '1000', category: 'Salary', description: 'Pay', date: '2026-12-01' },
          { id: 'b', type: 'income', amount: '250.5', date: '2026-12-02' },
          { id: 'c', type: 'expense', amount: 10.005, category: 'Food', description: 'Lunch', date: '2026-12-02' },
        ]),
      );
      const store = TestBed.inject(BudgetStore);
      expect(store.monthIncome()).toBe(1250.5);
      expect(store.totalBalance()).toBe(1240.49);
      expect(store.transactions().find((t) => t.id === 'b')).toEqual({
        id: 'b',
        type: 'income',
        amount: 250.5,
        category: 'Other',
        description: '',
        date: '2026-12-02',
      });
      // Nothing was dropped, so nothing is flagged.
      expect(TestBed.inject(StorageService).problem()).toBe('none');
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).toBeNull();
    });

    it('cleans budgets: finite limits >= 0, numeric strings accepted, first entry per category wins', () => {
      localStorage.setItem(
        BUDGET_KEY,
        JSON.stringify([
          { category: 'Food', limit: '300' },
          { category: 'Food', limit: 100 },
          { category: 'Health', limit: -5 },
          { category: 'Transport', limit: null },
          { limit: 3 },
        ]),
      );
      const store = TestBed.inject(BudgetStore);
      expect(store.budgets()).toEqual([{ category: 'Food', limit: 300 }]);
      expect(localStorage.getItem(`${BUDGET_KEY}.corrupt`)).not.toBeNull();
    });

    it('drops stored amounts and limits that are not under $1,000,000,000 (1e307 would round to Infinity)', () => {
      localStorage.setItem(
        TX_KEY,
        JSON.stringify([row({ id: 'ok', amount: 999999999.99 }), row({ id: 'huge', amount: 1e307 }), row({ id: 'billion', amount: 1e9 })]),
      );
      localStorage.setItem(
        BUDGET_KEY,
        JSON.stringify([{ category: 'Food', limit: 1e307 }, { category: 'Health', limit: 1e9 }, { category: 'Housing', limit: 1500 }]),
      );
      const store = TestBed.inject(BudgetStore);
      expect(store.transactions().map((t) => [t.id, t.amount])).toEqual([['ok', 999999999.99]]);
      expect(store.budgets()).toEqual([{ category: 'Housing', limit: 1500 }]);
      expect(Number.isFinite(store.totalBalance())).toBe(true);
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).not.toBeNull();
      expect(localStorage.getItem(`${BUDGET_KEY}.corrupt`)).not.toBeNull();
    });

    it('starts from [] (not the sample data) when the JSON is truncated, keeping the original in .corrupt', () => {
      const truncated = '[{"id":"mine","type":"expense","amount":42,"category":"Food","description":"Real","date":"2026-12-02"},';
      localStorage.setItem(TX_KEY, truncated);
      const store = TestBed.inject(BudgetStore);

      expect(store.transactions()).toEqual([]);
      expect(store.hasSampleData()).toBe(false);
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).toBe(truncated);
      expect(TestBed.inject(StorageService).problem()).toBe('recovered');
      // Loading alone does not overwrite the user's data.
      expect(localStorage.getItem(TX_KEY)).toBe(truncated);

      store.addTransaction(expense({ description: 'after' }));
      expect(stored<Transaction[]>(TX_KEY).map((t) => t.description)).toEqual(['after']);
      expect(localStorage.getItem(`${TX_KEY}.corrupt`)).toBe(truncated);
    });

    it('does not write anything back while loading', () => {
      const raw = JSON.stringify([row({ id: 'a', amount: '12' as unknown as number })]);
      localStorage.setItem(TX_KEY, raw);
      localStorage.setItem(BUDGET_KEY, '[]');
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      TestBed.inject(BudgetStore);
      expect(setItem).not.toHaveBeenCalled();
      expect(localStorage.getItem(TX_KEY)).toBe(raw);
    });

    it('keeps a stored [] empty after a reload (never reseeds)', () => {
      localStorage.setItem(TX_KEY, '[]');
      expect(TestBed.inject(BudgetStore).transactions()).toEqual([]);
      expect(openTab().transactions()).toEqual([]);
      expect(localStorage.getItem(TX_KEY)).toBe('[]');
    });

    it('does not replace saved rows when the browser throws while reading them', () => {
      const mine = JSON.stringify([row({ id: 'mine', amount: 42, description: 'Mine', date: '2026-12-02' })]);
      localStorage.setItem(TX_KEY, mine);
      const real = Storage.prototype.getItem;
      let thrown = false;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
        if (key === TX_KEY && !thrown) {
          thrown = true;
          throw new DOMException('Busy', 'UnknownError');
        }
        return real.call(this, key);
      });
      const store = TestBed.inject(BudgetStore);
      const storage = TestBed.inject(StorageService);

      // The sample data is shown from memory only, with the notice up.
      expect(store.transactions()).toHaveLength(22);
      expect(storage.problem()).toBe('unavailable');
      expect(localStorage.getItem(TX_KEY)).toBe(mine);

      // Changes stay in memory and don't clear the notice.
      expect(store.addTransaction(expense({ description: 'Tea' }))).toBe(true);
      store.resetAll();
      expect(store.transactions()).toEqual([]);
      expect(localStorage.getItem(TX_KEY)).toBe(mine);
      expect(storage.problem()).toBe('unavailable');

      // Budget limits were read fine, so they still save.
      store.setBudget('Food', 310);
      expect(stored<{ category: string; limit: number }[]>(BUDGET_KEY)).toContainEqual({ category: 'Food', limit: 310 });

      // A reload reads the saved rows.
      expect(openTab().transactions().map((t) => t.id)).toEqual(['mine']);
    });

    it('saves again once another tab\'s change to that key has been taken in', () => {
      localStorage.setItem(TX_KEY, '[]');
      const real = Storage.prototype.getItem;
      let thrown = false;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
        if (key === TX_KEY && !thrown) {
          thrown = true;
          throw new DOMException('Busy', 'UnknownError');
        }
        return real.call(this, key);
      });
      const store = TestBed.inject(BudgetStore);
      expect(TestBed.inject(StorageService).problem()).toBe('unavailable');

      localStorage.setItem(TX_KEY, JSON.stringify([row({ id: 'other-tab' })]));
      broadcast(TX_KEY);
      expect(store.transactions().map((t) => t.id)).toEqual(['other-tab']);
      expect(TestBed.inject(StorageService).problem()).toBe('none');

      store.addTransaction(expense({ description: 'Tea' }));
      expect(stored<Transaction[]>(TX_KEY).map((t) => t.id)).toContain('other-tab');
      expect(stored<Transaction[]>(TX_KEY)).toHaveLength(2);
    });

    it('shows sample data and reports unavailable when storage is blocked', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      const store = TestBed.inject(BudgetStore);
      expect(store.monthIncome()).toBe(4950);
      expect(TestBed.inject(StorageService).problem()).toBe('unavailable');
      expect(store.addTransaction(expense())).toBe(true);
      expect(store.transactions()).toHaveLength(23);
    });
  });

  describe('two tabs', () => {
    beforeEach(() => localStorage.setItem(TX_KEY, '[]'));

    it('keeps both rows when each tab hears about the other tab\'s save', () => {
      const tabA = openTab();
      const tabB = openTab();

      tabA.addTransaction(expense({ description: 'A', amount: 10 }));
      broadcast(TX_KEY);
      tabB.addTransaction(expense({ description: 'B', amount: 20 }));
      broadcast(TX_KEY);

      expect(stored<Transaction[]>(TX_KEY).map((t) => t.description).sort()).toEqual(['A', 'B']);
      expect(tabA.transactions().map((t) => t.description).sort()).toEqual(['A', 'B']);
      expect(tabB.monthExpense()).toBe(30);
    });

    it('syncs budget limits and the banner flag', () => {
      const tabA = openTab();
      const tabB = openTab();
      tabA.setBudget('Food', 321);
      broadcast(BUDGET_KEY);
      tabA.dismissSampleBanner();
      broadcast(UI_KEY);
      expect(tabB.budgetFor('Food')).toBe(321);
      expect(tabB.sampleBannerDismissed()).toBe(true);
    });

    it('normalises what another tab saved', () => {
      const tab = openTab();
      broadcast(TX_KEY, JSON.stringify([{ ...row({ id: 'x' }), amount: '5.5' }, { id: 'bad' }]));
      expect(tab.transactions()).toEqual([row({ id: 'x', amount: 5.5 })]);
    });

    it('treats localStorage.clear() in another tab as empty, without reseeding or writing', () => {
      const tab = openTab();
      tab.addTransaction(expense());
      localStorage.clear();
      broadcast(null);
      expect(tab.transactions()).toEqual([]);
      expect(tab.budgets()).toEqual([]);
      expect(localStorage.length).toBe(0);
    });

    it('treats a removed key as empty', () => {
      const tab = openTab();
      tab.addTransaction(expense());
      broadcast(TX_KEY, null);
      expect(tab.transactions()).toEqual([]);
      expect(tab.hasSampleData()).toBe(false);
    });

    it('ignores sessionStorage events', () => {
      const tab = openTab();
      tab.addTransaction(expense());
      broadcast(null, null, sessionStorage);
      expect(tab.transactions()).toHaveLength(1);
    });

    it('stops listening once destroyed', () => {
      const tab = openTab();
      injectors.pop()!.destroy();
      broadcast(TX_KEY, JSON.stringify([row()]));
      expect(tab.transactions()).toEqual([]);
    });
  });

  describe('money in cents', () => {
    function freshWithTransportLimit(): BudgetStore {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      store.setBudget('Transport', 100);
      return store;
    }

    it('18.03 + 49.99 + 31.98 against a $100 limit is not over (summed newest first)', () => {
      const store = freshWithTransportLimit();
      store.addTransaction(expense({ category: 'Transport', amount: 31.98, date: '2026-12-01' }));
      store.addTransaction(expense({ category: 'Transport', amount: 49.99, date: '2026-12-02' }));
      store.addTransaction(expense({ category: 'Transport', amount: 18.03, date: '2026-12-03' }));
      expect(store.transactions().map((t) => t.amount)).toEqual([18.03, 49.99, 31.98]);
      const transport = store.budgetProgress().find((b) => b.category === 'Transport')!;
      expect(transport).toMatchObject({ spent: 100, limit: 100, percent: 100, ratio: 1, over: false });
      expect(store.monthExpense()).toBe(100);
    });

    it('…and not over in the other date order either', () => {
      const store = freshWithTransportLimit();
      store.addTransaction(expense({ category: 'Transport', amount: 18.03, date: '2026-12-01' }));
      store.addTransaction(expense({ category: 'Transport', amount: 31.98, date: '2026-12-02' }));
      store.addTransaction(expense({ category: 'Transport', amount: 49.99, date: '2026-12-03' }));
      expect(store.budgetProgress().find((b) => b.category === 'Transport')?.over).toBe(false);
      expect(store.spendingByCategory()).toEqual([{ category: 'Transport', amount: 100, color: categoryColor('Transport', 'expense') }]);
    });

    it('is over by one cent', () => {
      const store = freshWithTransportLimit();
      store.addTransaction(expense({ category: 'Transport', amount: 100.01 }));
      expect(store.budgetProgress()[0]).toMatchObject({ category: 'Transport', over: true, ratio: 1 });
    });

    it('nets 0.3 income against 0.1 + 0.2 spent to exactly zero', () => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense({ amount: 0.1 }));
      store.addTransaction(expense({ amount: 0.2 }));
      store.addTransaction({ ...expense({ amount: 0.3 }), type: 'income', category: 'Gift' });
      expect(store.totalBalance()).toBe(0);
      expect(store.monthNet()).toBe(0);
    });
  });

  describe('budget totals', () => {
    it('separates unbudgeted spending ("Other" has no limit)', () => {
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense({ category: 'Other', amount: 900 }));
      expect(store.totalBudget()).toBe(2920);
      expect(store.unbudgetedSpent()).toBe(900);
      expect(store.budgetedSpent()).toBe(2283.9);
      expect(store.monthExpense()).toBe(3183.9);
    });

    it('only counts limits of known expense categories', () => {
      localStorage.setItem(TX_KEY, '[]');
      localStorage.setItem(BUDGET_KEY, JSON.stringify([{ category: 'Food', limit: 500 }, { category: 'Pets', limit: 1000 }]));
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense({ category: 'Pets', amount: 50 }));
      expect(store.totalBudget()).toBe(500);
      expect(store.budgetProgress().map((b) => b.category)).toEqual(['Food']);
      expect(store.unbudgetedSpent()).toBe(50);
    });

    it('sorts progress by percent, highest first, and leaves out zero limits', () => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      store.setBudget('Housing', 0);
      store.addTransaction(expense({ category: 'Health', amount: 60 })); // 50% of 120
      store.addTransaction(expense({ category: 'Shopping', amount: 180 })); // 90% of 200
      const order = store.budgetProgress().map((b) => b.category);
      expect(order.slice(0, 2)).toEqual(['Shopping', 'Health']);
      expect(order).not.toContain('Housing');
    });

    it('setBudget rounds to cents, floors at 0, ignores non-finite values and saves', () => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      expect(store.setBudget('Food', 99.999)).toBe(true);
      expect(store.budgetFor('Food')).toBe(100);
      store.setBudget('Food', -20);
      expect(store.budgetFor('Food')).toBe(0);
      expect(store.setBudget('Food', NaN)).toBe(false);
      expect(store.setBudget('Food', Infinity)).toBe(false);
      expect(store.budgetFor('Food')).toBe(0);
      store.setBudget('Other', 75);
      expect(stored<{ category: string; limit: number }[]>(BUDGET_KEY)).toContainEqual({ category: 'Other', limit: 75 });
    });

    // 1e307 is finite, but 1e307 * 100 overflows to Infinity, which JSON saves as null.
    it.each([1e307, 1e9, 999999999.995])('setBudget refuses %s (not under $1,000,000,000) and changes nothing', (limit) => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      const saved = localStorage.getItem(BUDGET_KEY);
      const before = store.budgetFor('Food');
      expect(store.setBudget('Food', limit)).toBe(false);
      expect(store.budgetFor('Food')).toBe(before);
      expect(Number.isFinite(store.totalBudget())).toBe(true);
      expect(localStorage.getItem(BUDGET_KEY)).toBe(saved);
    });

    it('setBudget accepts $999,999,999.99, and it survives a reload', () => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      expect(store.setBudget('Food', 999999999.99)).toBe(true);
      expect(openTab().budgetFor('Food')).toBe(999999999.99);
      expect(localStorage.getItem(`${BUDGET_KEY}.corrupt`)).toBeNull();
    });
  });

  describe('changes', () => {
    beforeEach(() => localStorage.setItem(TX_KEY, '[]'));

    it('addTransaction rounds to cents, saves, and returns true', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.addTransaction(expense({ amount: 10.005, description: 'Lunch' }))).toBe(true);
      expect(store.transactions()[0]).toMatchObject({ amount: 10.01, description: 'Lunch' });
      expect(stored<Transaction[]>(TX_KEY)[0].amount).toBe(10.01);
    });

    it('addTransaction rejects unusable data', () => {
      const store = TestBed.inject(BudgetStore);
      for (const bad of [expense({ amount: NaN }), expense({ amount: Infinity }), expense({ amount: 0 }), expense({ amount: -5 }), expense({ date: '' }), expense({ date: '12/03/2026' })]) {
        expect(store.addTransaction(bad)).toBe(false);
      }
      expect(store.transactions()).toEqual([]);
    });

    it('works when crypto.randomUUID is missing', () => {
      vi.stubGlobal('crypto', { randomUUID: undefined, getRandomValues: crypto.getRandomValues.bind(crypto) });
      const store = TestBed.inject(BudgetStore);
      expect(store.addTransaction(expense())).toBe(true);
      expect(store.addTransaction(expense())).toBe(true);
      const ids = store.transactions().map((t) => t.id);
      expect(ids.every((id) => id.length > 0)).toBe(true);
      expect(new Set(ids).size).toBe(2);
    });

    it('updateTransaction keeps the id; unknown ids are ignored', () => {
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense());
      const id = store.transactions()[0].id;
      expect(store.updateTransaction(id, expense({ amount: 25, category: 'Health' }))).toBe(true);
      expect(store.transactions()).toEqual([{ ...expense({ amount: 25, category: 'Health' }), id }]);
      expect(store.updateTransaction('missing', expense())).toBe(false);
      expect(store.transactions()).toHaveLength(1);
    });

    it('deleteTransaction removes and saves', () => {
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense());
      store.deleteTransaction(store.transactions()[0].id);
      expect(store.transactions()).toEqual([]);
      expect(localStorage.getItem(TX_KEY)).toBe('[]');
    });

    it('sorts newest date first, and newest entry first within a day', () => {
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense({ description: 'old', date: '2026-12-01' }));
      store.addTransaction(expense({ description: 'first', date: '2026-12-02' }));
      store.addTransaction(expense({ description: 'second', date: '2026-12-02' }));
      expect(store.transactions().map((t) => t.description)).toEqual(['second', 'first', 'old']);
    });
  });

  describe('start fresh', () => {
    it('resetAll empties the transactions, keeps the budget limits, and stays empty after a reload', () => {
      const store = TestBed.inject(BudgetStore);
      store.prevMonth();
      store.resetAll();

      expect(store.transactions()).toEqual([]);
      expect(store.hasSampleData()).toBe(false);
      expect(store.budgets()).toEqual(seedBudgets());
      expect(store.totalBudget()).toBe(2920);
      expect(store.selectedMonth()).toBe('2026-12');
      expect(localStorage.getItem(TX_KEY)).toBe('[]');

      const reloaded = openTab();
      expect(reloaded.transactions()).toEqual([]);
      expect(reloaded.budgets()).toEqual(seedBudgets());
    });

    it('remembers that the sample banner was dismissed', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.sampleBannerDismissed()).toBe(false);
      store.dismissSampleBanner();
      expect(store.sampleBannerDismissed()).toBe(true);
      expect(stored(UI_KEY)).toEqual({ sampleBannerDismissed: true });
      expect(openTab().sampleBannerDismissed()).toBe(true);
    });
  });

  describe('restore', () => {
    const BACKUP_ROWS = [
      row({ id: 'b1', amount: 40, date: '2025-06-01' }),
      row({ id: 'b2', type: 'income', category: 'Salary', amount: 3000, date: '2025-07-01' }),
    ];
    const BACKUP_BUDGETS = [
      { category: 'Food', limit: 300 },
      { category: 'Health', limit: 0 },
    ];

    it('replaces both lists, saves both keys, and a reload sees them', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.hasSampleData()).toBe(true);

      expect(store.restore(BACKUP_ROWS, BACKUP_BUDGETS)).toBe(true);

      expect(store.transactions().map((t) => t.id)).toEqual(['b2', 'b1']);
      expect(store.budgets()).toEqual(BACKUP_BUDGETS);
      expect(store.hasSampleData()).toBe(false);
      expect(stored<Transaction[]>(TX_KEY)).toEqual(BACKUP_ROWS);
      expect(stored(BUDGET_KEY)).toEqual(BACKUP_BUDGETS);
      expect(TestBed.inject(StorageService).problem()).toBe('none');

      const reloaded = openTab();
      expect(reloaded.transactions()).toEqual(store.transactions());
      expect(reloaded.budgets()).toEqual(BACKUP_BUDGETS);
    });

    it('checks the rows again, like any saved data', () => {
      const store = TestBed.inject(BudgetStore);
      const bad = { ...row({ id: 'bad' }), amount: -1 };
      expect(store.restore([...BACKUP_ROWS, bad], [...BACKUP_BUDGETS, { category: 'Food', limit: 5 }])).toBe(true);
      expect(store.transactions().map((t) => t.id)).toEqual(['b2', 'b1']);
      expect(store.budgets()).toEqual(BACKUP_BUDGETS);
    });

    it.each([TX_KEY, BUDGET_KEY])(
      'still writes the other key when saving %s throws, returns false, and keeps the restored data in memory',
      (failingKey) => {
        const store = TestBed.inject(BudgetStore);
        const before = localStorage.getItem(failingKey);
        const real = Storage.prototype.setItem;
        const setItem = vi
          .spyOn(Storage.prototype, 'setItem')
          .mockImplementation(function (this: Storage, key: string, value: string) {
            if (key === failingKey) throw new DOMException('full', 'QuotaExceededError');
            real.call(this, key, value);
          });

        expect(store.restore(BACKUP_ROWS, BACKUP_BUDGETS)).toBe(false);

        expect(setItem.mock.calls.map(([key]) => key)).toEqual([TX_KEY, BUDGET_KEY]);
        expect(localStorage.getItem(failingKey)).toBe(before);
        if (failingKey === TX_KEY) expect(stored(BUDGET_KEY)).toEqual(BACKUP_BUDGETS);
        else expect(stored(TX_KEY)).toEqual(BACKUP_ROWS);
        expect(store.transactions().map((t) => t.id)).toEqual(['b2', 'b1']);
        expect(store.budgets()).toEqual(BACKUP_BUDGETS);
        expect(TestBed.inject(StorageService).problem()).toBe('unavailable');
      },
    );

    it('leaves pbp.ui (the dismissed banner) alone', () => {
      const store = TestBed.inject(BudgetStore);
      store.dismissSampleBanner();
      const ui = localStorage.getItem(UI_KEY);
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      const removeItem = vi.spyOn(Storage.prototype, 'removeItem');

      store.restore([row({ id: 'seed-0' })], BACKUP_BUDGETS);

      expect(setItem.mock.calls.map(([key]) => key)).not.toContain(UI_KEY);
      expect(removeItem).not.toHaveBeenCalled();
      expect(localStorage.getItem(UI_KEY)).toBe(ui);
      expect(store.sampleBannerDismissed()).toBe(true);
    });

    it('goes back to the current month', () => {
      const store = TestBed.inject(BudgetStore);
      store.prevMonth();
      expect(store.selectedMonth()).toBe('2026-11');
      store.restore(BACKUP_ROWS, BACKUP_BUDGETS);
      expect(store.selectedMonth()).toBe('2026-12');
      expect(store.isCurrentMonth()).toBe(true);
      expect(store.canGoPrev()).toBe(true);
    });

    it('reaches another tab, and a later change from another tab still applies', () => {
      localStorage.setItem(TX_KEY, '[]');
      const tabA = openTab();
      const tabB = openTab();

      tabA.restore(BACKUP_ROWS, BACKUP_BUDGETS);
      broadcast(TX_KEY);
      broadcast(BUDGET_KEY);
      expect(tabB.transactions().map((t) => t.id)).toEqual(['b2', 'b1']);
      expect(tabB.budgetFor('Food')).toBe(300);

      tabB.addTransaction(expense({ description: 'from B' }));
      broadcast(TX_KEY);
      tabB.setBudget('Food', 450);
      broadcast(BUDGET_KEY);
      expect(tabA.transactions().map((t) => t.description)).toContain('from B');
      expect(tabA.transactions()).toHaveLength(3);
      expect(tabA.budgetFor('Food')).toBe(450);
    });
  });

  describe('month navigation', () => {
    it('goes from 2026-01 back to 2025-12', () => {
      vi.setSystemTime(new Date(2026, 0, 15, 12, 0));
      const store = TestBed.inject(BudgetStore);
      expect(store.selectedMonth()).toBe('2026-01');
      store.prevMonth();
      expect(store.selectedMonth()).toBe('2025-12');
      expect(store.isCurrentMonth()).toBe(false);
    });

    it('stops at the oldest transaction month', () => {
      const store = TestBed.inject(BudgetStore);
      store.prevMonth();
      store.prevMonth();
      expect(store.selectedMonth()).toBe('2026-11');
      expect(store.canGoPrev()).toBe(false);
    });

    it('cannot go past the current month without later transactions', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.isCurrentMonth()).toBe(true);
      expect(store.canGoNext()).toBe(false);
      store.nextMonth();
      expect(store.selectedMonth()).toBe('2026-12');
    });

    it('can go forward to a future-dated transaction\'s month', () => {
      const store = TestBed.inject(BudgetStore);
      store.addTransaction(expense({ date: '2027-02-01' }));
      expect(store.canGoNext()).toBe(true);
      store.nextMonth();
      store.nextMonth();
      expect(store.selectedMonth()).toBe('2027-02');
      expect(store.canGoNext()).toBe(false);
      expect(store.monthExpense()).toBe(10);
    });

    it('goToCurrentMonth returns to today\'s month', () => {
      const store = TestBed.inject(BudgetStore);
      store.prevMonth();
      store.goToCurrentMonth();
      expect(store.selectedMonth()).toBe('2026-12');
      expect(store.isCurrentMonth()).toBe(true);
    });

    it('cannot go back with no transactions at all', () => {
      localStorage.setItem(TX_KEY, '[]');
      const store = TestBed.inject(BudgetStore);
      expect(store.canGoPrev()).toBe(false);
      expect(store.canGoNext()).toBe(false);
    });
  });

  describe('following today', () => {
    beforeEach(() => vi.setSystemTime(new Date(2026, 10, 30, 23, 30)));

    it('moves to the new month when the clock passes midnight on the 1st', () => {
      const store = TestBed.inject(BudgetStore);
      expect(store.selectedMonth()).toBe('2026-11');
      vi.setSystemTime(new Date(2026, 11, 1, 9, 0));
      store.refreshToday();
      expect(store.selectedMonth()).toBe('2026-12');
      expect(store.currentMonth()).toBe('2026-12');
      expect(store.isCurrentMonth()).toBe(true);
    });

    it('does not jump while the user is browsing another month', () => {
      const store = TestBed.inject(BudgetStore);
      store.prevMonth();
      expect(store.selectedMonth()).toBe('2026-10');
      vi.setSystemTime(new Date(2026, 11, 1, 9, 0));
      store.refreshToday();
      expect(store.selectedMonth()).toBe('2026-10');
      expect(store.currentMonth()).toBe('2026-12');
      store.goToCurrentMonth();
      expect(store.selectedMonth()).toBe('2026-12');
    });

    it('re-checks the date when the window gets focus', () => {
      const store = TestBed.inject(BudgetStore);
      vi.setSystemTime(new Date(2026, 11, 1, 9, 0));
      win().dispatchEvent(new Event('focus'));
      expect(store.selectedMonth()).toBe('2026-12');
    });

    it('re-checks the date when the tab becomes visible, not when it is hidden', () => {
      const doc = TestBed.inject(DOCUMENT);
      let state: DocumentVisibilityState = 'hidden';
      vi.spyOn(doc, 'visibilityState', 'get').mockImplementation(() => state);
      const store = TestBed.inject(BudgetStore);
      vi.setSystemTime(new Date(2026, 11, 1, 9, 0));

      doc.dispatchEvent(new Event('visibilitychange'));
      expect(store.selectedMonth()).toBe('2026-11');

      state = 'visible';
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(store.selectedMonth()).toBe('2026-12');
    });

    it('re-checks the date just after local midnight with a timer, and cleans it up', () => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(new Date(2026, 10, 30, 23, 30));
      // Saved data, so loading writes nothing (jsdom's setItem queues a timer of its own).
      localStorage.setItem(TX_KEY, JSON.stringify([row({ date: '2026-11-02' })]));
      localStorage.setItem(BUDGET_KEY, '[]');
      TestBed.inject(EnvironmentInjector);
      const base = vi.getTimerCount();
      const store = openTab();
      expect(vi.getTimerCount()).toBe(base + 1);

      vi.advanceTimersByTime(29 * 60 * 1000);
      expect(store.selectedMonth()).toBe('2026-11');
      vi.advanceTimersByTime(2 * 60 * 1000);
      expect(store.selectedMonth()).toBe('2026-12');

      // Armed again for the next midnight; destroying the store clears it.
      const armed = vi.getTimerCount();
      expect(armed).toBeGreaterThan(0);
      injectors.pop()!.destroy();
      expect(vi.getTimerCount()).toBe(armed - 1);
      store.refreshToday();
      expect(vi.getTimerCount()).toBe(armed - 1);
    });

    it('stops listening once destroyed', () => {
      const store = openTab();
      injectors.pop()!.destroy();
      vi.setSystemTime(new Date(2026, 11, 1, 9, 0));
      win().dispatchEvent(new Event('focus'));
      expect(store.selectedMonth()).toBe('2026-11');
    });
  });
});
