import { CurrencyPipe, DatePipe, DecimalPipe } from '@angular/common';
import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { categoryIcon } from '../../models/category';
import { MinusSignPipe } from '../../pipes/minus-sign';
import { BudgetStore } from '../../services/budget-store';
import { monthDate } from '../../utils/dates';
import { fromCents, toCents } from '../../utils/money';
import { DonutChart, DonutDatum } from '../donut-chart/donut-chart';
import { MonthSwitcher } from '../month-switcher/month-switcher';

/** How many rows the activity panel shows. */
const ACTIVITY_ROWS = 6;

@Component({
  selector: 'app-dashboard',
  imports: [
    CurrencyPipe,
    DatePipe,
    DecimalPipe,
    MinusSignPipe,
    RouterLink,
    DonutChart,
    MonthSwitcher,
  ],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.scss',
})
export class Dashboard {
  protected readonly store = inject(BudgetStore);
  protected readonly categoryIcon = categoryIcon;

  /** Local 1st of the selected month, for DatePipe labels. */
  protected readonly monthLabel = computed(() => monthDate(this.store.selectedMonth()));

  protected readonly donutData = computed<DonutDatum[]>(() =>
    this.store
      .spendingByCategory()
      .map((s) => ({ label: s.category, value: s.amount, color: s.color })),
  );

  /** Category breakdown with each slice's share of the month's spending. */
  protected readonly legend = computed(() => {
    const total = this.store.monthExpense();
    return this.store.spendingByCategory().map((s) => ({
      ...s,
      percent: total > 0 ? (s.amount / total) * 100 : 0,
    }));
  });

  /** The four fullest budgets, with how far over the limit each one is. */
  protected readonly topBudgets = computed(() =>
    this.store
      .budgetProgress()
      .slice(0, 4)
      .map((b) => ({ ...b, overBy: fromCents(toCents(b.spent) - toCents(b.limit)) })),
  );

  /** Newest entries of all time on the current month; that month's entries otherwise. */
  protected readonly recent = computed(() =>
    (this.store.isCurrentMonth()
      ? this.store.transactions()
      : this.store.monthTransactions()
    ).slice(0, ACTIVITY_ROWS),
  );

  /** Whole-percent savings rate, or null when the month has no income. */
  protected readonly savingsRate = computed<number | null>(() => {
    const income = this.store.monthIncome();
    if (income <= 0) return null;
    const rate = Math.round((this.store.monthNet() / income) * 100);
    return rate === 0 ? 0 : rate; // never '-0%'
  });
}
