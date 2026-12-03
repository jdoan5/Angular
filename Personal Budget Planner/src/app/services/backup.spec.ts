import { CategoryBudget } from '../models/budget';
import { Transaction } from '../models/transaction';
import {
  BACKUP_APP,
  BACKUP_FAILURE_MESSAGES,
  BACKUP_VERSION,
  BackupFailure,
  backupFileName,
  backupFileText,
  budgetLimitsLine,
  budgetLimitsPhrase,
  countBudgetLimits,
  createBackup,
  downloadedMessage,
  formatExportDate,
  isEmptySummary,
  MAX_BACKUP_BYTES,
  monthLabel,
  parseBackup,
  replaceWarning,
  RESTORE_NOT_SAVED_MESSAGE,
  restoredMessage,
  serializeBackup,
  skippedLine,
  summariseBackup,
  transactionsLine,
  transactionsPhrase,
  utf8Bytes,
} from './backup';
import { seedBudgets, seedTransactions } from './seed';

// Times are built with local constructors, so every assertion holds in any
// time zone. CI runs this file under several TZ values.
const DEC_3_NOON = new Date(2026, 11, 3, 12, 0);

function tx(over: Partial<Transaction> = {}): Transaction {
  return {
    id: 't1',
    type: 'expense',
    amount: 10,
    category: 'Food',
    description: '',
    date: '2026-12-03',
    ...over,
  };
}

/** The text of a backup file with these fields (version 1 and our app name unless replaced). */
function fileText(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: BACKUP_APP,
    version: 1,
    exportedAt: DEC_3_NOON.toISOString(),
    transactions: [],
    budgets: [],
    ...fields,
  });
}

describe('createBackup', () => {
  afterEach(() => vi.useRealTimers());

  it('holds the app name, the version, the time in UTC ISO form, and copies of both lists', () => {
    const transactions = [tx()];
    const budgets: CategoryBudget[] = [{ category: 'Food', limit: 300 }];
    const backup = createBackup(transactions, budgets, DEC_3_NOON);
    expect(backup).toEqual({
      app: 'personal-budget-planner',
      version: 1,
      exportedAt: DEC_3_NOON.toISOString(),
      transactions,
      budgets,
    });
    expect(Object.keys(backup)).toEqual([
      'app',
      'version',
      'exportedAt',
      'transactions',
      'budgets',
    ]);
    expect(backup.transactions).not.toBe(transactions);
    expect(backup.budgets).not.toBe(budgets);
  });

  it('uses the version and app constants, and a 5 MB limit', () => {
    expect(BACKUP_APP).toBe('personal-budget-planner');
    expect(BACKUP_VERSION).toBe(1);
    expect(MAX_BACKUP_BYTES).toBe(5 * 1024 * 1024);
  });

  it('defaults to now', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DEC_3_NOON);
    expect(createBackup([], []).exportedAt).toBe(DEC_3_NOON.toISOString());
  });
});

describe('serializeBackup', () => {
  it('writes indented JSON with a final newline', () => {
    const text = serializeBackup(createBackup([], [], DEC_3_NOON));
    expect(text.endsWith('}\n')).toBe(true);
    expect(text).toContain('\n  "app": "personal-budget-planner",\n');
  });

  it('round-trips through parseBackup to the same data', () => {
    const transactions = seedTransactions(DEC_3_NOON);
    const budgets = seedBudgets();
    const parsed = parseBackup(serializeBackup(createBackup(transactions, budgets, DEC_3_NOON)));
    expect(parsed).toEqual({
      ok: true,
      transactions,
      budgets,
      skipped: 0,
      exportedAt: DEC_3_NOON.toISOString(),
    });
  });
});

describe('backupFileText', () => {
  /** `count` transactions with this description and unique ids. */
  function rows(count: number, description: string): Transaction[] {
    return Array.from({ length: count }, (_, i) =>
      tx({ id: `t${i}`, description, amount: 12.34, date: '2026-11-15' }),
    );
  }

  it('counts UTF-8 bytes, as a file size does', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('é')).toBe(2);
    expect(utf8Bytes('ữ')).toBe(3);
    expect(utf8Bytes('食')).toBe(3);
    expect(utf8Bytes('😀')).toBe(4);
  });

  it('is the indented text when that is under the limit', () => {
    const backup = createBackup(seedTransactions(DEC_3_NOON), seedBudgets(), DEC_3_NOON);
    expect(backupFileText(backup)).toEqual({ text: serializeBackup(backup), restorable: true });
  });

  it('drops the indentation when that keeps a large history under the limit', () => {
    // About 5.7 MB indented and 3.9 MB without, from about 3.9 million
    // characters in the browser's storage (which holds about 5 million).
    const backup = createBackup(rows(30_000, 'Groceries at the corner store'), [], DEC_3_NOON);
    expect(utf8Bytes(serializeBackup(backup))).toBeGreaterThan(MAX_BACKUP_BYTES);

    const { text, restorable } = backupFileText(backup);
    expect(restorable).toBe(true);
    expect(text).toBe(JSON.stringify(backup) + '\n');
    expect(utf8Bytes(text)).toBeLessThanOrEqual(MAX_BACKUP_BYTES);
    const parsed = parseBackup(text);
    expect(parsed.ok && parsed.transactions).toEqual(backup.transactions);
  });

  it('says when even the compact text is over the limit (long non-Latin descriptions)', () => {
    // 200 characters of 3 bytes each: about 5.6 MB in the file, about 2.4
    // million characters in the browser's storage.
    const backup = createBackup(rows(8_000, '食'.repeat(200)), [], DEC_3_NOON);
    const { text, restorable } = backupFileText(backup);
    expect(restorable).toBe(false);
    expect(text).toBe(JSON.stringify(backup) + '\n');
    expect(utf8Bytes(text)).toBeGreaterThan(MAX_BACKUP_BYTES);
  });
});

describe('backupFileName', () => {
  afterEach(() => vi.useRealTimers());

  it('uses the local date late in the evening (UTC may already be tomorrow)', () => {
    expect(backupFileName(new Date(2026, 11, 3, 23, 30))).toBe(
      'budget-planner-backup-2026-12-03.json',
    );
  });

  it('uses the local date just after midnight (UTC may still be yesterday)', () => {
    expect(backupFileName(new Date(2026, 11, 4, 0, 30))).toBe(
      'budget-planner-backup-2026-12-04.json',
    );
  });

  it('pads month and day, and defaults to now', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2027, 0, 5, 23, 59, 59));
    expect(backupFileName()).toBe('budget-planner-backup-2027-01-05.json');
  });
});

describe('parseBackup', () => {
  describe('refuses', () => {
    it.each([
      ['an empty file', '', 'empty'],
      ['a file of only whitespace', '  \n\t ', 'empty'],
      ['text that is not JSON', 'date,amount\n2026-12-01,10', 'not-json'],
      ['cut-off JSON', '{"app":"personal-budget-planner","version":1,"transactions":[', 'not-json'],
      ['a JSON array', '[]', 'not-backup'],
      ['JSON null', 'null', 'not-backup'],
      ['a JSON number', '42', 'not-backup'],
      ['a JSON string', '"personal-budget-planner"', 'not-backup'],
      ["another app's file", fileText({ app: 'other-app' }), 'not-backup'],
      ['a file without an app name', fileText({ app: undefined }), 'not-backup'],
      ['a file without transactions', fileText({ transactions: undefined }), 'not-backup'],
      ['a file whose transactions are not a list', fileText({ transactions: {} }), 'not-backup'],
      ['a file without budgets', fileText({ budgets: undefined }), 'not-backup'],
      ['a file whose budgets are not a list', fileText({ budgets: 'Food' }), 'not-backup'],
    ])('%s', (_name, text, reason) => {
      expect(parseBackup(text)).toEqual({ ok: false, reason });
    });
  });

  describe('version', () => {
    it.each([
      ['missing', undefined, 'not-backup'],
      ['0', 0, 'not-backup'],
      ['-1', -1, 'not-backup'],
      ['1.5', 1.5, 'not-backup'],
      ['the string "1"', '1', 'not-backup'],
      ['null', null, 'not-backup'],
      ['2', 2, 'newer-version'],
      ['99', 99, 'newer-version'],
    ])('%s', (_name, version, reason) => {
      expect(parseBackup(fileText({ version }))).toEqual({ ok: false, reason });
    });

    it('accepts 1', () => {
      expect(parseBackup(fileText({ version: 1 })).ok).toBe(true);
    });

    it('reports a newer version even when its layout is different', () => {
      expect(parseBackup(fileText({ version: 2, transactions: undefined, entries: [] }))).toEqual({
        ok: false,
        reason: 'newer-version',
      });
    });
  });

  it('accepts a file that starts with a byte order mark', () => {
    expect(fileText().startsWith('{')).toBe(true);
    expect(parseBackup('\uFEFF' + fileText()).ok).toBe(true);
  });

  it('accepts empty lists', () => {
    expect(parseBackup(fileText())).toEqual({
      ok: true,
      transactions: [],
      budgets: [],
      skipped: 0,
      exportedAt: DEC_3_NOON.toISOString(),
    });
  });

  it('drops rows that fail the usual checks and counts them as skipped', () => {
    const parsed = parseBackup(
      fileText({
        transactions: [
          tx({ id: 'ok' }),
          { ...tx({ id: 'no-date' }), date: undefined },
          tx({ id: 'bad-date', date: '2026-02-30' }),
          tx({ id: 'zero', amount: 0 }),
          tx({ id: 'ok' }), // repeated id
          'not a row',
        ],
        budgets: [
          { category: 'Food', limit: 300 },
          { category: 'Food', limit: 5 },
          { category: 'Health', limit: -1 },
        ],
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      transactions: [tx({ id: 'ok' })],
      budgets: [{ category: 'Food', limit: 300 }],
      skipped: 7,
      exportedAt: DEC_3_NOON.toISOString(),
    });
  });

  it('rounds amounts to cents and fills in a missing category, like saved data', () => {
    const parsed = parseBackup(
      fileText({
        transactions: [{ id: 'a', type: 'income', amount: '250.505', date: '2026-12-02' }],
      }),
    );
    expect(parsed.ok && parsed.transactions).toEqual([
      {
        id: 'a',
        type: 'income',
        amount: 250.51,
        category: 'Other',
        description: '',
        date: '2026-12-02',
      },
    ]);
  });

  it.each([
    ['not a date', 'yesterday'],
    ['an empty string', ''],
    ['a number', 1764763200000],
    ['missing', undefined],
  ])('returns exportedAt as null when it is %s', (_name, exportedAt) => {
    const parsed = parseBackup(fileText({ exportedAt }));
    expect(parsed.ok && parsed.exportedAt).toBeNull();
  });

  it('never lets "__proto__" in a file change a prototype', () => {
    const text =
      '{"__proto__": {"polluted": "yes", "app": "personal-budget-planner"},' +
      ' "app": "personal-budget-planner", "version": 1,' +
      ' "transactions": [{"__proto__": {"polluted": "yes"}, "id": "a", "type": "expense", "amount": 5, "date": "2026-12-01"},' +
      '                  {"__proto__": {"id": "b", "type": "expense", "amount": 5, "date": "2026-12-01"}}],' +
      ' "budgets": [{"__proto__": {"polluted": "yes"}, "category": "Food", "limit": 100}]}';
    const parsed = parseBackup(text);

    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(([] as { polluted?: unknown }).polluted).toBeUndefined();
    expect(parsed).toEqual({
      ok: true,
      transactions: [
        {
          id: 'a',
          type: 'expense',
          amount: 5,
          category: 'Other',
          description: '',
          date: '2026-12-01',
        },
      ],
      budgets: [{ category: 'Food', limit: 100 }],
      // A row whose fields are only under "__proto__" has none of its own.
      skipped: 1,
      exportedAt: null,
    });
    if (!parsed.ok) return;
    expect(Object.getPrototypeOf(parsed.transactions[0])).toBe(Object.prototype);
    expect(Object.getPrototypeOf(parsed.budgets[0])).toBe(Object.prototype);
    expect((parsed.transactions[0] as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('does not take the app name from "__proto__"', () => {
    const text =
      '{"__proto__": {"app": "personal-budget-planner"}, "version": 1, "transactions": [], "budgets": []}';
    expect(parseBackup(text)).toEqual({ ok: false, reason: 'not-backup' });
  });
});

describe('failure messages', () => {
  const notABackup =
    "This file isn't a Budget Planner backup. Choose a file made with Download backup.";

  it.each<[BackupFailure, string]>([
    ['empty', notABackup],
    ['not-json', notABackup],
    ['not-backup', notABackup],
    [
      'newer-version',
      'This backup was made by a newer version of Budget Planner. Reload the page and try again.',
    ],
    ['too-large', 'This file is too large to be a Budget Planner backup.'],
    ['unreadable', "The file couldn't be read. Try choosing it again."],
  ])('%s', (reason, message) => {
    expect(BACKUP_FAILURE_MESSAGES[reason]).toBe(message);
  });

  it('has the message for a restore that could not be saved', () => {
    expect(RESTORE_NOT_SAVED_MESSAGE).toBe(
      "Restored, but this browser didn't save it. It may be gone after a reload.",
    );
  });
});

describe('summaries', () => {
  it('counts only budgets with a limit above zero', () => {
    expect(
      countBudgetLimits([
        { category: 'Food', limit: 300 },
        { category: 'Health', limit: 0 },
        { category: 'Other', limit: 0.01 },
      ]),
    ).toBe(2);
  });

  it('counts only expense categories, once each, like the Budgets page', () => {
    // Income and unknown names can be in hand-edited data; the app never shows their limits.
    expect(
      countBudgetLimits([
        { category: 'Food', limit: 300 },
        { category: 'Salary', limit: 100 },
        { category: 'Pets', limit: 50 },
        { category: 'Food', limit: 20 },
      ]),
    ).toBe(1);
    // The first entry for a category is the one used.
    expect(
      countBudgetLimits([
        { category: 'Food', limit: 0 },
        { category: 'Food', limit: 20 },
      ]),
    ).toBe(0);
  });

  it('finds the first and last month across a year boundary, whatever the order', () => {
    const summary = summariseBackup(
      [
        tx({ date: '2026-01-15' }),
        tx({ date: '2025-11-30' }),
        tx({ date: '2026-02-01' }),
        tx({ date: '2025-12-31' }),
      ],
      [{ category: 'Food', limit: 300 }],
    );
    expect(summary).toEqual({
      transactions: 4,
      budgetLimits: 1,
      firstMonth: '2025-11',
      lastMonth: '2026-02',
    });
    expect(transactionsLine(summary)).toBe('4 transactions from Nov 2025 to Feb 2026');
  });

  it('has no months without transactions', () => {
    const summary = summariseBackup([], []);
    expect(summary).toEqual({
      transactions: 0,
      budgetLimits: 0,
      firstMonth: null,
      lastMonth: null,
    });
    expect(transactionsLine(summary)).toBe('No transactions');
    expect(budgetLimitsLine(summary)).toBe('No budget limits');
  });

  it('says "in" for transactions within one month', () => {
    expect(transactionsLine(summariseBackup([tx()], []))).toBe('1 transaction in Dec 2026');
    expect(transactionsLine(summariseBackup([tx(), tx({ date: '2026-12-31' })], []))).toBe(
      '2 transactions in Dec 2026',
    );
  });

  it('pluralises, with thousands separators', () => {
    expect(transactionsPhrase(0)).toBe('0 transactions');
    expect(transactionsPhrase(1)).toBe('1 transaction');
    expect(transactionsPhrase(2)).toBe('2 transactions');
    expect(transactionsPhrase(1234)).toBe('1,234 transactions');
    expect(budgetLimitsPhrase(1)).toBe('1 budget limit');
    expect(budgetLimitsPhrase(7)).toBe('7 budget limits');
    expect(
      budgetLimitsLine({ transactions: 0, budgetLimits: 1, firstMonth: null, lastMonth: null }),
    ).toBe('1 budget limit');
    expect(skippedLine(1)).toBe("1 entry couldn't be read and will be skipped.");
    expect(skippedLine(3)).toBe("3 entries couldn't be read and will be skipped.");
  });

  it('labels months', () => {
    expect(monthLabel('2026-01')).toBe('Jan 2026');
    expect(monthLabel('2025-12')).toBe('Dec 2025');
  });

  it('gives the local date a backup was made, near midnight in any zone', () => {
    expect(formatExportDate(new Date(2026, 11, 3, 23, 30).toISOString())).toBe('Dec 3, 2026');
    expect(formatExportDate(new Date(2026, 11, 4, 0, 30).toISOString())).toBe('Dec 4, 2026');
    expect(formatExportDate('not a date')).toBeNull();
  });

  it('builds the warning and the status messages', () => {
    const current = summariseBackup(seedTransactions(DEC_3_NOON), seedBudgets());
    expect(replaceWarning(current)).toBe(
      'This replaces the 22 transactions and 7 budget limits saved in this browser.',
    );
    expect(isEmptySummary(current)).toBe(false);
    expect(
      restoredMessage({
        transactions: 1,
        budgetLimits: 1,
        firstMonth: '2026-12',
        lastMonth: '2026-12',
      }),
    ).toBe('Restored 1 transaction and 1 budget limit.');
    expect(downloadedMessage('budget-planner-backup-2026-12-03.json')).toBe(
      'Backup downloaded: budget-planner-backup-2026-12-03.json',
    );
    expect(downloadedMessage('budget-planner-backup-2026-12-03.json', false)).toBe(
      'Backup downloaded: budget-planner-backup-2026-12-03.json. It is over 5 MB, so ' +
        "Restore from backup… can't read it. Keep it as a copy of your data.",
    );
  });

  describe('zero counts', () => {
    const summary = (transactions: number, budgetLimits: number) => ({
      transactions,
      budgetLimits,
      firstMonth: transactions ? '2026-12' : null,
      lastMonth: transactions ? '2026-12' : null,
    });

    it('leaves a zero count out of the warning, and says when nothing is saved', () => {
      expect(replaceWarning(summary(22, 0))).toBe(
        'This replaces the 22 transactions saved in this browser.',
      );
      expect(replaceWarning(summary(0, 1))).toBe(
        'This replaces the 1 budget limit saved in this browser.',
      );
      expect(replaceWarning(summary(0, 0))).toBe('Nothing is saved in this browser yet.');
      expect(isEmptySummary(summary(0, 0))).toBe(true);
      expect(isEmptySummary(summary(0, 1))).toBe(false);
      expect(isEmptySummary(summary(1, 0))).toBe(false);
    });

    it('says "no …" for a zero count after a restore, as the dialog does', () => {
      expect(restoredMessage(summary(2, 0))).toBe('Restored 2 transactions and no budget limits.');
      expect(restoredMessage(summary(0, 7))).toBe(
        'Restored the backup: no transactions and 7 budget limits.',
      );
      expect(restoredMessage(summary(0, 0))).toBe(
        'Restored the backup: no transactions and no budget limits.',
      );
    });
  });
});
