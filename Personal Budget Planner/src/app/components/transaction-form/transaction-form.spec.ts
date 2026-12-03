import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Transaction } from '../../models/transaction';
import { TransactionForm } from './transaction-form';

// Times are built with local constructors so every assertion holds in any
// time zone. Only Date is faked: faking every timer stalls whenStable().

type Saved = Omit<Transaction, 'id'>;

const GIFT: Transaction = {
  id: 'g1',
  type: 'income',
  amount: 75,
  category: 'Gift',
  description: 'Birthday',
  date: '2026-11-20',
};

/** jsdom 28 has an empty HTMLDialogElement; give it the two methods the form uses. */
function stubDialog() {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  const close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
  Object.defineProperty(proto, 'showModal', { value: showModal, configurable: true, writable: true });
  Object.defineProperty(proto, 'close', { value: close, configurable: true, writable: true });
  return {
    showModal,
    restore: () => {
      delete proto['showModal'];
      delete proto['close'];
    },
  };
}

interface Harness {
  fixture: ComponentFixture<TransactionForm>;
  el: HTMLElement;
  saved: Saved[];
  closed: number[];
}

async function render(editing: Transaction | null = null): Promise<Harness> {
  const fixture = TestBed.createComponent(TransactionForm);
  // Zoneless already auto-detects; with zone.js this turns it on.
  fixture.autoDetectChanges();
  fixture.componentRef.setInput('editing', editing);
  const saved: Saved[] = [];
  const closed: number[] = [];
  fixture.componentInstance.save.subscribe((v) => saved.push(v));
  fixture.componentInstance.closed.subscribe(() => closed.push(1));
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, saved, closed };
}

function q<T extends Element = HTMLElement>(el: HTMLElement, selector: string): T {
  const found = el.querySelector<T>(selector);
  if (!found) throw new Error(`No element for ${selector}`);
  return found;
}

function buttonByText(el: HTMLElement, text: string): HTMLButtonElement {
  const found = [...el.querySelectorAll('button')].find((b) => b.textContent?.trim().endsWith(text));
  if (!found) throw new Error(`No button "${text}"`);
  return found;
}

async function type(h: Harness, selector: string, value: string): Promise<void> {
  const input = q<HTMLInputElement>(h.el, selector);
  input.value = value;
  input.dispatchEvent(new Event('input'));
  await h.fixture.whenStable();
}

async function submit(h: Harness): Promise<void> {
  q<HTMLFormElement>(h.el, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
  await h.fixture.whenStable();
}

describe('TransactionForm', () => {
  let dialog: ReturnType<typeof stubDialog>;

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0));
    dialog = stubDialog();
  });

  afterEach(() => {
    dialog.restore();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  describe('default date', () => {
    it('is the local date at 20:30 on Nov 30 (not the UTC date)', async () => {
      vi.setSystemTime(new Date(2026, 10, 30, 20, 30));
      const h = await render();
      expect(q<HTMLInputElement>(h.el, '#date').value).toBe('2026-11-30');
    });

    it('is the local date at 08:30 on Dec 1', async () => {
      vi.setSystemTime(new Date(2026, 11, 1, 8, 30));
      const h = await render();
      expect(q<HTMLInputElement>(h.el, '#date').value).toBe('2026-12-01');
    });
  });

  describe('dialog', () => {
    it('opens as a modal after render, named by its heading, with focus in Amount', async () => {
      const h = await render();
      const dlg = q<HTMLDialogElement>(h.el, 'dialog');
      expect(dialog.showModal).toHaveBeenCalledTimes(1);
      expect(dialog.showModal.mock.contexts[0]).toBe(dlg);
      expect(dlg.hasAttribute('open')).toBe(true);
      expect(dlg.getAttribute('aria-labelledby')).toBe('txf-title');
      expect(q(h.el, '#txf-title').textContent?.trim()).toBe('Add transaction');
      expect(document.activeElement).toBe(q(h.el, '#amount'));
    });

    it('still opens (with the open attribute) where showModal is missing', async () => {
      dialog.restore();
      const h = await render();
      expect(q(h.el, 'dialog').hasAttribute('open')).toBe(true);
      expect(document.activeElement).toBe(q(h.el, '#amount'));
    });

    it('turns Escape (the cancel event) into one closed event and keeps the dialog open itself', async () => {
      const h = await render();
      const cancel = new Event('cancel', { cancelable: true });
      q(h.el, 'dialog').dispatchEvent(cancel);
      expect(cancel.defaultPrevented).toBe(true);
      expect(h.closed).toHaveLength(1);
      // A later native close (e.g. the browser skipping cancel) doesn't emit twice.
      q(h.el, 'dialog').dispatchEvent(new Event('close'));
      expect(h.closed).toHaveLength(1);
    });

    it('emits closed when the browser closes the dialog without a cancel event', async () => {
      const h = await render();
      q(h.el, 'dialog').dispatchEvent(new Event('close'));
      expect(h.closed).toHaveLength(1);
    });

    it('emits closed from the Close and Cancel buttons', async () => {
      const a = await render();
      q<HTMLButtonElement>(a.el, 'button[aria-label="Close"]').click();
      expect(a.closed).toHaveLength(1);

      const b = await render();
      buttonByText(b.el, 'Cancel').click();
      expect(b.closed).toHaveLength(1);
    });

    it('closes on a backdrop click only when the press also started on the backdrop', async () => {
      const h = await render();
      const dlg = q(h.el, 'dialog');
      const outside = { bubbles: true, clientX: 5, clientY: 5 };

      // Press inside a field, release over the backdrop: keep the form.
      q(h.el, '#description').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      dlg.dispatchEvent(new MouseEvent('click', outside));
      expect(h.closed).toHaveLength(0);

      // Clicks inside the dialog never close it.
      dlg.dispatchEvent(new MouseEvent('mousedown', outside));
      q(h.el, '#description').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(h.closed).toHaveLength(0);

      // Press and release on the backdrop.
      dlg.dispatchEvent(new MouseEvent('mousedown', outside));
      dlg.dispatchEvent(new MouseEvent('click', outside));
      expect(h.closed).toHaveLength(1);
    });

    it('ignores a press on the dialog itself inside its box (border or scrollbar)', async () => {
      const h = await render();
      const dlg = q(h.el, 'dialog');
      vi.spyOn(dlg, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 400, 500));
      const inBox = { bubbles: true, clientX: 410, clientY: 300 };
      dlg.dispatchEvent(new MouseEvent('mousedown', inBox));
      dlg.dispatchEvent(new MouseEvent('click', inBox));
      expect(h.closed).toHaveLength(0);
    });
  });

  describe('type toggle', () => {
    it('is a labelled group whose buttons report aria-pressed', async () => {
      const h = await render();
      const group = q(h.el, '.toggle');
      expect(group.getAttribute('role')).toBe('group');
      expect(group.getAttribute('aria-label')).toBe('Transaction type');

      const expense = buttonByText(h.el, 'Expense');
      const income = buttonByText(h.el, 'Income');
      expect(expense.getAttribute('aria-pressed')).toBe('true');
      expect(income.getAttribute('aria-pressed')).toBe('false');
      expect(expense.querySelector('.check')).not.toBeNull();

      income.click();
      await h.fixture.whenStable();
      expect(expense.getAttribute('aria-pressed')).toBe('false');
      expect(income.getAttribute('aria-pressed')).toBe('true');
      // The active cue is a check mark, not only a colour.
      expect(income.querySelector('.check')?.getAttribute('aria-hidden')).toBe('true');
      expect(expense.querySelector('.check')).toBeNull();
    });

    it("switching an income 'Gift' to Expense selects 'Other', not a budgeted category", async () => {
      const h = await render(GIFT);
      expect(q<HTMLSelectElement>(h.el, '#category').value).toBe('Gift');
      buttonByText(h.el, 'Expense').click();
      await h.fixture.whenStable();
      expect(q<HTMLSelectElement>(h.el, '#category').value).toBe('Other');

      await submit(h);
      expect(h.saved).toEqual([
        { type: 'expense', amount: 75, category: 'Other', description: 'Birthday', date: '2026-11-20' },
      ]);
    });

    it('keeps the category when the new type has it too', async () => {
      const h = await render({ ...GIFT, category: 'Other' });
      buttonByText(h.el, 'Expense').click();
      await h.fixture.whenStable();
      expect(q<HTMLSelectElement>(h.el, '#category').value).toBe('Other');
    });
  });

  describe('category list', () => {
    it('puts the name first in every option, so type-ahead and screen readers start with it', async () => {
      const h = await render();
      const labels = [...h.el.querySelectorAll('#category option')].map((o) => o.textContent?.trim() ?? '');
      expect(labels[0]).toBe('Housing 🏠');
      expect(labels.every((l) => /^[A-Z]/.test(l))).toBe(true);
    });

    it('keeps a saved category that is not in the list', async () => {
      const h = await render({ ...GIFT, category: 'Pets' });
      expect(q<HTMLSelectElement>(h.el, '#category').value).toBe('Pets');
      await submit(h);
      expect(h.saved[0].category).toBe('Pets');
    });
  });

  describe('validation', () => {
    it('keeps Save enabled; an invalid submit shows role=alert text and marks the field', async () => {
      const h = await render();
      const save = buttonByText(h.el, 'Add transaction');
      expect(save.disabled).toBe(false);
      expect(h.el.querySelector('[role="alert"]')).toBeNull();
      expect(q(h.el, '#amount').getAttribute('aria-invalid')).toBeNull();
      expect(q(h.el, '#amount').hasAttribute('required')).toBe(true);
      expect(q(h.el, '#date').hasAttribute('required')).toBe(true);

      await submit(h);

      expect(h.saved).toEqual([]);
      const alert = q(h.el, '#amount-error');
      expect(alert.getAttribute('role')).toBe('alert');
      expect(alert.textContent?.trim()).toBe('Enter an amount greater than $0.');
      const amount = q(h.el, '#amount');
      expect(amount.getAttribute('aria-invalid')).toBe('true');
      expect(amount.getAttribute('aria-describedby')).toBe('amount-error');

      // Fixing the value clears the message.
      await type(h, '#amount', '12');
      expect(h.el.querySelector('#amount-error')).toBeNull();
      expect(amount.getAttribute('aria-invalid')).toBeNull();
    });

    it('reports a missing date', async () => {
      const h = await render();
      await type(h, '#amount', '5');
      await type(h, '#date', '');
      await submit(h);
      expect(h.saved).toEqual([]);
      expect(q(h.el, '#date-error').textContent?.trim()).toBe('Choose a date.');
      expect(q(h.el, '#date').getAttribute('aria-describedby')).toBe('date-error');
    });

    it.each([
      ['0', 'Enter an amount greater than $0.'],
      ['-4', 'Enter an amount greater than $0.'],
      ['0.004', 'Enter an amount greater than $0.'],
      ['1000000000', 'Enter an amount under $1,000,000,000.'],
      ['1e309', 'Enter an amount greater than $0.'],
    ])('rejects %s', async (value, message) => {
      const h = await render();
      await type(h, '#amount', value);
      await submit(h);
      expect(h.saved).toEqual([]);
      expect(q(h.el, '[role="alert"]').textContent?.trim()).toBe(message);
    });

    // A two-digit year typed into a date field becomes year 0026, which would
    // file the entry 2,000 years back.
    it.each(['0026-12-03', '1899-12-31', '2101-01-01'])('rejects the date %s as out of range', async (value) => {
      const h = await render();
      await type(h, '#amount', '12');
      await type(h, '#date', value);
      await submit(h);
      expect(h.saved).toEqual([]);
      expect(q(h.el, '#date-error').textContent?.trim()).toBe('Choose a date from 1900 to 2100.');
      expect(q(h.el, '#date').getAttribute('aria-invalid')).toBe('true');
    });

    it.each(['1900-01-01', '2100-12-31'])('accepts the date %s', async (value) => {
      const h = await render();
      await type(h, '#amount', '12');
      await type(h, '#date', value);
      await submit(h);
      expect(h.saved.map((t) => t.date)).toEqual([value]);
    });
  });

  describe('saving', () => {
    it('rounds the amount to cents: 10.005 is saved as 10.01', async () => {
      const h = await render();
      await type(h, '#amount', '10.005');
      await type(h, '#description', '  Lunch  ');
      await submit(h);
      expect(h.saved).toEqual([
        { type: 'expense', amount: 10.01, category: 'Housing', description: 'Lunch', date: '2026-12-03' },
      ]);
    });

    it('accepts 999,999,999.99', async () => {
      const h = await render();
      await type(h, '#amount', '999999999.99');
      await submit(h);
      expect(h.saved[0].amount).toBe(999999999.99);
    });

    it('starts from the transaction being edited', async () => {
      const h = await render(GIFT);
      expect(q(h.el, '#txf-title').textContent?.trim()).toBe('Edit transaction');
      expect(q<HTMLInputElement>(h.el, '#amount').value).toBe('75');
      expect(q<HTMLInputElement>(h.el, '#date').value).toBe('2026-11-20');
      await submit(h);
      const { id: _id, ...rest } = GIFT;
      expect(h.saved).toEqual([rest]);
    });

    it('says when the transaction was deleted elsewhere and offers Save as new, keeping what was typed', async () => {
      const h = await render(GIFT);
      expect(h.el.querySelector('.form-alert')).toBeNull();
      await type(h, '#description', 'Birthday card');
      h.fixture.componentRef.setInput('deletedElsewhere', true);
      await h.fixture.whenStable();

      const alert = q(h.el, '.form-alert');
      expect(alert.getAttribute('role')).toBe('alert');
      expect(alert.textContent?.trim()).toBe(
        'This transaction was deleted in another tab. Choose Save as new to keep it, or Cancel.',
      );
      expect(q<HTMLInputElement>(h.el, '#description').value).toBe('Birthday card');
      expect(buttonByText(h.el, 'Save as new').type).toBe('submit');
      await submit(h);
      expect(h.saved.map((t) => t.description)).toEqual(['Birthday card']);
    });

    it('follows a change to the editing input', async () => {
      const h = await render(GIFT);
      h.fixture.componentRef.setInput('editing', { ...GIFT, amount: 20, description: 'Card' });
      await h.fixture.whenStable();
      expect(q<HTMLInputElement>(h.el, '#amount').value).toBe('20');
      expect(q<HTMLInputElement>(h.el, '#description').value).toBe('Card');
    });
  });
});
