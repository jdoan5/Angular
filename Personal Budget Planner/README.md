# Personal Budget Planner

A client-side budget tracker built with **Angular 22** (standalone components
and signals). Log income and expenses, set a monthly limit per spending
category, and step through your months on a dashboard. There is no backend:
everything is saved in your browser's `localStorage`.

**Live:** https://personal-budget-planner-five.vercel.app

![The dashboard with sample data: income, expenses, spending by category and budget bars](public/og-image.png)

## What's new (December 2026)

- **Backup and restore.** **Download backup** in the footer saves all your
  transactions and budget limits as a JSON file. **Restore from backup…**
  shows what a file holds and replaces the data in this browser only after you
  confirm. Use it to keep a copy, or to move your data to another browser or
  device.
- **Month view.** ‹ › arrows on the Dashboard and Budgets pages step back
  through earlier months, and "This month" returns to today. While you are on
  the current month it follows the calendar: a tab left open over midnight on
  the 1st, or brought back to the front, moves to the new month.
- **Local dates.** New entries default to today's date where you are. They used
  to default to the UTC date, so an entry made in the evening in the US was
  dated tomorrow (and could land in next month).
- **Sample data is labelled.** A banner says when you are looking at sample
  data. **Start fresh** removes all transactions and keeps the budget limits;
  **Dismiss** hides the banner. The sample covers this month and last month,
  and nothing is dated after today.
- **Safer saving.** A change made in another tab is picked up instead of being
  overwritten. Saved data that can't be read is set aside, not replaced with
  sample data. The app tells you when the browser refuses to save.
- **Exact money math.** Totals are added up in whole cents, so a category that
  hits its limit exactly is not shown as over budget.
- **Budgets summary.** Spending is compared with the limits only for categories
  that have a limit; spending in other categories is listed as "Unbudgeted".
- **Accessibility.** Add/Edit is a modal dialog (focus moves into it, Escape
  closes it, focus returns to the button that opened it). The type toggle and
  filters announce their state, each limit field has its own name, the current
  page is marked in the navigation, focus moves to the page heading after
  navigation, and text colours meet WCAG AA contrast.
- **Brand and link previews.** A pie-chart mark replaces the old symbol in the
  header, the favicon and the home-screen icon. Shared links show a title, a
  description and a screenshot of the dashboard.
- **Tests gate deploys.** Vercel runs the test suite before every build.

## Features

- **Dashboard**: income, expenses, net and savings rate for the selected month,
  an SVG donut of spending by category, budget progress, recent activity, and
  the all-time net.
- **Transactions**: add, edit and delete income and expenses, filter by type,
  and search. The dashboard's "Add transaction" button opens the form directly.
- **Budgets**: a monthly limit per expense category, with spent-vs-limit bars
  that turn red when a category goes over.
- **Backup**: download all your data as a JSON file, and restore it here or in
  another browser (see [Backup and restore](#backup-and-restore)).

## How your data is stored

- Everything lives in this browser's `localStorage` under `pbp.transactions`,
  `pbp.budgets` and `pbp.ui` (whether the sample banner was dismissed). Nothing
  is sent to a server, and there is no account or sync. **Download backup** is
  how you keep a copy outside the browser.
- The first visit saves sample data (ids starting with `seed-`) and starter
  limits. After Start fresh, or after you delete every transaction, the empty
  list stays empty; the samples never come back on their own.
- If a saved value can't be read, the original text is copied to a key ending
  in `.corrupt` (for example `pbp.transactions.corrupt`) and the app starts
  from what it could read.
- The Inter font is loaded from Google Fonts, so Google sees each visitor's IP
  address. Self-hosting the font is planned.

## Backup and restore

- **Download backup** (in the footer) saves a file named
  `budget-planner-backup-yyyy-mm-dd.json`, dated with your local date. It is
  plain, indented JSON with five fields: `app` (`personal-budget-planner`),
  `version` (`1`), `exportedAt` (when it was made, in UTC), `transactions` and
  `budgets`. A very large history is written without the indentation, so the
  file stays under the 5 MB limit below.
- **Restore from backup…** opens a file picker. Before anything changes, a
  dialog shows what the file holds: how many transactions and from which
  months, how many budget limits, when it was made, and how many entries
  couldn't be read and will be skipped. **Replace my data** then replaces
  every transaction and budget limit saved in this browser; **Download current
  data first** saves a backup of what is there now; **Cancel** changes
  nothing.
- The dismissed-banner setting (`pbp.ui`) isn't in the file and isn't changed
  by a restore.
- Files over 5 MB are refused, and so are files made by another app or by a
  newer version of this one. A file this app makes is almost always under
  5 MB. The exception is a history near the browser's storage limit (tens of
  thousands of transactions) whose descriptions are mostly accented or
  non-Latin text, such as Vietnamese or Chinese: those characters take 2 or 3
  bytes in the file but count as 1 in the browser. Download backup then says
  that Restore can't read the file; keep it as a copy of your data.
- The file holds your financial entries in plain text. Keep it somewhere
  private, and don't share it unless you mean to.

## Limitations

- **One browser only.** Other browsers, other devices and private windows don't
  see your data, and clearing this site's data deletes it. Download a backup
  to keep a copy, and restore it in another browser to move your data there.
  Nothing is backed up automatically.
- **US dollars only.** Amounts are shown as USD; there is no currency setting.
  Each amount and limit must be under $1,000,000,000.
- **Limits are the same every month.** A budget limit applies to every month;
  there are no per-month limits.
- **Old sample rows keep their dates.** Sample data saved by an earlier version
  is left as it was. Start fresh clears it.
- No recurring transactions or CSV import.

## Architecture

- `services/budget-store.ts`: the single source of truth. Holds transactions
  and budgets in signals, derives every total with `computed` (in whole cents),
  saves each change, listens for changes from other tabs, and owns month
  navigation.
- `services/storage.ts`: JSON wrapper around `localStorage` that reports
  problems through a `problem` signal and keeps a copy of unreadable data.
- `services/normalise.ts`: checks saved rows before they are used.
  `services/seed.ts`: the sample data.
- `services/backup.ts`: writes and checks backup files, and builds the text
  the restore dialog shows (pure functions, no Angular).
- `utils/`: local-date and month helpers (`dates.ts`), cents math
  (`money.ts`) and id generation (`ids.ts`).
- `models/`: `Transaction`, `CategoryBudget`, and the category list (names,
  colours, emoji).
- `components/`: `dashboard`, `transactions` and `budgets` (lazy-loaded
  routes), the `transaction-form` dialog, `month-switcher`, a
  dependency-free `donut-chart`, and `backup` (the footer's download and
  restore buttons and the restore dialog).
- `app.ts`: the shell (header, notices, footer) and focus handling after
  navigation.
- Styling is hand-written SCSS with design tokens in `src/styles.scss`.

## Development

Requires Node `^22.22.3`, `^24.15.0` or `>=26` (Angular 22's range).

```bash
npm install
npm start          # ng serve → http://localhost:4200
npm run build      # production build
npm test           # Vitest in watch mode
npm run test:ci    # one run, as CI and Vercel do
```

## Tests

Unit tests use Vitest with jsdom through Angular's `@angular/build:unit-test`
builder; specs sit next to the code they test. Much of the logic depends on the
local time zone (what "today" and "this month" are), so run the suite in more
than one zone before pushing date changes:

```bash
TZ=America/New_York npm run test:ci
TZ=Europe/Berlin npm run test:ci
TZ=Asia/Tokyo npm run test:ci
```

GitHub Actions runs the suite in America/Los_Angeles, America/New_York, UTC
(the zone Vercel builds in), Europe/Berlin and Asia/Tokyo on every pull request
and every push to `main` that touches this app
(`.github/workflows/personal-budget-planner.yml`), then builds it.

## Deploy

Vercel deploys `main` automatically. Its build command (in `vercel.json`) is
`npm run test:ci && npm run build`, so a failing test fails the build and the
previous deployment stays live.

Paths without a file extension get `index.html`; a missing file gets a 404.
`.js` and `.css` files are cached for one day, not for a year with
`immutable`: the same header is also sent with a 404 for a missing file, and a
short lifetime means a cached 404 runs out (for example, after a rollback
brings that file back).

The icons (`favicon.ico`, `apple-touch-icon.png`) are drawn from the same
shapes as `public/favicon.svg`. `public/og-image.png`, the link-preview image,
is a 1200×630 screenshot of the dashboard with the sample data.
