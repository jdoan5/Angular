import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Transaction } from '../../models/transaction';
import { BudgetStore, TX_KEY } from '../../services/budget-store';
import { MonthSwitcher } from './month-switcher';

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
  fixture: ComponentFixture<MonthSwitcher>;
  el: HTMLElement;
  store: BudgetStore;
}> {
  const fixture = TestBed.createComponent(MonthSwitcher);
  // Works with and without zone.js (zoneless fixtures auto-detect already).
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, store: TestBed.inject(BudgetStore) };
}

function button(el: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name,
  );
}

function label(el: HTMLElement): string {
  return el.querySelector('[aria-live]')?.textContent?.trim() ?? '';
}

describe('MonthSwitcher', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
  });

  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
  });

  it('shows the current month in a polite live region, with named arrows and no "This month" button', async () => {
    const { el } = await render();
    const live = el.querySelector('[aria-live]')!;
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(label(el)).toBe('December 2026');

    const prev = button(el, 'Previous month')!;
    const next = button(el, 'Next month')!;
    expect(prev.type).toBe('button');
    expect(prev.hasAttribute('aria-disabled')).toBe(false); // the sample data has November
    expect(next.getAttribute('aria-disabled')).toBe('true'); // nothing after this month
    expect(button(el, 'This month')).toBeUndefined();
    // The arrow glyphs are decorative; the aria-labels name the buttons.
    expect(prev.querySelector('[aria-hidden="true"]')?.textContent).toBe('‹');
  });

  it('steps back a month, then stops at the oldest month with data', async () => {
    const { fixture, el, store } = await render();

    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(label(el)).toBe('November 2026');
    expect(store.selectedMonth()).toBe('2026-11');
    expect(button(el, 'Next month')!.hasAttribute('aria-disabled')).toBe(false);
    expect(button(el, 'Previous month')!.getAttribute('aria-disabled')).toBe('true');
    expect(button(el, 'This month')).toBeDefined();

    // A further click on the unavailable arrow does nothing.
    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(label(el)).toBe('November 2026');
  });

  it('keeps focus on an arrow that becomes unavailable, instead of dropping it to <body>', async () => {
    const { fixture, el } = await render();
    button(el, 'Previous month')!.click();
    await fixture.whenStable();

    const next = button(el, 'Next month')!;
    next.focus();
    next.click();
    await fixture.whenStable();
    expect(label(el)).toBe('December 2026');
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(next.disabled).toBe(false);
    expect(document.activeElement).toBe(next);
  });

  it('"This month" returns to today\'s month, hides itself and moves focus to "Previous month"', async () => {
    const { fixture, el, store } = await render();
    button(el, 'Previous month')!.click();
    await fixture.whenStable();

    const thisMonth = button(el, 'This month')!;
    thisMonth.focus();
    thisMonth.click();
    await fixture.whenStable();

    expect(label(el)).toBe('December 2026');
    expect(store.isCurrentMonth()).toBe(true);
    expect(button(el, 'This month')).toBeUndefined();
    expect(document.activeElement).toBe(button(el, 'Previous month'));
  });

  it('follows the store, so a month change made elsewhere shows here too', async () => {
    const { fixture, el, store } = await render();
    store.prevMonth();
    await fixture.whenStable();
    expect(label(el)).toBe('November 2026');
    store.goToCurrentMonth();
    await fixture.whenStable();
    expect(label(el)).toBe('December 2026');
  });

  it('crosses the year boundary going back from January', async () => {
    vi.setSystemTime(new Date(2027, 0, 5, 9, 0));
    localStorage.setItem(
      TX_KEY,
      JSON.stringify([tx({ id: 'a', date: '2027-01-02' }), tx({ id: 'b', date: '2026-12-20' })]),
    );
    const { fixture, el } = await render();
    expect(label(el)).toBe('January 2027');
    button(el, 'Previous month')!.click();
    await fixture.whenStable();
    expect(label(el)).toBe('December 2026');
  });

  it('marks both arrows unavailable when there are no transactions', async () => {
    localStorage.setItem(TX_KEY, '[]');
    const { el } = await render();
    expect(button(el, 'Previous month')!.getAttribute('aria-disabled')).toBe('true');
    expect(button(el, 'Next month')!.getAttribute('aria-disabled')).toBe('true');
  });
});
