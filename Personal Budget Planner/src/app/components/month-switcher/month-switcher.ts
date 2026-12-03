import { DatePipe } from '@angular/common';
import { Component, computed, ElementRef, inject, viewChild } from '@angular/core';
import { BudgetStore } from '../../services/budget-store';
import { monthDate } from '../../utils/dates';

/**
 * '‹ December 2026 ›' control for the selected month, shared by the Dashboard
 * and Budgets pages. The month lives in BudgetStore, so both pages stay in step.
 *
 * The arrows use aria-disabled rather than the disabled attribute: a native
 * disabled button drops keyboard focus to <body> the moment it is pressed for
 * the last time (for example 'Next month' on reaching the current month).
 */
@Component({
  selector: 'app-month-switcher',
  imports: [DatePipe],
  templateUrl: './month-switcher.html',
  styleUrl: './month-switcher.scss',
})
export class MonthSwitcher {
  protected readonly store = inject(BudgetStore);

  /** Local 1st of the selected month, for DatePipe. */
  protected readonly month = computed(() => monthDate(this.store.selectedMonth()));

  private readonly prevButton = viewChild.required<ElementRef<HTMLButtonElement>>('prevButton');

  protected prev(): void {
    this.store.prevMonth();
  }

  protected next(): void {
    this.store.nextMonth();
  }

  protected thisMonth(): void {
    this.store.goToCurrentMonth();
    // The 'This month' button disappears on the next render; keep focus in the switcher.
    this.prevButton().nativeElement.focus();
  }
}
