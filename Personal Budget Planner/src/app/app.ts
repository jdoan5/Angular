import { CurrencyPipe, DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Backup } from './components/backup/backup';
import { MinusSignPipe } from './pipes/minus-sign';
import { BudgetStore } from './services/budget-store';
import { StorageProblem, StorageService } from './services/storage';

export const START_FRESH_CONFIRM =
  'Start fresh?\n\nThis removes all transactions, including any you added yourself. Your budget limits are kept.';

const STORAGE_MESSAGES: Record<Exclude<StorageProblem, 'none'>, string> = {
  unavailable:
    "Changes can't be saved in this browser right now, so anything you add or edit may be gone after a reload. " +
    'Private browsing, blocked site data or full storage can cause this.',
  recovered:
    "Some saved data couldn't be read, so it was set aside and the app started with what it could read. " +
    "A copy is kept in this browser's storage under a key ending in .corrupt.",
};

/** The path of a router URL, without its query string or fragment. */
function pathOf(url: string): string {
  return url.split(/[?#]/, 1)[0];
}

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, CurrencyPipe, MinusSignPipe, Backup],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected readonly store = inject(BudgetStore);
  private readonly storage = inject(StorageService);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly main = viewChild.required<ElementRef<HTMLElement>>('main');

  /** The storage problem whose notice the user closed (for this session only). */
  private readonly dismissedProblem = signal<StorageProblem | null>(null);

  protected readonly showSampleBanner = computed(
    () => this.store.hasSampleData() && !this.store.sampleBannerDismissed(),
  );

  protected readonly storageMessage = computed(() => {
    const problem = this.storage.problem();
    if (problem === 'none' || problem === this.dismissedProblem()) return null;
    return STORAGE_MESSAGES[problem];
  });

  constructor() {
    // After each route change (not the first page load), move focus to the new
    // page's heading so keyboard and screen reader users start at the top of
    // it. Query-only changes, such as dropping ?add=1, keep focus where it is.
    let lastPath: string | null = null;
    inject(Router)
      .events.pipe(takeUntilDestroyed())
      .subscribe((event) => {
        if (!(event instanceof NavigationEnd)) return;
        const path = pathOf(event.urlAfterRedirects);
        const previous = lastPath;
        lastPath = path;
        if (previous === null || previous === path) return;
        afterNextRender(() => this.focusPageHeading(true), { injector: this.injector });
      });
  }

  protected startFresh(): void {
    const confirmed = this.doc.defaultView?.confirm(START_FRESH_CONFIRM) ?? false;
    if (!confirmed) return;
    this.store.resetAll();
    this.focusHeadingAfterRender();
  }

  protected dismissSampleBanner(): void {
    this.store.dismissSampleBanner();
    this.focusHeadingAfterRender();
  }

  protected dismissStorageNotice(): void {
    this.dismissedProblem.set(this.storage.problem());
    this.focusHeadingAfterRender();
  }

  /** The notice that held focus is about to disappear; land on the page heading instead of <body>. */
  private focusHeadingAfterRender(): void {
    afterNextRender(() => this.focusPageHeading(false), { injector: this.injector });
  }

  /**
   * Focuses the routed page's <h1>, making it focusable first. With
   * `respectPageFocus`, leaves focus alone when the new page already placed it
   * (for example an open dialog or an autofocused field).
   */
  private focusPageHeading(respectPageFocus: boolean): void {
    const main = this.main().nativeElement;
    const heading = main.querySelector<HTMLElement>('h1');
    if (!heading) return;
    if (respectPageFocus) {
      const active = this.doc.activeElement;
      if (active && active !== this.doc.body && main.contains(active)) return;
      if (main.querySelector('dialog[open]')) return;
    }
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus();
  }
}
