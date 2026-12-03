import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  PendingTasks,
  signal,
  viewChild,
  WritableSignal,
} from '@angular/core';
import { CategoryBudget } from '../../models/budget';
import { Transaction } from '../../models/transaction';
import {
  BACKUP_FAILURE_MESSAGES,
  BackupFailure,
  backupFileName,
  backupFileText,
  budgetLimitsLine,
  createBackup,
  downloadedMessage,
  formatExportDate,
  isEmptySummary,
  MAX_BACKUP_BYTES,
  parseBackup,
  replaceWarning,
  RESTORE_NOT_SAVED_MESSAGE,
  restoredMessage,
  skippedLine,
  summariseBackup,
  transactionsLine,
} from '../../services/backup';
import { BudgetStore } from '../../services/budget-store';

/**
 * How long a download's object URL is kept before it is revoked. Not revoked
 * as soon as click() returns: Safari starts the download after that, and iOS
 * Safari reads the file only once the user taps Download in its prompt, so an
 * early revoke can fail the download. The file is small, so keeping it costs little.
 */
export const DOWNLOAD_URL_LIFETIME_MS = 60_000;

/**
 * A status line is emptied, then given its message this long afterwards.
 * Screen readers announce a live region when its text changes, so this makes
 * a repeated message (a second download on the same day) heard again. After
 * Replace it also lets the dialog close and focus move back first: while the
 * modal is open the footer's status line is inert and hidden from assistive
 * technology, so a message written in the same update could be missed.
 */
export const ANNOUNCE_DELAY_MS = 150;

/** A file that can be restored, with the lines the dialog shows for it. */
interface RestoreOffer {
  kind: 'offer';
  transactions: Transaction[];
  budgets: CategoryBudget[];
  transactionsLine: string;
  budgetsLine: string;
  madeOn: string | null;
  skipped: string | null;
  restored: string;
}

interface RestoreError {
  kind: 'error';
  message: string;
}

type RestoreDialog = RestoreOffer | RestoreError;

function failure(reason: BackupFailure): RestoreError {
  return { kind: 'error', message: BACKUP_FAILURE_MESSAGES[reason] };
}

/**
 * Footer controls to download a JSON backup of all data and to restore one.
 *
 * A restore shows what the chosen file holds in a native modal <dialog>
 * before anything is replaced. Like the transaction form, the dialog is opened
 * with showModal(), Escape closes it, and focus goes back to the
 * "Restore from backup…" button when it closes.
 */
@Component({
  selector: 'app-backup',
  templateUrl: './backup.html',
  styleUrl: './backup.scss',
})
export class Backup {
  private readonly store = inject(BudgetStore);
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly pendingTasks = inject(PendingTasks);

  private readonly restoreButton =
    viewChild.required<ElementRef<HTMLButtonElement>>('restoreButton');
  private readonly fileInput = viewChild.required<ElementRef<HTMLInputElement>>('fileInput');
  private readonly dialogElement = viewChild<ElementRef<HTMLDialogElement>>('dialog');
  private readonly initialFocus = viewChild<ElementRef<HTMLButtonElement>>('initialFocus');

  /** The footer's status line; cleared when a new action starts. */
  protected readonly status = signal('');
  protected readonly dialog = signal<RestoreDialog | null>(null);
  /** Status inside the dialog, for "Download current data first". */
  protected readonly dialogStatus = signal('');

  /** What is saved now. Follows the data, so a change from another tab shows while the dialog is open. */
  private readonly current = computed(() =>
    summariseBackup(this.store.transactions(), this.store.budgets()),
  );
  protected readonly replaceWarning = computed(() => replaceWarning(this.current()));
  /** Nothing would be lost, so the warning isn't styled as one. */
  protected readonly replacesNothing = computed(() => isEmptySummary(this.current()));

  /** Counts file picks, so only the latest one opens the dialog. */
  private picks = 0;
  private destroyed = false;
  /** Object URLs of recent downloads, by the timer that revokes them. */
  private readonly downloadUrls = new Map<ReturnType<typeof setTimeout>, string>();
  /** Messages waiting to be written to a status line (see ANNOUNCE_DELAY_MS). */
  private readonly announcements = new Map<
    WritableSignal<string>,
    { timer: ReturnType<typeof setTimeout>; done: () => void }
  >();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      for (const [timer, url] of this.downloadUrls) {
        clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      this.downloadUrls.clear();
      for (const { timer, done } of this.announcements.values()) {
        clearTimeout(timer);
        done();
      }
      this.announcements.clear();
    });
  }

  protected download(): void {
    const { name, restorable } = this.saveBackupFile();
    this.announce(this.status, downloadedMessage(name, restorable));
  }

  /** Inside the dialog: saves the current data and keeps the dialog open. */
  protected downloadFirst(): void {
    const { name, restorable } = this.saveBackupFile();
    this.announce(this.dialogStatus, downloadedMessage(name, restorable));
  }

  protected chooseFile(): void {
    this.clear(this.status);
    this.fileInput().nativeElement.click();
  }

  protected onFileChosen(): void {
    const input = this.fileInput().nativeElement;
    const file = input.files?.[0];
    // Cleared so that choosing the same file again still fires change.
    input.value = '';
    if (!file) return;
    this.clear(this.status);
    const pick = ++this.picks;
    // Holds off "stable" (and so whenStable() in tests) until the dialog is open.
    const done = this.pendingTasks.add();
    void this.readFile(file)
      .then((dialog) => {
        if (pick === this.picks && !this.destroyed) this.openDialog(dialog);
      })
      .finally(done);
  }

  protected replace(): void {
    const offer = this.dialog();
    if (offer?.kind !== 'offer') return;
    const saved = this.store.restore(offer.transactions, offer.budgets);
    this.closeDialog();
    // Written once the dialog is gone and focus is back (see ANNOUNCE_DELAY_MS).
    this.announce(this.status, saved ? offer.restored : RESTORE_NOT_SAVED_MESSAGE);
  }

  protected closeDialog(): void {
    if (!this.dialog()) return;
    this.dialog.set(null);
    this.clear(this.dialogStatus);
    // The dialog is removed while open, so the browser doesn't restore focus.
    afterNextRender(
      { write: () => this.restoreButton().nativeElement.focus() },
      { injector: this.injector },
    );
  }

  /** Escape: close through closeDialog(), which puts focus back. */
  protected onCancel(event: Event): void {
    event.preventDefault();
    this.closeDialog();
  }

  private async readFile(file: File): Promise<RestoreDialog> {
    if (file.size > MAX_BACKUP_BYTES) return failure('too-large');
    let text: string;
    try {
      text = await file.text();
    } catch {
      return failure('unreadable');
    }
    const parsed = parseBackup(text);
    if (!parsed.ok) return failure(parsed.reason);
    const summary = summariseBackup(parsed.transactions, parsed.budgets);
    return {
      kind: 'offer',
      transactions: parsed.transactions,
      budgets: parsed.budgets,
      transactionsLine: transactionsLine(summary),
      budgetsLine: budgetLimitsLine(summary),
      madeOn: parsed.exportedAt === null ? null : formatExportDate(parsed.exportedAt),
      skipped: parsed.skipped > 0 ? skippedLine(parsed.skipped) : null,
      restored: restoredMessage(summary),
    };
  }

  private openDialog(dialog: RestoreDialog): void {
    this.clear(this.dialogStatus);
    this.dialog.set(dialog);
    afterNextRender(
      {
        write: () => {
          const element = this.dialogElement()?.nativeElement;
          if (!element) return;
          if (typeof element.showModal === 'function') {
            if (!element.open) element.showModal();
          } else {
            element.setAttribute('open', '');
          }
          // showModal() honours `autofocus`; this covers browsers (and jsdom) that don't.
          this.initialFocus()?.nativeElement.focus();
        },
      },
      { injector: this.injector },
    );
  }

  /** Empties a status line now, and drops a message still waiting to be written to it. */
  private clear(line: WritableSignal<string>): void {
    const pending = this.announcements.get(line);
    if (pending) {
      clearTimeout(pending.timer);
      this.announcements.delete(line);
      pending.done();
    }
    line.set('');
  }

  /** Empties a status line, then writes the message ANNOUNCE_DELAY_MS later. */
  private announce(line: WritableSignal<string>, message: string): void {
    this.clear(line);
    // Holds off "stable" (and so whenStable() in tests) until the message is written.
    const done = this.pendingTasks.add();
    const timer = setTimeout(() => {
      this.announcements.delete(line);
      line.set(message);
      done();
    }, ANNOUNCE_DELAY_MS);
    this.announcements.set(line, { timer, done });
  }

  /**
   * Starts a download of the current data. Returns the file name, and whether
   * the file is small enough for Restore to read (see backupFileText()).
   */
  private saveBackupFile(): { name: string; restorable: boolean } {
    const now = new Date();
    const name = backupFileName(now);
    const { text, restorable } = backupFileText(
      createBackup(this.store.transactions(), this.store.budgets(), now),
    );
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = this.doc.createElement('a');
    link.href = url;
    link.download = name;
    // While the modal dialog is open the rest of the page is inert, so the link goes inside it.
    (this.dialogElement()?.nativeElement ?? this.doc.body).append(link);
    link.click();
    link.remove();
    const timer = setTimeout(() => {
      this.downloadUrls.delete(timer);
      URL.revokeObjectURL(url);
    }, DOWNLOAD_URL_LIFETIME_MS);
    this.downloadUrls.set(timer, url);
    return { name, restorable };
  }
}
