import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { BudgetStore, TX_KEY } from '../../services/budget-store';
import { Transactions } from './transactions';

// Seed data is created at local Dec 3 2026, 12:00 (local constructors, so the
// same rows exist in every time zone). Only Date is faked.

@Component({ template: '<h1>Dashboard</h1>' })
class DashboardStub {}

/** jsdom 28 has an empty HTMLDialogElement; give it the two methods the form uses. */
function stubDialog(): () => void {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const methods = {
    showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
    close(this: HTMLDialogElement) {
      this.removeAttribute('open');
    },
  };
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(proto, name, { value, configurable: true, writable: true });
  }
  return () => {
    delete proto['showModal'];
    delete proto['close'];
  };
}

interface Page {
  harness: RouterTestingHarness;
  el: HTMLElement;
  router: Router;
  location: Location;
  store: BudgetStore;
  stable: () => Promise<void>;
}

async function open(url = '/transactions'): Promise<Page> {
  TestBed.configureTestingModule({
    providers: [
      provideRouter([
        { path: 'transactions', component: Transactions },
        { path: 'dashboard', component: DashboardStub },
      ]),
      provideLocationMocks(),
    ],
  });
  const harness = await RouterTestingHarness.create();
  // Zoneless already auto-detects; with zone.js this turns it on.
  harness.fixture.autoDetectChanges();
  await harness.navigateByUrl(url);
  const page: Page = {
    harness,
    el: harness.fixture.nativeElement as HTMLElement,
    router: TestBed.inject(Router),
    location: TestBed.inject(Location),
    store: TestBed.inject(BudgetStore),
    stable: () => harness.fixture.whenStable(),
  };
  await page.stable();
  return page;
}

function q<T extends Element = HTMLElement>(root: ParentNode, selector: string): T {
  const found = root.querySelector<T>(selector);
  if (!found) throw new Error(`No element for ${selector}`);
  return found;
}

/** A button's name: aria-label, else its text without aria-hidden parts. */
function nameOf(el: Element): string {
  const label = el.getAttribute('aria-label');
  if (label !== null) return label;
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('[aria-hidden="true"]').forEach((e) => e.remove());
  return copy.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function button(root: ParentNode, name: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find((b) => nameOf(b) === name);
  if (!found) throw new Error(`No button named "${name}"`);
  return found;
}

function addButton(page: Page): HTMLButtonElement {
  return q<HTMLButtonElement>(page.el, '.page-head .btn-primary');
}

function rowNames(page: Page): string[] {
  return [...page.el.querySelectorAll('.tx-row .tx-desc')].map((e) => e.textContent?.trim() ?? '');
}

function deleteButtons(page: Page): HTMLButtonElement[] {
  return [...page.el.querySelectorAll<HTMLButtonElement>('.tx-row button.danger')];
}

async function type(page: Page, selector: string, value: string): Promise<void> {
  const input = q<HTMLInputElement>(page.el, selector);
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await page.stable();
}

async function submitForm(page: Page): Promise<void> {
  q<HTMLFormElement>(page.el, 'dialog form').dispatchEvent(new Event('submit', { cancelable: true }));
  await page.stable();
}

async function search(page: Page, text: string): Promise<void> {
  const input = q<HTMLInputElement>(page.el, 'input[type="search"]');
  input.value = text;
  input.dispatchEvent(new Event('input'));
  await page.stable();
}

describe('Transactions', () => {
  let restoreDialog: () => void;

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0));
    restoreDialog = stubDialog();
  });

  afterEach(() => {
    restoreDialog();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  describe('list', () => {
    it('is a list of rows whose buttons have unique names like "Edit Rent, Dec 1, −$1,450.00"', async () => {
      const page = await open();
      const list = q(page.el, 'ul.tx-table');
      expect(list.getAttribute('role')).toBe('list');
      expect(list.querySelectorAll(':scope > li.tx-row')).toHaveLength(22);

      const names = [...page.el.querySelectorAll('.tx-row button')].map((b) => b.getAttribute('aria-label'));
      expect(names).toHaveLength(44);
      expect(new Set(names).size).toBe(44);
      expect(names).toContain('Edit Rent, Dec 1, −$1,450.00');
      expect(names).toContain('Delete Rent, Nov 1, −$1,450.00');
      expect(names).toContain('Edit Monthly paycheck, Dec 1, +$4,200.00');
    });

    it('tells same-day rows apart by amount, then by position', async () => {
      const page = await open();
      page.store.resetAll();
      for (const amount of [4.5, 3, 3]) {
        page.store.addTransaction({ type: 'expense', amount, category: 'Food', description: 'Coffee', date: '2026-12-03' });
      }
      await page.stable();
      const names = deleteButtons(page).map((b) => b.getAttribute('aria-label'));
      expect(names).toEqual([
        'Delete Coffee, Dec 3, −$3.00 (1 of 2)',
        'Delete Coffee, Dec 3, −$3.00 (2 of 2)',
        'Delete Coffee, Dec 3, −$4.50',
      ]);
      expect(deleteButtons(page).map((b) => b.title)).toEqual(names);
    });

    it('adds the year to button names for rows from another year', async () => {
      const page = await open();
      page.store.addTransaction({ type: 'expense', amount: 1450, category: 'Housing', description: 'Rent', date: '2025-12-01' });
      await page.stable();
      expect(() => button(page.el, 'Edit Rent, Dec 1, 2025, −$1,450.00')).not.toThrow();
      expect(() => button(page.el, 'Edit Rent, Dec 1, −$1,450.00')).not.toThrow();
    });

    it('hides the decorative emoji and shows the income icon for income "Other"', async () => {
      const page = await open();
      page.store.addTransaction({ type: 'income', amount: 20, category: 'Other', description: 'Cashback', date: '2026-12-03' });
      await page.stable();
      const icons = [...page.el.querySelectorAll('.tx-icon')];
      expect(icons.every((i) => i.getAttribute('aria-hidden') === 'true')).toBe(true);
      expect(icons[0].textContent?.trim()).toBe('💰');
      expect(q(page.el, '.page-head .btn-primary span').getAttribute('aria-hidden')).toBe('true');
    });

    it('shows the count and the all-time net of the shown rows, with the rows\' minus sign', async () => {
      const page = await open();
      const summary = () => q(page.el, '.page-head p').textContent?.replace(/\s+/g, ' ').trim();
      expect(summary()).toBe('22 shown · net, all time: $5,215.20');

      button(page.el, 'Expenses').click();
      await page.stable();
      expect(summary()).toBe('18 shown · net, all time: −$4,534.80');
    });
  });

  describe('filters and search', () => {
    it('pills are a labelled group with aria-pressed and a check mark on the active one', async () => {
      const page = await open();
      const group = q(page.el, '.filters');
      expect(group.getAttribute('role')).toBe('group');
      expect(group.getAttribute('aria-label')).toBe('Filter by type');

      const pressed = () =>
        [...group.querySelectorAll('button')].map((b) => [nameOf(b), b.getAttribute('aria-pressed')]);
      expect(pressed()).toEqual([
        ['All', 'true'],
        ['Income', 'false'],
        ['Expenses', 'false'],
      ]);

      button(page.el, 'Income').click();
      await page.stable();
      expect(pressed()).toEqual([
        ['All', 'false'],
        ['Income', 'true'],
        ['Expenses', 'false'],
      ]);
      expect(group.querySelectorAll('.check')).toHaveLength(1);
      expect(button(page.el, 'Income').querySelector('.check')?.getAttribute('aria-hidden')).toBe('true');
    });

    it('labels the search box and puts only the count in a status region', async () => {
      const page = await open();
      expect(q(page.el, 'input[type="search"]').getAttribute('aria-label')).toBe('Search transactions');
      const status = q(page.el, '[role="status"]');
      expect(status.textContent?.trim()).toBe('22 transactions shown');

      await search(page, 'rent');
      expect(status.textContent?.trim()).toBe('2 transactions shown');
      await search(page, 'logo');
      expect(status.textContent?.trim()).toBe('1 transaction shown');
    });

    it('searching "zzz" shows "No transactions match" and Clear filters, which brings the rows back', async () => {
      const page = await open();
      button(page.el, 'Income').click();
      await search(page, 'zzz');

      expect(page.el.querySelector('.tx-row')).toBeNull();
      expect(q(page.el, '.empty-state h2').textContent?.trim()).toBe('No transactions match');
      expect(q(page.el, '.empty-state p').textContent?.trim()).toBe('No income transactions found for “zzz”.');
      expect(page.el.textContent).not.toContain('Add your first transaction');

      button(page.el, 'Clear filters').click();
      await page.stable();
      expect(page.el.querySelectorAll('.tx-row')).toHaveLength(22);
      expect(q<HTMLInputElement>(page.el, 'input[type="search"]').value).toBe('');
      expect(button(page.el, 'All').getAttribute('aria-pressed')).toBe('true');
      expect(document.activeElement).toBe(q(page.el, 'input[type="search"]'));
    });

    it('says which type is empty when only a filter is set', async () => {
      const page = await open();
      page.store.resetAll();
      page.store.addTransaction({ type: 'expense', amount: 4, category: 'Food', description: 'Tea', date: '2026-12-03' });
      await page.stable();
      button(page.el, 'Income').click();
      await page.stable();
      expect(q(page.el, '.empty-state h2').textContent?.trim()).toBe('No transactions match');
      expect(q(page.el, '.empty-state p').textContent?.trim()).toBe('No income transactions yet.');
      expect(q(page.el, '[role="status"]').textContent?.trim()).toBe('0 transactions shown');
    });

    it('shows the first-run empty state, with an h2, only when there are no transactions', async () => {
      const page = await open();
      page.store.resetAll();
      await page.stable();
      expect(q(page.el, '.empty-state h2').textContent?.trim()).toBe('No transactions yet');
      expect(q(page.el, '.empty-emoji').getAttribute('aria-hidden')).toBe('true');
      expect(q(page.el, '.empty-state .btn-primary span').getAttribute('aria-hidden')).toBe('true');
      expect(page.el.querySelector('h3')).toBeNull();
    });
  });

  describe('add and edit', () => {
    it('/transactions?add=1 opens the form; closing it leaves the URL /transactions and focuses Add', async () => {
      const page = await open('/dashboard');
      await page.harness.navigateByUrl('/transactions?add=1');
      await page.stable();
      expect(page.el.querySelector('dialog[open]')).not.toBeNull();

      button(page.el, 'Cancel').click();
      await page.stable();

      expect(page.el.querySelector('dialog')).toBeNull();
      expect(page.router.url).toBe('/transactions');
      expect(page.location.path()).toBe('/transactions');
      expect(document.activeElement).toBe(addButton(page));

      // The ?add=1 entry was replaced, so Back goes to the dashboard and doesn't reopen the form.
      page.location.back();
      await page.stable();
      expect(page.location.path()).toBe('/dashboard');
      expect(page.el.querySelector('dialog')).toBeNull();
    });

    it('saving from ?add=1 adds the row and clears the parameter', async () => {
      const page = await open('/transactions?add=1');
      const amount = q<HTMLInputElement>(page.el, '#amount');
      amount.value = '12.5';
      amount.dispatchEvent(new Event('input'));
      const description = q<HTMLInputElement>(page.el, '#description');
      description.value = 'Coffee beans';
      description.dispatchEvent(new Event('input'));
      await page.stable();
      q<HTMLFormElement>(page.el, 'dialog form').dispatchEvent(new Event('submit', { cancelable: true }));
      await page.stable();

      expect(page.el.querySelector('dialog')).toBeNull();
      expect(page.router.url).toBe('/transactions');
      expect(rowNames(page)[0]).toBe('Coffee beans');
      expect(page.store.transactions()[0]).toMatchObject({ amount: 12.5, date: '2026-12-03', type: 'expense' });
      expect(document.activeElement).toBe(addButton(page));
    });

    it('returns focus to the Edit button that opened the form', async () => {
      const page = await open();
      const edit = button(page.el, 'Edit Rent, Dec 1, −$1,450.00');
      edit.click();
      await page.stable();
      expect(q(page.el, '#txf-title').textContent?.trim()).toBe('Edit transaction');
      expect(document.activeElement).toBe(q(page.el, '#amount'));

      q(page.el, 'dialog').dispatchEvent(new Event('cancel', { cancelable: true }));
      await page.stable();
      expect(page.el.querySelector('dialog')).toBeNull();
      expect(document.activeElement).toBe(edit);
      expect(page.router.url).toBe('/transactions');
    });

    it('returns focus to the Edit button after saving changes', async () => {
      const page = await open();
      const edit = button(page.el, 'Edit Rent, Nov 1, −$1,450.00');
      edit.click();
      await page.stable();
      const amount = q<HTMLInputElement>(page.el, '#amount');
      amount.value = '1500';
      amount.dispatchEvent(new Event('input'));
      await page.stable();
      button(page.el, 'Save changes').click();
      await page.stable();

      expect(page.store.transactions().find((t) => t.id === 'seed-13')?.amount).toBe(1500);
      expect(document.activeElement).toBe(edit);
    });

    it('returns focus to the Add button that opened the form', async () => {
      const page = await open();
      addButton(page).click();
      await page.stable();
      expect(q(page.el, '#txf-title').textContent?.trim()).toBe('Add transaction');
      button(page.el, 'Close').click();
      await page.stable();
      expect(document.activeElement).toBe(addButton(page));
    });

    it('clears the filters when they would hide the saved row, so it shows', async () => {
      const page = await open();
      button(page.el, 'Income').click();
      await page.stable();
      const status = q(page.el, '[role="status"]');
      expect(status.textContent?.trim()).toBe('4 transactions shown');

      addButton(page).click();
      await page.stable();
      await type(page, '#amount', '4.5');
      await type(page, '#description', 'Coffee');
      await submitForm(page);

      expect(page.el.querySelector('dialog')).toBeNull();
      expect(rowNames(page)[0]).toBe('Coffee');
      expect(button(page.el, 'All').getAttribute('aria-pressed')).toBe('true');
      expect(status.textContent?.trim()).toBe('23 transactions shown');
      expect(document.activeElement).toBe(addButton(page));
    });

    it('keeps the filters when the saved row matches them', async () => {
      const page = await open();
      button(page.el, 'Expenses').click();
      await search(page, 'coffee');
      addButton(page).click();
      await page.stable();
      await type(page, '#amount', '4.5');
      await type(page, '#description', 'Coffee');
      await submitForm(page);

      expect(rowNames(page)).toEqual(['Coffee']);
      expect(button(page.el, 'Expenses').getAttribute('aria-pressed')).toBe('true');
      expect(q<HTMLInputElement>(page.el, 'input[type="search"]').value).toBe('coffee');
    });

    it('keeps the form open and offers Save as new when another tab deleted the row being edited', async () => {
      const page = await open();
      const rent = page.store.transactions().find((t) => t.description === 'Rent' && t.date === '2026-12-01')!;
      button(page.el, 'Edit Rent, Dec 1, −$1,450.00').click();
      await page.stable();

      // Another tab deletes the row; the browser tells this tab.
      const others = JSON.stringify(page.store.transactions().filter((t) => t.id !== rent.id));
      localStorage.setItem(TX_KEY, others);
      window.dispatchEvent(new StorageEvent('storage', { key: TX_KEY, newValue: others, storageArea: localStorage }));
      await page.stable();

      await type(page, '#description', 'Rent (December)');
      await submitForm(page);

      expect(page.el.querySelector('dialog[open]')).not.toBeNull();
      expect(q(page.el, 'dialog [role="alert"]').textContent?.trim()).toBe(
        'This transaction was deleted in another tab. Choose Save as new to keep it, or Cancel.',
      );
      expect(page.store.transactions()).toHaveLength(21);
      expect(q<HTMLInputElement>(page.el, '#description').value).toBe('Rent (December)');

      button(page.el, 'Save as new').click();
      await page.stable();

      expect(page.el.querySelector('dialog')).toBeNull();
      expect(page.store.transactions()).toHaveLength(22);
      const saved = page.store.transactions().find((t) => t.description === 'Rent (December)')!;
      expect(saved).toMatchObject({ type: 'expense', amount: 1450, category: 'Housing', date: '2026-12-01' });
      expect(saved.id).not.toBe(rent.id);
      // The Edit button that opened the form went with the row.
      expect(document.activeElement).toBe(addButton(page));
    });

    it('a later Edit after Save as new saves changes normally', async () => {
      const page = await open();
      const rent = page.store.transactions().find((t) => t.description === 'Rent' && t.date === '2026-12-01')!;
      button(page.el, 'Edit Rent, Dec 1, −$1,450.00').click();
      await page.stable();
      page.store.deleteTransaction(rent.id);
      await page.stable();
      await submitForm(page);
      button(page.el, 'Save as new').click();
      await page.stable();

      button(page.el, 'Edit Rent, Nov 1, −$1,450.00').click();
      await page.stable();
      expect(page.el.querySelector('dialog [role="alert"]')).toBeNull();
      expect(button(page.el, 'Save changes')).toBeTruthy();
    });

    it('falls back to the Add button when the opener is gone (the first-run Add)', async () => {
      const page = await open();
      page.store.resetAll();
      await page.stable();
      button(page.el.querySelector('.empty-state')!, 'Add transaction').click();
      await page.stable();
      const amount = q<HTMLInputElement>(page.el, '#amount');
      amount.value = '3';
      amount.dispatchEvent(new Event('input'));
      await page.stable();
      q<HTMLFormElement>(page.el, 'dialog form').dispatchEvent(new Event('submit', { cancelable: true }));
      await page.stable();

      expect(page.el.querySelector('.empty-state')).toBeNull();
      expect(document.activeElement).toBe(addButton(page));
    });
  });

  describe('delete', () => {
    it('moves focus to the next row\'s Delete button', async () => {
      vi.stubGlobal('confirm', vi.fn(() => true));
      const page = await open();
      const before = rowNames(page);
      const second = deleteButtons(page)[1];
      const thirdName = second.closest('li')!.nextElementSibling!.querySelector('button.danger')!.getAttribute('aria-label');

      second.click();
      await page.stable();

      expect(rowNames(page)).toEqual([before[0], ...before.slice(2)]);
      expect(document.activeElement).toBe(deleteButtons(page)[1]);
      expect(document.activeElement?.getAttribute('aria-label')).toBe(thirdName);
    });

    it('moves focus to the new last row when the last row is deleted', async () => {
      vi.stubGlobal('confirm', vi.fn(() => true));
      const page = await open();
      deleteButtons(page).at(-1)!.click();
      await page.stable();
      expect(deleteButtons(page)).toHaveLength(21);
      expect(document.activeElement).toBe(deleteButtons(page).at(-1));
    });

    it('moves focus to Add when the list becomes empty', async () => {
      vi.stubGlobal('confirm', vi.fn(() => true));
      const page = await open();
      await search(page, 'logo');
      deleteButtons(page)[0].click();
      await page.stable();
      expect(page.el.querySelector('.tx-row')).toBeNull();
      expect(document.activeElement).toBe(addButton(page));
    });

    it('does nothing when the confirm is declined', async () => {
      const confirm = vi.fn(() => false);
      vi.stubGlobal('confirm', confirm);
      const page = await open();
      deleteButtons(page)[0].click();
      await page.stable();
      expect(confirm).toHaveBeenCalledWith('Delete "Logo design"?');
      expect(deleteButtons(page)).toHaveLength(22);
    });
  });
});
