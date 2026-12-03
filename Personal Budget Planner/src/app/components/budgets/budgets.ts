import { CurrencyPipe, DatePipe, DecimalPipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { EXPENSE_CATEGORIES } from '../../models/category';
import { MinusSignPipe } from '../../pipes/minus-sign';
import { BudgetProgress, BudgetStore } from '../../services/budget-store';
import { monthDate } from '../../utils/dates';
import { fromCents, toCents } from '../../utils/money';
import { MonthSwitcher } from '../month-switcher/month-switcher';

interface BudgetRow {
  name: string;
  color: string;
  icon: string;
  limit: number;
  spent: number;
  ratio: number;
  percent: number;
  over: boolean;
  /** Dollars left under the limit, or over it when `over` is true. */
  gap: number;
}

@Component({
  selector: 'app-budgets',
  imports: [CurrencyPipe, DatePipe, DecimalPipe, FormsModule, MinusSignPipe, MonthSwitcher],
  templateUrl: './budgets.html',
  styleUrl: './budgets.scss',
})
export class Budgets {
  protected readonly store = inject(BudgetStore);

  /** Local 1st of the selected month, for DatePipe labels. */
  protected readonly monthLabel = computed(() => monthDate(this.store.selectedMonth()));

  /**
   * One row per expense category, always in EXPENSE_CATEGORIES order so typing a
   * limit never moves the row being edited. The figures come from the store's
   * budgetProgress (categories with a limit) or its month spending (the rest).
   */
  protected readonly rows = computed<BudgetRow[]>(() => {
    const progress = new Map<string, BudgetProgress>(
      this.store.budgetProgress().map((p) => [p.category, p]),
    );
    const spent = new Map(this.store.spendingByCategory().map((s) => [s.category, s.amount]));
    return EXPENSE_CATEGORIES.map((c) => {
      const p = progress.get(c.name);
      if (!p) {
        return {
          name: c.name,
          color: c.color,
          icon: c.icon,
          limit: 0,
          spent: spent.get(c.name) ?? 0,
          ratio: 0,
          percent: 0,
          over: false,
          gap: 0,
        };
      }
      return {
        name: c.name,
        color: p.color,
        icon: c.icon,
        limit: p.limit,
        spent: p.spent,
        ratio: p.ratio,
        percent: p.percent,
        over: p.over,
        gap: fromCents(Math.abs(toCents(p.limit) - toCents(p.spent))),
      };
    });
  });

  protected readonly totalBudget = this.store.totalBudget;
  /** Spending in categories that have a limit, so it compares like with like. */
  protected readonly budgetedSpent = this.store.budgetedSpent;
  protected readonly unbudgetedSpent = this.store.unbudgetedSpent;

  protected readonly remaining = computed(() =>
    fromCents(toCents(this.totalBudget()) - toCents(this.budgetedSpent())),
  );

  protected readonly overall = computed(() => {
    const limit = toCents(this.totalBudget());
    const used = toCents(this.budgetedSpent());
    return { ratio: limit > 0 ? Math.min(used / limit, 1) : 0, over: limit > 0 && used > limit };
  });

  /** Categories whose last typed limit was refused (too large); each shows an error. */
  protected readonly refusedLimits = signal<ReadonlySet<string>>(new Set());

  protected setLimit(category: string, value: number | null): void {
    const saved = this.store.setBudget(category, Math.max(0, value ?? 0));
    const next = new Set(this.refusedLimits());
    if (saved) next.delete(category);
    else next.add(category);
    this.refusedLimits.set(next);
  }
}
