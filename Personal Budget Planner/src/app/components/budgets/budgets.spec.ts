import { ComponentFixture, TestBed } from '@angular/core/testing';
import { EXPENSE_CATEGORIES } from '../../models/category';
import { Transaction } from '../../models/transaction';
import { BUDGET_KEY, BudgetStore, TX_KEY } from '../../services/budget-store';
import { Budgets } from './budgets';

// Local constructor, so the same assertions hold in every time zone.
const DEC_3_NOON = new Date(2026, 11, 3, 12, 0);

function tx(over: Partial<Transaction>): Transaction {
  return {
    id: 'x',
    type: 'expense',
    amount: 10,
    category: 'Food',
    description: '',
    date: '2026-12-02',
    ...over,
  };
}

async function render(): Promise<{
  fixture: ComponentFixture<Budgets>;
  el: HTMLElement;
  store: BudgetStore;
}> {
  const fixture = TestBed.createComponent(Budgets);
  // Works with and without zone.js (zoneless fixtures auto-detect already).
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, store: TestBed.inject(BudgetStore) };
}

const text = (node: Element | null | undefined): string =>
  (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

/** Text without the aria-hidden parts, roughly what a screen reader reads. */
function spokenText(node: Element | null | undefined): string {
  if (!node) return '';
  const copy = node.cloneNode(true) as Element;
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  return text(copy);
}

function button(el: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? text(b)) === name,
  );
}

/** Summary figure by its label, e.g. 'Remaining'. */
function summary(el: HTMLElement, label: string): string {
  const item = [...el.querySelectorAll('.summary-item')].find(
    (i) => text(i.querySelector('span')) === label,
  );
  if (!item) throw new Error(`No summary item '${label}'`);
  return text(item.querySelector('strong'));
}

const limitInputs = (el: HTMLElement): HTMLInputElement[] => [
  ...el.querySelectorAll<HTMLInputElement>('.limit-input input'),
];
const rowNames = (el: HTMLElement): string[] =>
  [...el.querySelectorAll('.cat-name')].map((n) => spokenText(n));

function row(el: HTMLElement, name: string): Element {
  const found = [...el.querySelectorAll('.budget-row')].find(
    (r) => spokenText(r.querySelector('.cat-name')) === name,
  );
  if (!found) throw new Error(`No row '${name}'`);
  return found;
}

/** Types into a number input the way a browser does: set the value, fire 'input'. */
async function type(
  fixture: ComponentFixture<unknown>,
  input: HTMLInputElement,
  value: string,
): Promise<void> {
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await fixture.whenStable();
}

describe('Budgets', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('says limits apply to every month and has the month switcher in the page head', async () => {
    const { el } = await render();
    expect(text(el.querySelector('.page-head p'))).toBe('Limits apply to every month');
    expect(el.querySelector('.page-head app-month-switcher')).not.toBeNull();
    expect(text(el.querySelector('[aria-live]'))).toBe('December 2026');
  });

  it('gives the 8 limit inputs distinct names', async () => {
    const { el } = await render();
    const labels = limitInputs(el).map((i) => i.getAttribute('aria-label'));
    expect(labels).toHaveLength(8);
    expect(new Set(labels).size).toBe(8);
    expect(labels).toEqual(EXPENSE_CATEGORIES.map((c) => `${c.name} monthly limit`));
  });

  it('summarises the seed month against the limits', async () => {
    const { el } = await render();
    expect(summary(el, 'Total budget')).toBe('$2,920.00');
    expect(summary(el, 'Spent in December')).toBe('$2,283.90');
    expect(summary(el, 'Remaining')).toBe('$636.10');
    expect(el.querySelector('.unbudgeted')).toBeNull();
    expect(el.querySelector('.bar.big .bar-fill')!.classList).not.toContain('over');
  });

  it('keeps spending in categories with no limit out of Remaining and lists it as "Unbudgeted"', async () => {
    const { fixture, el, store } = await render();
    store.addTransaction({
      type: 'expense',
      amount: 900,
      category: 'Other',
      description: 'Laptop repair',
      date: '2026-12-02',
    });
    await fixture.whenStable();

    expect(text(el.querySelector('.unbudgeted'))).toContain('Unbudgeted: $900.00');
    expect(summary(el, 'Spent in December')).toBe('$2,283.90');
    expect(summary(el, 'Remaining')).toBe('$636.10');
    expect(el.querySelector('.bar.big .bar-fill')!.classList).not.toContain('over');
    expect(text(row(el, 'Other').querySelector('.no-limit'))).toBe('No limit set · $900.00 spent');
  });

  it('shows the selected month after "Previous month", with that month\'s spending', async () => {
    const { fixture, el } = await render();
    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(text(el.querySelector('[aria-live]'))).toBe('November 2026');
    expect(summary(el, 'Total budget')).toBe('$2,920.00'); // limits are the same every month
    expect(summary(el, 'Spent in November')).toBe('$2,250.90');
    expect(summary(el, 'Remaining')).toBe('$669.10');
    expect(text(row(el, 'Shopping').querySelector('.budget-row-foot'))).toBe(
      '$84.99 spent 42% · $115.01 left',
    );
  });

  it('keeps the rows in category order while a limit is typed, even when that row goes over', async () => {
    const { fixture, el, store } = await render();
    const order = EXPENSE_CATEGORIES.map((c) => c.name);
    expect(rowNames(el)).toEqual(order);

    const food = limitInputs(el)[1];
    expect(food.getAttribute('aria-label')).toBe('Food monthly limit');
    food.focus();
    for (const value of ['5', '50', '5000', '5']) {
      await type(fixture, food, value);
      expect(rowNames(el)).toEqual(order);
      // Same element, so focus and the caret stay put.
      expect(limitInputs(el)[1]).toBe(food);
      expect(document.activeElement).toBe(food);
    }
    expect(store.budgetFor('Food')).toBe(5);
    expect(store.budgetProgress()[0].category).toBe('Food'); // the store's order did change
    const foot = row(el, 'Food').querySelector('.budget-row-foot')!;
    expect(text(foot)).toContain('$377.42 over');
    expect(foot.querySelector('.amount-expense')).not.toBeNull();
  });

  it('treats spending equal to the limit, to the cent, as not over', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', category: 'Transport', amount: 18.03, date: '2026-12-01' }),
        tx({ id: 'b', category: 'Transport', amount: 49.99, date: '2026-12-02' }),
        tx({ id: 'c', category: 'Transport', amount: 31.98, date: '2026-12-03' }),
      ]),
    );
    const { fixture, el } = await render();
    await type(fixture, limitInputs(el)[2], '100');
    const transport = row(el, 'Transport');
    expect(text(transport.querySelector('.budget-row-foot'))).toBe(
      '$100.00 spent 100% · $0.00 left',
    );
    expect(transport.querySelector('.bar-fill.over')).toBeNull();
  });

  it('clears a limit when the input is emptied', async () => {
    const { fixture, el, store } = await render();
    await type(fixture, limitInputs(el)[0], '');
    expect(store.budgetFor('Housing')).toBe(0);
    expect(text(row(el, 'Housing').querySelector('.no-limit'))).toBe(
      'No limit set · $1,450.00 spent',
    );
    expect(summary(el, 'Total budget')).toBe('$1,420.00');
    expect(text(el.querySelector('.unbudgeted'))).toContain('Unbudgeted: $1,450.00');
  });

  it('writes a negative Remaining with U+2212, like the rows', async () => {
    const { fixture, el, store } = await render();
    store.addTransaction({ type: 'expense', amount: 1000, category: 'Housing', description: '', date: '2026-12-02' });
    await fixture.whenStable();
    expect(summary(el, 'Remaining')).toBe('\u2212$363.90');
  });

  it('refuses a limit of $1,000,000,000 or more (1e307 included) with an error, and keeps the old one', async () => {
    const { fixture, el, store } = await render();
    const housing = limitInputs(el)[0];
    const saved = localStorage.getItem(BUDGET_KEY);
    const before = store.budgetFor('Housing');

    for (const value of ['1e307', '1000000000']) {
      await type(fixture, housing, value);
      expect(store.budgetFor('Housing')).toBe(before);
      expect(localStorage.getItem(BUDGET_KEY)).toBe(saved);
      expect(summary(el, 'Total budget')).toBe('$2,920.00');
      const error = row(el, 'Housing').querySelector('.limit-error')!;
      expect(error.getAttribute('role')).toBe('alert');
      expect(text(error)).toBe('Enter a limit under $1,000,000,000.');
      expect(housing.getAttribute('aria-invalid')).toBe('true');
      expect(housing.getAttribute('aria-describedby')).toBe(error.id);
    }
    // Only that row shows the error.
    expect(el.querySelectorAll('.limit-error')).toHaveLength(1);

    await type(fixture, housing, '999999999.99');
    expect(store.budgetFor('Housing')).toBe(999999999.99);
    expect(el.querySelector('.limit-error')).toBeNull();
    expect(housing.hasAttribute('aria-invalid')).toBe(false);
  });

  it('hides the decorative icons and currency marks from assistive tech', async () => {
    const { el } = await render();
    for (const r of el.querySelectorAll('.budget-row')) {
      expect(r.querySelector('.cat-icon')!.getAttribute('aria-hidden')).toBe('true');
      expect(r.querySelector('.currency-sign')!.getAttribute('aria-hidden')).toBe('true');
      expect(r.querySelector('.per-month')!.getAttribute('aria-hidden')).toBe('true');
    }
  });
});
