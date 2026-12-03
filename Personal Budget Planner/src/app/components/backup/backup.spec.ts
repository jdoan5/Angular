import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CategoryBudget } from '../../models/budget';
import { Transaction } from '../../models/transaction';
import {
  BACKUP_APP,
  BACKUP_FAILURE_MESSAGES,
  MAX_BACKUP_BYTES,
  RESTORE_NOT_SAVED_MESSAGE,
} from '../../services/backup';
import { BUDGET_KEY, BudgetStore, TX_KEY } from '../../services/budget-store';
import { ANNOUNCE_DELAY_MS, Backup, DOWNLOAD_URL_LIFETIME_MS } from './backup';

// Times are built with local constructors so every assertion holds in any
// time zone. Only Date is faked: faking every timer stalls whenStable().
const DEC_3_NOON = new Date(2026, 11, 3, 12, 0);
const TODAYS_FILE = 'budget-planner-backup-2026-12-03.json';
const RESTORE = 'Restore from backup…';

const BACKUP_ROWS: Transaction[] = [
  {
    id: 'b2',
    type: 'expense',
    amount: 42.5,
    category: 'Food',
    description: 'Groceries',
    date: '2026-02-14',
  },
  {
    id: 'b1',
    type: 'income',
    amount: 3000,
    category: 'Salary',
    description: 'Pay',
    date: '2025-12-01',
  },
];
const BACKUP_BUDGETS: CategoryBudget[] = [
  { category: 'Food', limit: 400 },
  { category: 'Health', limit: 0 },
];
/** 9 pm local on Nov 30: already Dec 1 in UTC in zones at or behind UTC-3 (the Americas). */
const MADE = new Date(2026, 10, 30, 21, 0);

function backupText(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: BACKUP_APP,
    version: 1,
    exportedAt: MADE.toISOString(),
    transactions: BACKUP_ROWS,
    budgets: BACKUP_BUDGETS,
    ...fields,
  });
}

function jsonFile(text: string): File {
  return new File([text], 'budget-planner-backup-2026-11-30.json', { type: 'application/json' });
}

/** jsdom 28 has an empty HTMLDialogElement; give it the two methods the dialog uses. */
function stubDialog() {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  });
  const close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });
  Object.defineProperty(proto, 'showModal', {
    value: showModal,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(proto, 'close', { value: close, configurable: true, writable: true });
  return {
    showModal,
    restore: () => {
      delete proto['showModal'];
      delete proto['close'];
    },
  };
}

interface AnchorClick {
  href: string | null;
  download: string | null;
  /** Tag of the element the link was put in. */
  parent: string | undefined;
}

/**
 * jsdom has no URL.createObjectURL or revokeObjectURL. These stand-ins keep
 * each Blob, and the anchor's click() records what would be downloaded.
 */
function stubDownloads() {
  const url = URL as unknown as Record<string, unknown>;
  const saved = (['createObjectURL', 'revokeObjectURL'] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(URL, key)] as const,
  );
  const blobs: Blob[] = [];
  const createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return `blob:test/${blobs.length}`;
  });
  const revokeObjectURL = vi.fn((_url: string) => undefined);
  Object.defineProperty(URL, 'createObjectURL', {
    value: createObjectURL,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: revokeObjectURL,
    configurable: true,
    writable: true,
  });
  const clicks: AnchorClick[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clicks.push({
      href: this.getAttribute('href'),
      download: this.getAttribute('download'),
      parent: this.isConnected ? this.parentElement?.tagName : undefined,
    });
  });
  return {
    blobs,
    clicks,
    createObjectURL,
    revokeObjectURL,
    restore: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(URL, key, descriptor);
        else delete url[key];
      }
    },
  };
}

/** Keeps the revoke timer's callback instead of scheduling it; other timers run as usual. */
function captureRevokeTimers(): (() => void)[] {
  const captured: (() => void)[] = [];
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    if (timeout === DOWNLOAD_URL_LIFETIME_MS && typeof handler === 'function') {
      captured.push(handler as () => void);
      return 0;
    }
    return Reflect.apply(real, globalThis, [handler, timeout, ...args]);
  }) as typeof setTimeout);
  return captured;
}

interface Harness {
  fixture: ComponentFixture<Backup>;
  el: HTMLElement;
  store: BudgetStore;
}

async function render(): Promise<Harness> {
  const fixture = TestBed.createComponent(Backup);
  // Zoneless already auto-detects; with zone.js this turns it on.
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, el: fixture.nativeElement as HTMLElement, store: TestBed.inject(BudgetStore) };
}

function q<T extends Element = HTMLElement>(el: ParentNode, selector: string): T {
  const found = el.querySelector<T>(selector);
  if (!found) throw new Error(`No element for ${selector}`);
  return found;
}

function buttons(el: ParentNode): HTMLButtonElement[] {
  return [...el.querySelectorAll('button')];
}

function button(el: ParentNode, text: string): HTMLButtonElement {
  const found = buttons(el).find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`No button "${text}"`);
  return found;
}

function labels(el: ParentNode): string[] {
  return buttons(el).map((b) => b.textContent?.trim() ?? '');
}

const fileInput = (h: Harness) => q<HTMLInputElement>(h.el, 'input[type="file"]');
const dialogEl = (h: Harness) => h.el.querySelector<HTMLDialogElement>('dialog');
const statusText = (h: Harness) => q(h.el, 'p.status').textContent?.trim() ?? '';
const factsOf = (dlg: ParentNode) =>
  [...dlg.querySelectorAll('.facts li')].map((li) => li.textContent?.trim());

/** What the browser does after the user picks a file in the picker, without waiting for it to be read. */
function choose(h: Harness, file: File): void {
  const input = fileInput(h);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change'));
}

/** Picks a file and waits until its dialog is open. */
async function pick(h: Harness, file: File): Promise<void> {
  choose(h, file);
  await h.fixture.whenStable();
}

/** A file whose text() resolves only when `finish()` is called. */
function slowFile(text: string): { file: File; finish: () => void } {
  const file = jsonFile(text);
  let finish = () => {};
  const read = new Promise<string>((resolve) => (finish = () => resolve(text)));
  vi.spyOn(file, 'text').mockReturnValue(read);
  return { file, finish };
}

/** Each text a status line shows, in order, from now on. */
function watchText(target: Element): string[] {
  const seen: string[] = [];
  new MutationObserver(() => seen.push(target.textContent?.trim() ?? '')).observe(target, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  return seen;
}

/** Saved transactions with unique ids, put straight into storage, as the store writes them. */
function saveRows(count: number, description: string): void {
  const rows: Transaction[] = Array.from({ length: count }, (_, i) => ({
    id: `r${i}`,
    type: 'expense',
    amount: 12.34,
    category: 'Food',
    description,
    date: '2026-11-15',
  }));
  localStorage.setItem(TX_KEY, JSON.stringify(rows));
}

async function click(h: Harness, target: HTMLElement): Promise<void> {
  target.click();
  await h.fixture.whenStable();
}

describe('Backup', () => {
  let dialog: ReturnType<typeof stubDialog>;
  let downloads: ReturnType<typeof stubDownloads>;

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
    dialog = stubDialog();
    downloads = stubDownloads();
  });

  afterEach(() => {
    // Destroyed first: it revokes pending download URLs through the stubs.
    TestBed.resetTestingModule();
    downloads.restore();
    dialog.restore();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  describe('controls', () => {
    it('shows the two buttons and an empty status line', async () => {
      const h = await render();
      expect(labels(h.el)).toEqual(['Download backup', RESTORE]);
      expect(buttons(h.el).every((b) => b.type === 'button')).toBe(true);
      const status = q(h.el, 'p.status');
      expect(status.getAttribute('role')).toBe('status');
      expect(status.textContent?.trim()).toBe('');
      expect(dialogEl(h)).toBeNull();
    });

    it('keeps the file input out of the tab order and the accessibility tree', async () => {
      const h = await render();
      const input = fileInput(h);
      expect(input.getAttribute('accept')).toBe('.json,application/json');
      expect(input.classList).toContain('visually-hidden');
      expect(input.tabIndex).toBe(-1);
      expect(input.getAttribute('aria-hidden')).toBe('true');
    });

    it('opens the file picker from the Restore button and clears the old status', async () => {
      const h = await render();
      await click(h, button(h.el, 'Download backup'));
      expect(statusText(h)).toContain('Backup downloaded');

      const openPicker = vi.spyOn(fileInput(h), 'click').mockImplementation(() => undefined);
      await click(h, button(h.el, RESTORE));
      expect(openPicker).toHaveBeenCalledOnce();
      expect(statusText(h)).toBe('');
    });
  });

  describe('Download backup', () => {
    it('downloads the current data as JSON, named for the local date, and says so', async () => {
      const h = await render();
      await click(h, button(h.el, 'Download backup'));

      expect(downloads.createObjectURL).toHaveBeenCalledOnce();
      const [blob] = downloads.blobs;
      expect(blob.type).toBe('application/json');
      const text = await blob.text();
      expect(text.endsWith('\n')).toBe(true);
      expect(JSON.parse(text)).toEqual({
        app: 'personal-budget-planner',
        version: 1,
        exportedAt: DEC_3_NOON.toISOString(),
        transactions: h.store.transactions(),
        budgets: h.store.budgets(),
      });
      expect(h.store.transactions()).toHaveLength(22);

      // A temporary link in the page, clicked once, then removed.
      expect(downloads.clicks).toEqual([
        { href: 'blob:test/1', download: TODAYS_FILE, parent: 'BODY' },
      ]);
      expect(document.querySelector('a[download]')).toBeNull();

      const status = q(h.el, 'p.status');
      expect(status.textContent?.trim()).toBe(`Backup downloaded: ${TODAYS_FILE}`);
      expect(status.getAttribute('role')).toBe('status');
    });

    it('names the file for the local date late in the evening', async () => {
      vi.setSystemTime(new Date(2026, 11, 3, 23, 30));
      const h = await render();
      await click(h, button(h.el, 'Download backup'));
      expect(downloads.clicks[0].download).toBe(TODAYS_FILE);
    });

    it('revokes the URL later, not right after the click', async () => {
      // iOS Safari reads the file only after the user taps Download in its prompt.
      expect(DOWNLOAD_URL_LIFETIME_MS).toBeGreaterThanOrEqual(10_000);
      const revokeTimers = captureRevokeTimers();
      const h = await render();
      await click(h, button(h.el, 'Download backup'));

      expect(downloads.revokeObjectURL).not.toHaveBeenCalled();
      expect(revokeTimers).toHaveLength(1);
      revokeTimers[0]();
      expect(downloads.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:test/1');

      // Already revoked, so destroying the component doesn't revoke it again.
      h.fixture.destroy();
      expect(downloads.revokeObjectURL).toHaveBeenCalledOnce();
    });

    it('revokes a pending URL when the component is destroyed', async () => {
      captureRevokeTimers();
      const h = await render();
      await click(h, button(h.el, 'Download backup'));
      expect(downloads.revokeObjectURL).not.toHaveBeenCalled();
      h.fixture.destroy();
      expect(downloads.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:test/1');
    });

    it('empties the status line, then says it again, for a second download the same day', async () => {
      const h = await render();
      const message = `Backup downloaded: ${TODAYS_FILE}`;
      await click(h, button(h.el, 'Download backup'));
      expect(statusText(h)).toBe(message);

      // The same text written again would change nothing, so a screen reader would stay silent.
      const seen = watchText(q(h.el, 'p.status'));
      await click(h, button(h.el, 'Download backup'));
      expect(seen).toEqual(['', message]);
      expect(downloads.clicks).toHaveLength(2);
    });

    it('writes the message a moment after emptying the line', async () => {
      expect(ANNOUNCE_DELAY_MS).toBeGreaterThan(0);
      const h = await render();
      button(h.el, 'Download backup').click();
      // Not written yet: the line is empty while the change is rendered.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(statusText(h)).toBe('');
      await h.fixture.whenStable();
      expect(statusText(h)).toBe(`Backup downloaded: ${TODAYS_FILE}`);
    });

    it('drops the indentation so a large history still makes a file Restore accepts', async () => {
      // About 3.9 million characters in storage: indented, the file would be about 5.7 MB.
      saveRows(30_000, 'Groceries at the corner store');
      const h = await render();
      expect(h.store.transactions()).toHaveLength(30_000);

      await click(h, button(h.el, 'Download backup'));
      expect(statusText(h)).toBe(`Backup downloaded: ${TODAYS_FILE}`);
      const [blob] = downloads.blobs;
      expect(blob.size).toBeLessThanOrEqual(MAX_BACKUP_BYTES);

      await pick(h, new File([blob], TODAYS_FILE, { type: 'application/json' }));
      const dlg = dialogEl(h)!;
      expect(q(dlg, '#backup-dialog-title').textContent?.trim()).toBe('Restore this backup?');
      expect(factsOf(dlg)[0]).toBe('30,000 transactions in Nov 2026.');
    });

    it("still downloads a file too large to restore, and says Restore can't read it", async () => {
      // 200 three-byte characters a row: about 2.4 million characters in storage, 5.6 MB in the file.
      saveRows(8_000, '食'.repeat(200));
      const h = await render();
      await click(h, button(h.el, 'Download backup'));

      expect(downloads.clicks).toHaveLength(1);
      expect(downloads.blobs[0].size).toBeGreaterThan(MAX_BACKUP_BYTES);
      expect(statusText(h)).toBe(
        `Backup downloaded: ${TODAYS_FILE}. It is over 5 MB, so Restore from backup… ` +
          "can't read it. Keep it as a copy of your data.",
      );
    });
  });

  describe('restore: a good file', () => {
    it('shows what the file holds in a modal dialog, with focus on Cancel', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));

      const dlg = dialogEl(h)!;
      expect(dialog.showModal).toHaveBeenCalledOnce();
      expect(dialog.showModal.mock.contexts[0]).toBe(dlg);
      expect(dlg.hasAttribute('open')).toBe(true);
      expect(dlg.getAttribute('aria-labelledby')).toBe('backup-dialog-title');
      expect(q(dlg, '#backup-dialog-title').textContent?.trim()).toBe('Restore this backup?');
      expect(dlg.getAttribute('aria-describedby')).toBe('backup-dialog-desc');

      // Each fact ends with a full stop, so the dialog's description doesn't run them together.
      expect(factsOf(dlg)).toEqual([
        '2 transactions from Dec 2025 to Feb 2026.',
        '1 budget limit.',
        'Made Nov 30, 2026.',
      ]);
      expect(dlg.textContent).not.toContain("couldn't be read");
      expect(q(dlg, '.warning').textContent?.trim()).toBe(
        'This replaces the 22 transactions and 7 budget limits saved in this browser.',
      );

      expect(labels(dlg)).toEqual(['Download current data first', 'Cancel', 'Replace my data']);
      expect(button(dlg, 'Replace my data').classList).toContain('btn-danger');
      expect(document.activeElement).toBe(button(dlg, 'Cancel'));
    });

    it('says how many entries will be skipped, and leaves out an unknown date', async () => {
      const h = await render();
      const text = backupText({
        exportedAt: 'last week',
        transactions: [BACKUP_ROWS[0], { id: 'bad' }, { ...BACKUP_ROWS[1], amount: -3 }],
        budgets: [...BACKUP_BUDGETS, { category: 'Food', limit: 12 }],
      });
      await pick(h, jsonFile(text));

      const dlg = dialogEl(h)!;
      expect(factsOf(dlg)).toEqual(['1 transaction in Feb 2026.', '1 budget limit.']);
      expect(q(dlg, '#backup-dialog-desc').textContent).toContain(
        "3 entries couldn't be read and will be skipped.",
      );
    });

    it('reads a file of exactly the size limit', async () => {
      const h = await render();
      const file = jsonFile(backupText());
      Object.defineProperty(file, 'size', { value: MAX_BACKUP_BYTES });
      await pick(h, file);
      expect(q(dialogEl(h)!, '#backup-dialog-title').textContent?.trim()).toBe(
        'Restore this backup?',
      );
    });

    it('Cancel closes it, changes nothing, and puts focus back on the Restore button', async () => {
      const h = await render();
      const before = {
        list: h.store.transactions(),
        tx: localStorage.getItem(TX_KEY),
        budgets: localStorage.getItem(BUDGET_KEY),
      };
      const restore = vi.spyOn(h.store, 'restore');
      await pick(h, jsonFile(backupText()));

      await click(h, button(dialogEl(h)!, 'Cancel'));

      expect(dialogEl(h)).toBeNull();
      expect(restore).not.toHaveBeenCalled();
      expect(h.store.transactions()).toEqual(before.list);
      expect(localStorage.getItem(TX_KEY)).toBe(before.tx);
      expect(localStorage.getItem(BUDGET_KEY)).toBe(before.budgets);
      expect(document.activeElement).toBe(button(h.el, RESTORE));
      expect(statusText(h)).toBe('');
    });

    it('Escape (the cancel event) closes it the same way', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      const cancel = new Event('cancel', { cancelable: true });
      dialogEl(h)!.dispatchEvent(cancel);
      await h.fixture.whenStable();

      expect(cancel.defaultPrevented).toBe(true);
      expect(dialogEl(h)).toBeNull();
      expect(document.activeElement).toBe(button(h.el, RESTORE));
      expect(h.store.transactions()).toHaveLength(22);
    });

    it('closes when the browser closes the dialog without a cancel event', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      dialogEl(h)!.dispatchEvent(new Event('close'));
      await h.fixture.whenStable();
      expect(dialogEl(h)).toBeNull();
      expect(document.activeElement).toBe(button(h.el, RESTORE));
    });

    it('Replace my data restores the file, closes, says what was restored, and puts focus back', async () => {
      const h = await render();
      const restore = vi.spyOn(h.store, 'restore');
      await pick(h, jsonFile(backupText()));

      await click(h, button(dialogEl(h)!, 'Replace my data'));

      expect(restore).toHaveBeenCalledExactlyOnceWith(BACKUP_ROWS, BACKUP_BUDGETS);
      expect(h.store.transactions()).toEqual(BACKUP_ROWS);
      expect(h.store.budgets()).toEqual(BACKUP_BUDGETS);
      expect(JSON.parse(localStorage.getItem(TX_KEY)!)).toEqual(BACKUP_ROWS);
      expect(JSON.parse(localStorage.getItem(BUDGET_KEY)!)).toEqual(BACKUP_BUDGETS);
      expect(dialogEl(h)).toBeNull();
      expect(statusText(h)).toBe('Restored 2 transactions and 1 budget limit.');
      expect(document.activeElement).toBe(button(h.el, RESTORE));
    });

    it('writes the "Restored …" status only once the dialog is gone and focus is back', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      // While the modal is open the status line is inert; a message written as
      // it closes, in the same update, can go unannounced.
      const atFocus: { status: string; dialogOpen: boolean }[] = [];
      button(h.el, RESTORE).addEventListener('focus', () =>
        atFocus.push({ status: statusText(h), dialogOpen: dialogEl(h) !== null }),
      );
      const seen = watchText(q(h.el, 'p.status'));

      await click(h, button(dialogEl(h)!, 'Replace my data'));

      expect(atFocus).toEqual([{ status: '', dialogOpen: false }]);
      expect(seen).toEqual(['Restored 2 transactions and 1 budget limit.']);
      expect(statusText(h)).toBe('Restored 2 transactions and 1 budget limit.');
    });

    it('counts only the budget limits the app uses (expense categories)', async () => {
      const h = await render();
      await pick(
        h,
        jsonFile(
          backupText({
            transactions: [BACKUP_ROWS[0]],
            budgets: [
              { category: 'Food', limit: 500 },
              { category: 'Salary', limit: 100 },
              { category: 'Pets', limit: 50 },
            ],
          }),
        ),
      );
      expect(factsOf(dialogEl(h)!)).toEqual([
        '1 transaction in Feb 2026.',
        '1 budget limit.',
        'Made Nov 30, 2026.',
      ]);

      await click(h, button(dialogEl(h)!, 'Replace my data'));
      expect(statusText(h)).toBe('Restored 1 transaction and 1 budget limit.');
      expect(h.store.budgetProgress().map((b) => b.category)).toEqual(['Food']);
    });

    it('words zero counts plainly, and has no warning when nothing is saved', async () => {
      localStorage.setItem(TX_KEY, '[]');
      localStorage.setItem(BUDGET_KEY, '[]');
      const h = await render();
      expect(h.store.transactions()).toEqual([]);
      await pick(h, jsonFile(backupText({ transactions: [], budgets: [] })));

      const dlg = dialogEl(h)!;
      expect(factsOf(dlg)).toEqual(['No transactions.', 'No budget limits.', 'Made Nov 30, 2026.']);
      const note = q(dlg, '.replace-note');
      expect(note.textContent?.trim()).toBe('Nothing is saved in this browser yet.');
      expect(note.classList).not.toContain('warning');

      await click(h, button(dlg, 'Replace my data'));
      expect(statusText(h)).toBe('Restored the backup: no transactions and no budget limits.');
    });

    it("says when the browser didn't save the restored data", async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });

      await click(h, button(dialogEl(h)!, 'Replace my data'));

      expect(statusText(h)).toBe(RESTORE_NOT_SAVED_MESSAGE);
      expect(h.store.transactions()).toEqual(BACKUP_ROWS);
      expect(dialogEl(h)).toBeNull();
    });

    it('Download current data first downloads the current data and keeps the dialog open', async () => {
      const h = await render();
      const current = h.store.transactions();
      await pick(h, jsonFile(backupText()));
      const dlg = dialogEl(h)!;

      await click(h, button(dlg, 'Download current data first'));

      expect(dialogEl(h)).toBe(dlg);
      expect(dlg.hasAttribute('open')).toBe(true);
      // Inside the dialog, since the page behind a modal dialog is inert.
      expect(downloads.clicks).toEqual([
        { href: 'blob:test/1', download: TODAYS_FILE, parent: 'DIALOG' },
      ]);
      expect(dlg.querySelector('a')).toBeNull();
      expect(JSON.parse(await downloads.blobs[0].text()).transactions).toEqual(current);
      const inner = q(dlg, '.dialog-status');
      expect(inner.getAttribute('role')).toBe('status');
      expect(inner.textContent?.trim()).toBe(`Backup downloaded: ${TODAYS_FILE}`);
      expect(statusText(h)).toBe('');
      expect(h.store.transactions()).toEqual(current);
    });

    it('Download current data first says it again when clicked twice', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      const dlg = dialogEl(h)!;
      await click(h, button(dlg, 'Download current data first'));
      const inner = q(dlg, '.dialog-status');
      expect(inner.textContent?.trim()).toBe(`Backup downloaded: ${TODAYS_FILE}`);

      const seen = watchText(inner);
      await click(h, button(dlg, 'Download current data first'));
      expect(seen).toEqual(['', `Backup downloaded: ${TODAYS_FILE}`]);
      expect(dialogEl(h)).toBe(dlg);
    });

    it('does not show an old download message when the dialog opens again', async () => {
      const h = await render();
      await pick(h, jsonFile(backupText()));
      await click(h, button(dialogEl(h)!, 'Download current data first'));
      expect(q(dialogEl(h)!, '.dialog-status').textContent?.trim()).not.toBe('');
      await click(h, button(dialogEl(h)!, 'Cancel'));

      // Closed before its message was written: the message is dropped too.
      await pick(h, jsonFile(backupText()));
      button(dialogEl(h)!, 'Download current data first').click();
      await click(h, button(dialogEl(h)!, 'Cancel'));

      await pick(h, jsonFile(backupText()));
      expect(q(dialogEl(h)!, '.dialog-status').textContent?.trim()).toBe('');
      expect(statusText(h)).toBe('');
    });

    it('opens the dialog for the latest pick when an earlier file is still being read', async () => {
      const h = await render();
      const first = slowFile(backupText());
      const second = slowFile('not json');
      choose(h, first.file);
      choose(h, second.file);

      // The second file is read first; the first one finishes afterwards.
      second.finish();
      first.finish();
      await h.fixture.whenStable();

      expect(dialog.showModal).toHaveBeenCalledOnce();
      expect(q(dialogEl(h)!, '#backup-dialog-title').textContent?.trim()).toBe(
        "Can't restore this file",
      );
    });

    it('opens nothing when the component is destroyed while a file is read', async () => {
      const h = await render();
      const slow = slowFile(backupText());
      choose(h, slow.file);
      h.fixture.destroy();
      slow.finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dialog.showModal).not.toHaveBeenCalled();
    });

    it('works when the same file is chosen twice', async () => {
      const h = await render();
      const valueSet = vi.spyOn(fileInput(h), 'value', 'set');
      const file = jsonFile(backupText());

      await pick(h, file);
      expect(valueSet).toHaveBeenLastCalledWith('');
      await click(h, button(dialogEl(h)!, 'Cancel'));
      expect(dialogEl(h)).toBeNull();

      await pick(h, file);
      expect(valueSet).toHaveBeenCalledTimes(2);
      expect(valueSet).toHaveBeenLastCalledWith('');
      expect(dialog.showModal).toHaveBeenCalledTimes(2);
      expect(q(dialogEl(h)!, '#backup-dialog-title').textContent?.trim()).toBe(
        'Restore this backup?',
      );
    });

    it('does nothing when no file was chosen', async () => {
      const h = await render();
      const input = fileInput(h);
      Object.defineProperty(input, 'files', { value: [], configurable: true });
      input.dispatchEvent(new Event('change'));
      await h.fixture.whenStable();
      expect(dialogEl(h)).toBeNull();
    });
  });

  describe('restore: a file that cannot be used', () => {
    async function expectError(h: Harness, message: string): Promise<void> {
      const dlg = dialogEl(h)!;
      expect(dlg.hasAttribute('open')).toBe(true);
      expect(dlg.getAttribute('aria-labelledby')).toBe('backup-dialog-title');
      expect(q(dlg, '#backup-dialog-title').textContent?.trim()).toBe("Can't restore this file");
      expect(q(dlg, '#backup-dialog-desc').textContent?.trim()).toBe(message);
      expect(labels(dlg)).toEqual(['Close']);
      expect(document.activeElement).toBe(button(dlg, 'Close'));

      await click(h, button(dlg, 'Close'));
      expect(dialogEl(h)).toBeNull();
      expect(document.activeElement).toBe(button(h.el, RESTORE));
      expect(h.store.transactions()).toHaveLength(22);
    }

    it.each([
      ['an empty file', '', BACKUP_FAILURE_MESSAGES['empty']],
      [
        'a file that is not JSON',
        'date,amount\n2026-12-01,10\n',
        BACKUP_FAILURE_MESSAGES['not-json'],
      ],
      [
        "another app's JSON",
        JSON.stringify({ app: 'other', version: 1, transactions: [], budgets: [] }),
        BACKUP_FAILURE_MESSAGES['not-backup'],
      ],
      [
        'a backup from a newer version',
        backupText({ version: 2 }),
        BACKUP_FAILURE_MESSAGES['newer-version'],
      ],
    ])('%s', async (_name, text, message) => {
      const h = await render();
      await pick(h, jsonFile(text));
      await expectError(h, message);
    });

    it('a file over the size limit, without reading it', async () => {
      const h = await render();
      const file = jsonFile(backupText());
      Object.defineProperty(file, 'size', { value: MAX_BACKUP_BYTES + 1 });
      const read = vi.spyOn(file, 'text');
      await pick(h, file);
      expect(read).not.toHaveBeenCalled();
      await expectError(h, 'This file is too large to be a Budget Planner backup.');
    });

    it('a file that cannot be read', async () => {
      const h = await render();
      const file = jsonFile(backupText());
      vi.spyOn(file, 'text').mockRejectedValue(new DOMException('Gone', 'NotReadableError'));
      await pick(h, file);
      await expectError(h, "The file couldn't be read. Try choosing it again.");
    });

    it('uses the "not a backup" wording for the first three reasons', () => {
      const notABackup =
        "This file isn't a Budget Planner backup. Choose a file made with Download backup.";
      expect([
        BACKUP_FAILURE_MESSAGES['empty'],
        BACKUP_FAILURE_MESSAGES['not-json'],
        BACKUP_FAILURE_MESSAGES['not-backup'],
      ]).toEqual([notABackup, notABackup, notABackup]);
    });
  });
});
