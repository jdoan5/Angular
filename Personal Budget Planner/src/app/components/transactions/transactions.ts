import { CurrencyPipe, DatePipe, formatCurrency, formatDate } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  LOCALE_ID,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
  viewChildren,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { categoryIcon } from '../../models/category';
import { Transaction } from '../../models/transaction';
import { BudgetStore } from '../../services/budget-store';
import { fromCents, toCents } from '../../utils/money';
import { TransactionForm } from '../transaction-form/transaction-form';

type Filter = 'all' | 'income' | 'expense';

interface Row {
  tx: Transaction;
  icon: string;
  /**
   * Description (or category), date and signed amount, e.g. "Rent, Dec 1,
   * −$1,450.00". Names the row's buttons. Rows that would share a name get
   * "(1 of 2)" and so on.
   */
  name: string;
}

/** True when `t` passes the type filter and the (trimmed, lower-case) search. */
function matches(
  t: Pick<Transaction, 'type' | 'description' | 'category'>,
  type: Filter,
  query: string,
): boolean {
  if (type !== 'all' && t.type !== type) return false;
  return !query || `${t.description} ${t.category}`.toLowerCase().includes(query);
}

@Component({
  selector: 'app-transactions',
  imports: [CurrencyPipe, DatePipe, FormsModule, TransactionForm],
  templateUrl: './transactions.html',
  styleUrl: './transactions.scss',
})
export class Transactions {
  protected readonly store = inject(BudgetStore);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly locale = inject(LOCALE_ID);

  private readonly addButton = viewChild.required<ElementRef<HTMLButtonElement>>('addButton');
  private readonly searchInput = viewChild.required<ElementRef<HTMLInputElement>>('searchInput');
  private readonly deleteButtons = viewChildren<ElementRef<HTMLButtonElement>>('deleteButton');

  protected readonly filters: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'income', label: 'Income' },
    { value: 'expense', label: 'Expenses' },
  ];

  protected readonly filter = signal<Filter>('all');
  protected readonly search = signal('');
  protected readonly formOpen = signal(false);
  protected readonly editing = signal<Transaction | null>(null);
  /** The row being edited was deleted in another tab; the next save adds it as new. */
  protected readonly editingDeleted = signal(false);

  /** The button that opened the form; focus goes back to it when the form closes. */
  private opener: HTMLElement | null = null;

  private readonly query = computed(() => this.search().trim().toLowerCase());

  protected readonly filtered = computed(() => {
    const type = this.filter();
    const query = this.query();
    return this.store.transactions().filter((t) => matches(t, type, query));
  });

  protected readonly rows = computed<Row[]>(() => {
    const year = this.store.currentMonth().slice(0, 4);
    const names = this.filtered().map((t) => {
      // The year is only added for other years, so "Rent, Dec 1" stays short
      // but last December's rent still gets a different name.
      const date = formatDate(t.date, t.date.startsWith(year) ? 'MMM d' : 'MMM d, y', this.locale);
      const amount = formatCurrency(t.amount, this.locale, '$', 'USD');
      return `${t.description || t.category}, ${date}, ${t.type === 'income' ? '+' : '−'}${amount}`;
    });
    const total = new Map<string, number>();
    for (const name of names) total.set(name, (total.get(name) ?? 0) + 1);
    const seen = new Map<string, number>();
    return this.filtered().map((t, i) => {
      let name = names[i];
      const count = total.get(name)!;
      if (count > 1) {
        const n = (seen.get(name) ?? 0) + 1;
        seen.set(name, n);
        name += ` (${n} of ${count})`;
      }
      return { tx: t, icon: categoryIcon(t.category, t.type), name };
    });
  });

  /**
   * Net of the shown rows over all time (summed in cents), split into a sign
   * and a size so a negative net uses the same "−" as the rows.
   */
  protected readonly net = computed(() => {
    const cents = this.filtered().reduce((sum, t) => sum + (t.type === 'income' ? 1 : -1) * toCents(t.amount), 0);
    return { sign: cents < 0 ? '−' : '', amount: fromCents(Math.abs(cents)) };
  });

  /** Read out by the role="status" region when the number of shown rows changes. */
  protected readonly countMessage = computed(() => {
    const n = this.filtered().length;
    return `${n} ${n === 1 ? 'transaction' : 'transactions'} shown`;
  });

  /** Second line of the "No transactions match" state. */
  protected readonly noMatchMessage = computed(() => {
    const query = this.search().trim();
    const type = this.filter();
    if (type === 'all') return `Nothing found for “${query}”.`;
    return query ? `No ${type} transactions found for “${query}”.` : `No ${type} transactions yet.`;
  });

  constructor() {
    // /transactions?add=1 (the dashboard's Add button) opens the form.
    this.route.queryParamMap.pipe(takeUntilDestroyed()).subscribe((params) => {
      if (params.has('add') && !this.formOpen()) this.openAdd();
    });
  }

  protected setFilter(f: Filter): void {
    this.filter.set(f);
  }

  protected clearFilters(): void {
    this.filter.set('all');
    this.search.set('');
    // The Clear filters button goes away with the empty state.
    this.focusAfterRender(() => this.searchInput().nativeElement);
  }

  protected openAdd(event?: Event): void {
    this.opener = (event?.currentTarget as HTMLElement | null | undefined) ?? null;
    this.editing.set(null);
    this.editingDeleted.set(false);
    this.formOpen.set(true);
  }

  protected openEdit(t: Transaction, event: Event): void {
    this.opener = event.currentTarget as HTMLElement | null;
    this.editing.set(t);
    this.editingDeleted.set(false);
    this.formOpen.set(true);
  }

  protected closeForm(): void {
    this.formOpen.set(false);
    this.editing.set(null);
    this.editingDeleted.set(false);
    this.clearAddParam();
    // The dialog is destroyed while open, so the browser doesn't restore focus.
    const opener = this.opener;
    this.opener = null;
    this.focusAfterRender(() => (opener?.isConnected ? opener : this.addButton().nativeElement));
  }

  /**
   * Saves the form. If the row being edited was deleted in another tab, the
   * form stays open and offers to save it as a new row instead. If the
   * filters would hide the saved row, they are cleared so it shows.
   */
  protected onSave(data: Omit<Transaction, 'id'>): void {
    const current = this.editing();
    if (current && !this.editingDeleted()) {
      if (!this.store.updateTransaction(current.id, data)) {
        if (!this.store.transactions().some((t) => t.id === current.id)) this.editingDeleted.set(true);
        return;
      }
    } else if (!this.store.addTransaction(data)) {
      return;
    }
    if (!matches(data, this.filter(), this.query())) {
      this.filter.set('all');
      this.search.set('');
    }
    this.closeForm();
  }

  protected remove(t: Transaction, index: number): void {
    if (!confirm(`Delete "${t.description || t.category}"?`)) return;
    this.store.deleteTransaction(t.id);
    // Focus the Delete button now in the same place (the next row), or the
    // last row's if this was the last one, or Add when the list is empty.
    this.focusAfterRender(() => {
      const buttons = this.deleteButtons();
      return buttons.length
        ? buttons[Math.min(index, buttons.length - 1)].nativeElement
        : this.addButton().nativeElement;
    });
  }

  /** Drops ?add=1 without a history entry, so Back or a reload doesn't reopen the form. */
  private clearAddParam(): void {
    if (!this.route.snapshot.queryParamMap.has('add')) return;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { add: null },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private focusAfterRender(target: () => HTMLElement): void {
    afterNextRender({ write: () => target().focus() }, { injector: this.injector });
  }
}
