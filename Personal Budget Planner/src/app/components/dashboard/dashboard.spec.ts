import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Transaction } from '../../models/transaction';
import { BudgetStore, TX_KEY } from '../../services/budget-store';
import { Dashboard } from './dashboard';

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
  fixture: ComponentFixture<Dashboard>;
  el: HTMLElement;
  store: BudgetStore;
}> {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(Dashboard);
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

/** Label, value and footer of the stat card whose label is `label`. */
function stat(el: HTMLElement, label: string): { value: string; foot: string; card: Element } {
  const card = [...el.querySelectorAll('.stat')].find(
    (c) => text(c.querySelector('.stat-label')) === label,
  );
  if (!card) throw new Error(`No stat card '${label}'`);
  return {
    value: text(card.querySelector('.stat-value')),
    foot: text(card.querySelector('.stat-foot')),
    card,
  };
}

/** The panel whose h2 starts with `heading`. */
function panel(el: HTMLElement, heading: string): Element {
  const found = [...el.querySelectorAll('.panel')].find((p) =>
    text(p.querySelector('h2')).startsWith(heading),
  );
  if (!found) throw new Error(`No panel '${heading}'`);
  return found;
}

const activityDescriptions = (el: HTMLElement): string[] =>
  [...el.querySelectorAll('.tx-list .tx-desc')].map((d) => text(d));

describe('Dashboard', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('puts the month switcher under the heading instead of a subtitle', async () => {
    const { el } = await render();
    expect(el.querySelector('.page-head app-month-switcher')).not.toBeNull();
    expect(el.querySelector('.page-head p')).toBeNull();
    expect(text(el.querySelector('[aria-live]'))).toBe('December 2026');
  });

  it('"Previous month" shows November\'s seed figures and month names; "This month" returns', async () => {
    const { fixture, el } = await render();
    expect(stat(el, 'Income').value).toBe('$4,950.00');
    expect(stat(el, 'Income').foot).toBe('December');
    expect(stat(el, 'Expenses').foot).toBe('December');

    button(el, 'Previous month')!.click();
    await fixture.whenStable();

    expect(text(el.querySelector('[aria-live]'))).toBe('November 2026');
    expect(stat(el, 'Income').value).toBe('$4,800.00'); // 4,200 salary + 600 freelance
    expect(stat(el, 'Income').foot).toBe('November');
    expect(stat(el, 'Expenses').value).toBe('$2,250.90');
    expect(stat(el, 'Expenses').foot).toBe('November');
    expect(stat(el, 'Net').value).toBe('$2,549.10');
    expect(stat(el, 'Net').foot).toBe('53% savings rate');
    expect(text(panel(el, 'Spending by category').querySelector('.panel-head .muted'))).toBe(
      'November 2026',
    );

    button(el, 'This month')!.click();
    await fixture.whenStable();
    expect(text(el.querySelector('[aria-live]'))).toBe('December 2026');
    expect(stat(el, 'Income').value).toBe('$4,950.00');
    expect(button(el, 'This month')).toBeUndefined();
  });

  it('labels the month result "Net", with a green savings badge only when the rate is above zero', async () => {
    const { el } = await render();
    expect([...el.querySelectorAll('.stat-label')].map(text)).toEqual([
      'All-time net',
      'Income',
      'Expenses',
      'Net',
    ]);
    // Same name as the header figure; the footer doesn't repeat it.
    expect(stat(el, 'All-time net').value).toBe('$5,215.20');
    expect(stat(el, 'All-time net').foot).toBe('All months');
    const badge = stat(el, 'Net').card.querySelector('.badge')!;
    expect(text(badge)).toBe('54% savings rate');
    expect(badge.classList).toContain('good');
    expect(badge.classList).not.toContain('bad');
  });

  it('shows "No income yet", not a green 0%, for a month with spending and no income', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([tx({ id: 'a', amount: 500, date: '2026-12-02' })]),
    );
    const { el } = await render();
    const net = stat(el, 'Net');
    expect(net.value).toBe('−$500.00');
    expect(net.foot).toBe('No income yet');
    expect(net.card.querySelector('.badge.good')).toBeNull();
    expect(net.card.querySelector('.badge.bad')).toBeNull();
    expect(el.querySelector('.badge.good')).toBeNull();
  });

  it('uses the negative style when spending is more than income', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', type: 'income', category: 'Salary', amount: 100 }),
        tx({ id: 'b', amount: 300 }),
      ]),
    );
    const { el } = await render();
    const badge = stat(el, 'Net').card.querySelector('.badge')!;
    expect(text(badge)).toBe('−200% savings rate');
    expect(badge.classList).toContain('bad');
    expect(badge.classList).not.toContain('good');
  });

  it('writes every negative figure with the rows\' minus sign (U+2212), never a hyphen', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', type: 'income', category: 'Salary', amount: 100 }),
        tx({ id: 'b', amount: 2130 }),
      ]),
    );
    const { el } = await render();
    expect(stat(el, 'All-time net').value).toBe('\u2212$2,030.00');
    expect(stat(el, 'Net').value).toBe('\u2212$2,030.00');
    expect(text(stat(el, 'Net').card.querySelector('.badge'))).toBe('\u22122,030% savings rate');
    expect(text(el.querySelector('.tx-list .tx-amt.amount-expense'))).toBe('\u2212$2,130.00');
    expect(text(el.querySelector('.stat-grid'))).not.toMatch(/-[$\d]/);
  });

  it('shows a neutral 0% when income and spending are equal', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', type: 'income', category: 'Salary', amount: 250 }),
        tx({ id: 'b', amount: 250 }),
      ]),
    );
    const { el } = await render();
    const badge = stat(el, 'Net').card.querySelector('.badge')!;
    expect(text(badge)).toBe('0% savings rate');
    expect(badge.classList).not.toContain('good');
    expect(badge.classList).not.toContain('bad');
  });

  it("lists the newest entries of all time on the current month, and only that month's entries otherwise", async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'oct', description: 'October lunch', date: '2026-10-15' }),
        tx({ id: 'nov', description: 'November lunch', date: '2026-11-10' }),
      ]),
    );
    const { fixture, el } = await render();

    // Nothing in December yet, but recent activity still shows the latest entries.
    expect(text(panel(el, 'Recent activity').querySelector('h2'))).toBe('Recent activity');
    expect(activityDescriptions(el)).toEqual(['November lunch', 'October lunch']);
    expect(text(panel(el, 'Spending by category').querySelector('.empty'))).toBe(
      'No spending recorded this month yet.',
    );

    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(text(panel(el, 'Activity in').querySelector('h2'))).toBe('Activity in November 2026');
    expect(activityDescriptions(el)).toEqual(['November lunch']);

    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(activityDescriptions(el)).toEqual(['October lunch']);
  });

  it('says which month is empty when browsing a month with no entries', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'oct', date: '2026-10-15' }),
        tx({ id: 'dec', date: '2026-12-01' }),
      ]),
    );
    const { fixture, el } = await render();
    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(text(panel(el, 'Activity in').querySelector('.empty'))).toBe(
      'No transactions in November 2026.',
    );
    expect(text(panel(el, 'Spending by category').querySelector('.empty'))).toBe(
      'No spending recorded in November 2026.',
    );
  });

  it('caps the activity list at six rows, newest first', async () => {
    const { el, store } = await render();
    const rows = activityDescriptions(el);
    expect(rows).toHaveLength(6);
    expect(rows).toEqual(
      store
        .transactions()
        .slice(0, 6)
        .map((t) => t.description),
    );
  });

  it('writes "Over by $X" on over-budget rows, so over budget is not shown by colour alone', async () => {
    const { fixture, el, store } = await render();
    expect(el.querySelector('.over-note')).toBeNull();

    store.setBudget('Health', 40); // the seed has a $45 gym membership
    await fixture.whenStable();

    const rows = [...el.querySelectorAll('.budget-list li')];
    const health = rows.find((li) => spokenText(li.querySelector('.budget-name')) === 'Health')!;
    expect(health).toBeDefined();
    expect(text(health.querySelector('.over-note'))).toBe('Over by $5.00');
    expect(health.querySelector('.budget-figures')!.classList).toContain('over');
    expect(rows.filter((li) => li.querySelector('.over-note'))).toHaveLength(1);
  });

  it('does not call a category over budget when spending equals the limit to the cent', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', category: 'Transport', amount: 18.03, date: '2026-12-01' }),
        tx({ id: 'b', category: 'Transport', amount: 49.99, date: '2026-12-02' }),
        tx({ id: 'c', category: 'Transport', amount: 31.98, date: '2026-12-03' }),
      ]),
    );
    const { fixture, el, store } = await render();
    store.setBudget('Transport', 100);
    await fixture.whenStable();
    expect(el.querySelector('.over-note')).toBeNull();
    expect(el.querySelector('.budget-figures.over')).toBeNull();
  });

  it('hides decorative emoji from assistive tech and shows the income "Other" icon', async () => {
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([
        tx({ id: 'a', type: 'income', category: 'Other', description: 'Refund', amount: 20 }),
        tx({ id: 'b', category: 'Other', description: 'Misc', amount: 5 }),
      ]),
    );
    const { el } = await render();
    const icons = [...el.querySelectorAll('.tx-icon')];
    expect(icons.length).toBe(2);
    expect(icons.every((i) => i.getAttribute('aria-hidden') === 'true')).toBe(true);
    const byDesc = (d: string) =>
      text(
        [...el.querySelectorAll('.tx-row')]
          .find((r) => text(r.querySelector('.tx-desc')) === d)!
          .querySelector('.tx-icon'),
      );
    expect(byDesc('Refund')).toBe('💰');
    expect(byDesc('Misc')).toBe('📦');

    // Legend and budget names: the emoji is hidden, the name is read.
    expect(spokenText(el.querySelector('.legend-name'))).toBe('Other');
    const names = [...el.querySelectorAll('.budget-name')];
    expect(names.length).toBe(4);
    for (const name of names) {
      expect(name.querySelector('[aria-hidden="true"]')).not.toBeNull();
      expect(spokenText(name)).toMatch(/^[A-Z][a-z]+$/);
    }
  });

  it('hides the donut graphic from assistive tech; the legend carries the figures', async () => {
    const { el } = await render();
    const svg = el.querySelector('app-donut-chart svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('role')).toBeNull();
    expect(el.querySelectorAll('.legend li').length).toBe(7);
  });
});
