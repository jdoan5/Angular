import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { categoriesFor, otherCategory } from '../../models/category';
import { Transaction, TransactionType } from '../../models/transaction';
import { isISODate, localISODate } from '../../utils/dates';
import { fromCents, MAX_CENTS, toCents } from '../../utils/money';

interface FormState {
  type: TransactionType;
  amount: number | null;
  category: string;
  description: string;
  date: string;
}

interface FormErrors {
  amount: string | null;
  date: string | null;
}

/** Dates must fall in these years, which catches typos such as 0026 or 2206. */
const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

function toFormState(t: Transaction | null): FormState {
  if (!t) {
    return { type: 'expense', amount: null, category: 'Housing', description: '', date: localISODate() };
  }
  return { type: t.type, amount: t.amount, category: t.category, description: t.description, date: t.date };
}

/** Whole cents for a typed amount, or null when it isn't a usable number. */
function amountCents(value: number | null): number | null {
  const n = typeof value === 'number' ? value : NaN;
  return Number.isFinite(n) ? toCents(n) : null;
}

/** True when a valid `yyyy-mm-dd` date is in MIN_YEAR…MAX_YEAR. */
function inYearRange(date: string): boolean {
  const year = Number(date.slice(0, 4));
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

/**
 * Modal form for adding or editing one transaction.
 *
 * Rendered as a native <dialog> opened with showModal(), so the browser moves
 * focus into it, makes the page behind it inert and turns Escape into a
 * `cancel` event. The parent removes it (via @if) when `closed` or `save`
 * fires, and is responsible for moving focus back to the button that opened it.
 */
@Component({
  selector: 'app-transaction-form',
  imports: [FormsModule],
  templateUrl: './transaction-form.html',
  styleUrl: './transaction-form.scss',
})
export class TransactionForm {
  /** Existing transaction to edit, or `null` to add a new one. */
  readonly editing = input<Transaction | null>(null);
  /**
   * The transaction being edited was deleted (in another tab). The form says
   * so and its submit button saves the values as a new transaction.
   */
  readonly deletedElsewhere = input(false);

  readonly save = output<Omit<Transaction, 'id'>>();
  /** The user dismissed the form (Close, Cancel, Escape or a backdrop click). */
  readonly closed = output<void>();

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly amountInput = viewChild.required<ElementRef<HTMLInputElement>>('amountInput');

  /** Form values; starts from `editing()` and resets if it changes. */
  protected readonly form = linkedSignal<FormState>(() => toFormState(this.editing()));

  /** True after a submit with errors; errors stay visible (and update) from then on. */
  protected readonly showErrors = signal(false);

  protected readonly categoryOptions = computed(() => categoriesFor(this.form().type));

  /** The saved category when it isn't in the list for its type (kept so editing doesn't change it). */
  protected readonly unknownCategory = computed(() => {
    const { category } = this.form();
    return this.categoryOptions().some((c) => c.name === category) ? null : category;
  });

  protected readonly isEdit = computed(() => this.editing() !== null);

  protected readonly errors = computed<FormErrors>(() => {
    const f = this.form();
    const cents = amountCents(f.amount);
    let amount: string | null = null;
    if (cents === null || cents <= 0) amount = 'Enter an amount greater than $0.';
    else if (cents >= MAX_CENTS) amount = 'Enter an amount under $1,000,000,000.';
    let date: string | null = null;
    if (!isISODate(f.date)) date = 'Choose a date.';
    else if (!inYearRange(f.date)) date = `Choose a date from ${MIN_YEAR} to ${MAX_YEAR}.`;
    return { amount, date };
  });

  /** Set by a mousedown on the backdrop; a click closes the form only if it also started there. */
  private pressedOnBackdrop = false;
  private finished = false;

  constructor() {
    afterNextRender(() => {
      const dialog = this.dialog().nativeElement;
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
      // showModal() honours `autofocus`; this covers browsers (and jsdom) that don't.
      this.amountInput().nativeElement.focus();
    });
  }

  protected setType(type: TransactionType): void {
    this.form.update((f) => {
      if (f.type === type) return f;
      // Keep a category both types share ('Other'); otherwise use the new
      // type's 'Other' rather than silently picking a budgeted category.
      const keep = categoriesFor(type).some((c) => c.name === f.category);
      return { ...f, type, category: keep ? f.category : otherCategory(type).name };
    });
  }

  protected patch<K extends keyof FormState>(key: K, value: FormState[K]): void {
    this.form.update((f) => ({ ...f, [key]: value }));
  }

  protected submit(): void {
    const errors = this.errors();
    if (errors.amount || errors.date) {
      this.showErrors.set(true);
      return;
    }
    const f = this.form();
    this.save.emit({
      type: f.type,
      amount: fromCents(amountCents(f.amount)!),
      category: f.category,
      description: f.description.trim(),
      date: f.date,
    });
  }

  protected close(): void {
    if (this.finished) return;
    this.finished = true;
    this.closed.emit();
  }

  /** Escape: keep the dialog open until the parent removes it. */
  protected onCancel(event: Event): void {
    event.preventDefault();
    this.close();
  }

  protected onMouseDown(event: MouseEvent): void {
    this.pressedOnBackdrop = this.isBackdrop(event);
  }

  protected onClick(event: MouseEvent): void {
    const pressed = this.pressedOnBackdrop;
    this.pressedOnBackdrop = false;
    if (pressed && this.isBackdrop(event)) this.close();
  }

  /**
   * A modal dialog's backdrop reports the dialog itself as the event target.
   * The point must also be outside the dialog's box, so a press on its border
   * or scrollbar doesn't count.
   */
  private isBackdrop(event: MouseEvent): boolean {
    const dialog = this.dialog().nativeElement;
    if (event.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  }
}
