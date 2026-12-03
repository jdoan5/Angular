import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router, Routes } from '@angular/router';
import { App, START_FRESH_CONFIRM } from './app';
import { routes } from './app.routes';
import { BUDGET_KEY, BudgetStore, TX_KEY, UI_KEY } from './services/budget-store';
import { seedBudgets } from './services/seed';

// Stand-in pages keep these tests about the shell, independent of the real
// pages' templates. Each has an <h1>, like the real pages.
@Component({ template: '<section class="page"><h1>Stub page</h1></section>' })
class StubPage {}

@Component({
  template: '<section class="page"><h1>Dialog page</h1><dialog open><button>Inside</button></dialog></section>',
})
class DialogPage {}

const testRoutes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'dashboard' },
  { path: 'dashboard', component: StubPage },
  { path: 'transactions', component: StubPage },
  { path: 'budgets', component: StubPage },
  { path: 'dialog', component: DialogPage },
];

interface Shell {
  fixture: ComponentFixture<App>;
  el: HTMLElement;
  router: Router;
  store: BudgetStore;
}

/** Boots the shell the way a page load does: storage is read once, at construction. */
async function load(url = '/dashboard'): Promise<Shell> {
  TestBed.configureTestingModule({ imports: [App], providers: [provideRouter(testRoutes)] });
  const fixture = TestBed.createComponent(App);
  // Zoneless TestBed does this by default; with zone.js loaded it has to be asked for.
  fixture.autoDetectChanges();
  const router = TestBed.inject(Router);
  await router.navigateByUrl(url);
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, router, store: TestBed.inject(BudgetStore) };
}

function button(el: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

function navLink(el: HTMLElement, text: string): HTMLAnchorElement {
  return [...el.querySelectorAll<HTMLAnchorElement>('nav a')].find((a) => a.textContent?.trim() === text)!;
}

function sampleNotice(el: HTMLElement): Element | undefined {
  return [...el.querySelectorAll('.notice')].find((n) => n.textContent?.includes('sample data'));
}

describe('App shell', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('creates with the real routes', () => {
    TestBed.configureTestingModule({ imports: [App], providers: [provideRouter(routes)] });
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  describe('sample-data banner', () => {
    it('shows on first run with Start fresh and Dismiss', async () => {
      const { el, store } = await load();
      expect(store.hasSampleData()).toBe(true);
      expect(sampleNotice(el)?.textContent).toContain("You're looking at sample data.");
      expect(button(el, 'Start fresh')).toBeDefined();
      expect(button(el, 'Dismiss')?.getAttribute('aria-label')).toBe('Dismiss sample data notice');
    });

    it('Start fresh asks first, then removes every transaction and keeps the budget limits', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      const { fixture, el, store } = await load();
      expect(store.transactions().length).toBeGreaterThan(0);

      button(el, 'Start fresh')!.click();
      await fixture.whenStable();

      expect(confirmSpy).toHaveBeenCalledOnce();
      expect(confirmSpy).toHaveBeenCalledWith(START_FRESH_CONFIRM);
      expect(START_FRESH_CONFIRM).toContain('removes all transactions');
      expect(START_FRESH_CONFIRM).toContain('budget limits are kept');

      expect(store.transactions()).toEqual([]);
      expect(JSON.parse(localStorage.getItem(TX_KEY)!)).toEqual([]);
      expect(store.budgets()).toEqual(seedBudgets());
      expect(JSON.parse(localStorage.getItem(BUDGET_KEY)!)).toEqual(seedBudgets());
      expect(store.totalBudget()).toBe(2920);

      expect(sampleNotice(el)).toBeUndefined();
      expect(el.querySelector('.balance-value')?.textContent?.trim()).toBe('$0.00');
      // The focused button is gone; focus lands on the page heading, not <body>.
      expect(document.activeElement).toBe(el.querySelector('main h1'));
    });

    it('Start fresh changes nothing when the confirm is cancelled', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(false);
      const { fixture, el, store } = await load();
      const before = store.transactions();

      button(el, 'Start fresh')!.click();
      await fixture.whenStable();

      expect(store.transactions()).toEqual(before);
      expect(sampleNotice(el)).toBeDefined();
    });

    it('Dismiss hides the banner and it stays hidden after a reload', async () => {
      const { fixture, el, store } = await load();
      button(el, 'Dismiss')!.click();
      await fixture.whenStable();

      expect(sampleNotice(el)).toBeUndefined();
      expect(store.hasSampleData()).toBe(true);
      expect(JSON.parse(localStorage.getItem(UI_KEY)!)).toEqual({ sampleBannerDismissed: true });

      TestBed.resetTestingModule();
      const reloaded = await load();
      expect(sampleNotice(reloaded.el)).toBeUndefined();
    });

    it('does not show when the saved data has no sample rows', async () => {
      localStorage.setItem(TX_KEY, '[]');
      const { el } = await load();
      expect(el.querySelector('.notices')).toBeNull();
    });
  });

  describe('storage notice', () => {
    it("says saved data couldn't be read and was set aside", async () => {
      localStorage.setItem(TX_KEY, '[{"id":"cut-off');
      const { fixture, el } = await load();

      const alert = el.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Some saved data couldn't be read, so it was set aside");
      expect(localStorage.getItem(TX_KEY + '.corrupt')).toBe('[{"id":"cut-off');

      button(el, 'Dismiss')!.click();
      await fixture.whenStable();
      expect(el.querySelector('[role="alert"]')).toBeNull();
    });

    it("says changes can't be saved when the browser refuses to store them", async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Blocked', 'SecurityError');
      });
      const { el } = await load();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain("Changes can't be saved in this browser");
    });

    it("stays up after a save when saved data couldn't be read, and the save doesn't replace it", async () => {
      const mine = '[{"id":"mine","type":"expense","amount":42,"category":"Food","description":"Mine","date":"2026-12-02"}]';
      localStorage.setItem(TX_KEY, mine);
      const real = Storage.prototype.getItem;
      let thrown = false;
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
        if (key === TX_KEY && !thrown) {
          thrown = true;
          throw new DOMException('Busy', 'UnknownError');
        }
        return real.call(this, key);
      });
      const { fixture, el, store } = await load();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain("Changes can't be saved in this browser");

      store.addTransaction({ type: 'expense', amount: 3, category: 'Food', description: 'Tea', date: '2026-12-03' });
      await fixture.whenStable();
      expect(el.querySelector('[role="alert"]')?.textContent).toContain("Changes can't be saved in this browser");
      expect(localStorage.getItem(TX_KEY)).toBe(mine);
    });

    it('is not shown when storage works', async () => {
      const { el } = await load();
      expect(el.querySelector('[role="alert"]')).toBeNull();
    });
  });

  describe('header', () => {
    it('names the brand link "Budget Planner" and hides the mark from screen readers', async () => {
      const { el } = await load();
      const brand = el.querySelector<HTMLAnchorElement>('a.brand')!;
      expect(brand.getAttribute('aria-label')).toBe('Budget Planner');
      const mark = brand.querySelector('.brand-mark')!;
      expect(mark.getAttribute('aria-hidden')).toBe('true');
      expect(mark.querySelector('svg')).not.toBeNull();
      expect(brand.textContent).not.toContain('₿');
    });

    it('labels the header figure "All-time net"', async () => {
      const { el } = await load();
      expect(el.querySelector('.balance-label')?.textContent?.trim()).toBe('All-time net');
    });

    it('writes a negative all-time net with U+2212, like the rows', async () => {
      localStorage.setItem(
        TX_KEY,
        JSON.stringify([{ id: 'a', type: 'expense', amount: 12.5, category: 'Food', description: '', date: '2026-12-02' }]),
      );
      const { el } = await load();
      expect(el.querySelector('.balance-value')?.textContent?.trim()).toBe('\u2212$12.50');
    });

    it('marks only the current page link with aria-current="page"', async () => {
      const { fixture, el, router } = await load('/budgets');
      expect(navLink(el, 'Budgets').getAttribute('aria-current')).toBe('page');
      expect(navLink(el, 'Dashboard').hasAttribute('aria-current')).toBe(false);
      expect(navLink(el, 'Transactions').hasAttribute('aria-current')).toBe(false);

      await router.navigateByUrl('/transactions');
      await fixture.whenStable();
      expect(navLink(el, 'Transactions').getAttribute('aria-current')).toBe('page');
      expect(navLink(el, 'Budgets').hasAttribute('aria-current')).toBe(false);
    });
  });

  it('says data is saved in this browser only', async () => {
    const { el } = await load();
    expect(el.querySelector('footer')?.textContent).toContain('Saved in this browser only');
  });

  it('offers Download backup and Restore from backup… in the footer', async () => {
    const { el } = await load();
    const footer = el.querySelector<HTMLElement>('footer')!;
    expect(button(footer, 'Download backup')).toBeDefined();
    expect(button(footer, 'Restore from backup…')).toBeDefined();
    expect(footer.querySelector('[role="status"]')).not.toBeNull();
  });

  describe('focus after a route change', () => {
    it('leaves focus alone on the first load', async () => {
      const { el } = await load();
      expect(document.activeElement).not.toBe(el.querySelector('main h1'));
    });

    it("moves focus to the new page's h1", async () => {
      const { fixture, el, router } = await load();
      navLink(el, 'Budgets').focus();

      await router.navigateByUrl('/budgets');
      await fixture.whenStable();

      const heading = el.querySelector<HTMLElement>('main h1')!;
      expect(document.activeElement).toBe(heading);
      expect(heading.getAttribute('tabindex')).toBe('-1');
    });

    it('keeps focus when only the query string changes', async () => {
      const { fixture, el, router } = await load('/budgets');
      const link = navLink(el, 'Budgets');
      link.focus();

      await router.navigateByUrl('/budgets?add=1');
      await fixture.whenStable();
      await router.navigateByUrl('/budgets');
      await fixture.whenStable();

      expect(document.activeElement).toBe(link);
    });

    it('leaves focus to a page that opens a dialog', async () => {
      const { fixture, el, router } = await load();
      const link = navLink(el, 'Transactions');
      link.focus();

      await router.navigateByUrl('/dialog');
      await fixture.whenStable();

      expect(document.activeElement).toBe(link);
    });
  });
});
