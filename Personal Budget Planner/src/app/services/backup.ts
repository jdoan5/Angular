import { CategoryBudget } from '../models/budget';
import { EXPENSE_CATEGORIES } from '../models/category';
import { Transaction } from '../models/transaction';
import { localISODate } from '../utils/dates';
import { toCents } from '../utils/money';
import { normaliseBudgets, normaliseTransactions } from './normalise';

/*
 * Backup files. "Download backup" saves everything the app keeps as one JSON
 * file, and "Restore from backup…" reads such a file back. Everything here is
 * a pure function, so it is tested without Angular.
 */

/** Marks a file as ours; a restore refuses anything else. */
export const BACKUP_APP = 'personal-budget-planner';

/** File format version. Raise it when the layout changes; an older app then refuses the newer file. */
export const BACKUP_VERSION = 1;

/**
 * Larger files are refused before they are read. Download keeps its file
 * under this size when it can (see backupFileText()).
 */
export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;

/** What a backup file holds. */
export interface BackupData {
  app: typeof BACKUP_APP;
  version: number;
  /** When the file was made, as an ISO 8601 UTC timestamp. */
  exportedAt: string;
  transactions: Transaction[];
  budgets: CategoryBudget[];
}

/** Why parseBackup() refused a file's text. */
export type BackupParseFailure = 'empty' | 'not-json' | 'not-backup' | 'newer-version';

/**
 * Why a file can't be restored: a parse failure, or one the component finds
 * first (the file is over MAX_BACKUP_BYTES, or reading it threw).
 */
export type BackupFailure = BackupParseFailure | 'too-large' | 'unreadable';

export type BackupParseResult =
  | {
      ok: true;
      transactions: Transaction[];
      budgets: CategoryBudget[];
      /** Rows that couldn't be used and were left out. */
      skipped: number;
      /** The file's exportedAt, when it is a valid date. */
      exportedAt: string | null;
    }
  | { ok: false; reason: BackupParseFailure };

const NOT_A_BACKUP =
  "This file isn't a Budget Planner backup. Choose a file made with Download backup.";

/** What the restore dialog says for each failure. */
export const BACKUP_FAILURE_MESSAGES: Readonly<Record<BackupFailure, string>> = {
  empty: NOT_A_BACKUP,
  'not-json': NOT_A_BACKUP,
  'not-backup': NOT_A_BACKUP,
  'newer-version':
    'This backup was made by a newer version of Budget Planner. Reload the page and try again.',
  'too-large': 'This file is too large to be a Budget Planner backup.',
  unreadable: "The file couldn't be read. Try choosing it again.",
};

export const RESTORE_NOT_SAVED_MESSAGE =
  "Restored, but this browser didn't save it. It may be gone after a reload.";

// ---- Writing ----------------------------------------------------------------

export function createBackup(
  transactions: readonly Transaction[],
  budgets: readonly CategoryBudget[],
  now: Date = new Date(),
): BackupData {
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: now.toISOString(),
    transactions: [...transactions],
    budgets: [...budgets],
  };
}

/** Indented JSON with a final newline, so the file is readable in a text editor. */
export function serializeBackup(backup: BackupData): string {
  return JSON.stringify(backup, null, 2) + '\n';
}

/** Size of a text saved as UTF-8, which is what a file's size counts. */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The text Download backup saves. Normally serializeBackup()'s indented JSON.
 * When that is over MAX_BACKUP_BYTES, the same JSON without indentation
 * (about 60 bytes less per transaction), so a large history still makes a
 * file Restore accepts: with plain ASCII text it is about the size of the
 * saved data, which the browser's storage already keeps to about 5 MB.
 * `restorable` is false when even that is over the limit. That happens only
 * with a history near the storage limit written mostly in accented or
 * non-Latin text, whose characters take 2 or 3 bytes in the file but count
 * as 1 in the browser's storage.
 */
export function backupFileText(backup: BackupData): { text: string; restorable: boolean } {
  const indented = serializeBackup(backup);
  if (utf8Bytes(indented) <= MAX_BACKUP_BYTES) return { text: indented, restorable: true };
  const compact = JSON.stringify(backup) + '\n';
  return { text: compact, restorable: utf8Bytes(compact) <= MAX_BACKUP_BYTES };
}

/** `budget-planner-backup-yyyy-mm-dd.json`, named for the local calendar date (not the UTC one). */
export function backupFileName(now: Date = new Date()): string {
  return `budget-planner-backup-${localISODate(now)}.json`;
}

// ---- Reading ----------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An own property only, so nothing is read through the prototype. */
function own(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

/**
 * Checks a backup file's text. Never throws.
 *
 * The text must be JSON for an object with `app` set to BACKUP_APP, an
 * integer `version` from 1 to BACKUP_VERSION, and `transactions` and
 * `budgets` arrays. A higher version is reported as 'newer-version' before the
 * arrays are looked at, since a newer layout may differ. Rows go through the
 * same checks as saved data; the ones that fail are counted in `skipped`.
 * JSON.parse keeps a `"__proto__"` key as a plain property, and only known
 * fields are copied out, so a file can't change any prototype.
 */
export function parseBackup(text: string): BackupParseResult {
  // Some editors add a byte order mark, which JSON.parse rejects.
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (body.trim() === '') return { ok: false, reason: 'empty' };

  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'not-json' };
  }

  if (!isRecord(data) || own(data, 'app') !== BACKUP_APP)
    return { ok: false, reason: 'not-backup' };
  const version = own(data, 'version');
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, reason: 'not-backup' };
  }
  if (version > BACKUP_VERSION) return { ok: false, reason: 'newer-version' };

  const rawTransactions = own(data, 'transactions');
  const rawBudgets = own(data, 'budgets');
  if (!Array.isArray(rawTransactions) || !Array.isArray(rawBudgets))
    return { ok: false, reason: 'not-backup' };

  const transactions = normaliseTransactions(rawTransactions);
  const budgets = normaliseBudgets(rawBudgets);
  const exportedAt = own(data, 'exportedAt');
  return {
    ok: true,
    transactions: transactions.items,
    budgets: budgets.items,
    skipped: transactions.dropped + budgets.dropped,
    exportedAt:
      typeof exportedAt === 'string' && !Number.isNaN(Date.parse(exportedAt)) ? exportedAt : null,
  };
}

// ---- Describing a backup (or the current data) ------------------------------

export interface BackupSummary {
  transactions: number;
  /** Expense categories with a limit above zero, as the Budgets page counts them. */
  budgetLimits: number;
  /** `yyyy-mm` of the oldest and the newest transaction, or null when there are none. */
  firstMonth: string | null;
  lastMonth: string | null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The budget limits the app uses: one per expense category, from its first
 * entry, when above zero (a zero limit means "no limit"). Entries for other
 * names, such as an income category in hand-edited data, are kept but never
 * shown, so they aren't counted. Matches BudgetStore's limitedCategories.
 */
export function countBudgetLimits(budgets: readonly CategoryBudget[]): number {
  return EXPENSE_CATEGORIES.filter(
    (c) => toCents(budgets.find((b) => b.category === c.name)?.limit ?? 0) > 0,
  ).length;
}

/** Counts and the months covered. Months compare as `yyyy-mm` strings, so they order across years. */
export function summariseBackup(
  transactions: readonly Transaction[],
  budgets: readonly CategoryBudget[],
): BackupSummary {
  let firstMonth: string | null = null;
  let lastMonth: string | null = null;
  for (const t of transactions) {
    const month = t.date.slice(0, 7);
    if (firstMonth === null || month < firstMonth) firstMonth = month;
    if (lastMonth === null || month > lastMonth) lastMonth = month;
  }
  return {
    transactions: transactions.length,
    budgetLimits: countBudgetLimits(budgets),
    firstMonth,
    lastMonth,
  };
}

/** "1 transaction", "1,234 transactions". */
export function countPhrase(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

export function transactionsPhrase(n: number): string {
  return countPhrase(n, 'transaction', 'transactions');
}

export function budgetLimitsPhrase(n: number): string {
  return countPhrase(n, 'budget limit', 'budget limits');
}

/** "Nov 2026" for "2026-11". */
export function monthLabel(key: string): string {
  return `${MONTHS[Number(key.slice(5, 7)) - 1]} ${Number(key.slice(0, 4))}`;
}

/** "22 transactions from Nov 2026 to Dec 2026", "3 transactions in Dec 2026" or "No transactions". */
export function transactionsLine(summary: BackupSummary): string {
  const { transactions, firstMonth, lastMonth } = summary;
  if (transactions === 0 || firstMonth === null || lastMonth === null) return 'No transactions';
  const phrase = transactionsPhrase(transactions);
  if (firstMonth === lastMonth) return `${phrase} in ${monthLabel(firstMonth)}`;
  return `${phrase} from ${monthLabel(firstMonth)} to ${monthLabel(lastMonth)}`;
}

/** "7 budget limits", "1 budget limit" or "No budget limits". */
export function budgetLimitsLine(summary: BackupSummary): string {
  return summary.budgetLimits === 0 ? 'No budget limits' : budgetLimitsPhrase(summary.budgetLimits);
}

/** "Dec 3, 2026": the local calendar date of a timestamp, or null when it isn't a date. */
export function formatExportDate(exportedAt: string): string | null {
  const d = new Date(exportedAt);
  if (Number.isNaN(d.getTime())) return null;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

/** "3 entries couldn't be read and will be skipped." */
export function skippedLine(n: number): string {
  return `${countPhrase(n, 'entry', 'entries')} couldn't be read and will be skipped.`;
}

/** True when nothing a restore would replace is saved: no transactions and no budget limits. */
export function isEmptySummary(summary: BackupSummary): boolean {
  return summary.transactions === 0 && summary.budgetLimits === 0;
}

/**
 * The restore dialog's warning, from a summary of what is saved now: "This
 * replaces the 22 transactions and 7 budget limits saved in this browser." A
 * count of zero is left out, and with nothing saved there is nothing to lose.
 */
export function replaceWarning(current: BackupSummary): string {
  const parts: string[] = [];
  if (current.transactions > 0) parts.push(transactionsPhrase(current.transactions));
  if (current.budgetLimits > 0) parts.push(budgetLimitsPhrase(current.budgetLimits));
  if (parts.length === 0) return 'Nothing is saved in this browser yet.';
  return `This replaces the ${parts.join(' and ')} saved in this browser.`;
}

/**
 * "Restored 22 transactions and 7 budget limits." Zero counts read "no …",
 * as in the dialog: "Restored 22 transactions and no budget limits." or
 * "Restored the backup: no transactions and 7 budget limits."
 */
export function restoredMessage(restored: BackupSummary): string {
  const limits =
    restored.budgetLimits === 0 ? 'no budget limits' : budgetLimitsPhrase(restored.budgetLimits);
  if (restored.transactions === 0) return `Restored the backup: no transactions and ${limits}.`;
  return `Restored ${transactionsPhrase(restored.transactions)} and ${limits}.`;
}

/** "Backup downloaded: budget-planner-backup-2026-12-03.json", plus a warning when Restore can't read the file. */
export function downloadedMessage(fileName: string, restorable = true): string {
  const done = `Backup downloaded: ${fileName}`;
  if (restorable) return done;
  return `${done}. It is over 5 MB, so Restore from backup… can't read it. Keep it as a copy of your data.`;
}
