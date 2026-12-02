// Catalog Watch: is the lab behind John's App Store catalog? (from ai-lab/)
//
//   npm run catalog:watch                     the report: exit 0 clean, 1 drift,
//                                             2 when a check could not run
//   npm run catalog:watch -- --json           the same report as JSON
//   npm run catalog:watch -- --stamp <id>[,<id>]
//                                             after re-reading those apps' appNotes
//                                             against their current listings: record
//                                             each description's hash
//   npm run catalog:watch -- --stamp-all      the same for every app with an appNote
//   npm run catalog:watch -- --sync-issue [--dry-run]
//                                             CI: keep the one catalog-watch issue in
//                                             step (GITHUB_TOKEN, GITHUB_REPOSITORY);
//                                             --dry-run makes GET calls only and
//                                             prints the writes it would make
//
// Key-free and GET-only, with no model client (agent-core/catalog-watch.mjs
// says what it reads). --stamp reads only the catalog lookup and writes only
// agent-core/catalog-watch.json: exit 0 when it stamped, 2 when it refused
// (nothing written) or the lookup failed.
//
// With --sync-issue the issue is the signal, so a run that synced exits 0,
// drift or not; one where a check could not run leaves the issue alone and
// exits 2. A failed GitHub call exits 2 too, naming any write that went
// through before it.

import { runWatch, formatReport, exitCodeFor, stampApps } from '../agent-core/catalog-watch.mjs';
import { syncIssue, issueBody } from '../agent-core/catalog-issue.mjs';
import { useFreshLookups } from '../agent-core/tools.mjs';

// Compare with what Apple has now, not whatever edge cache answers first: a
// stamp or a verdict taken from a stale copy disagrees with the next run.
useFreshLookups();

const USAGE = 'usage: node scripts/catalog-watch.mjs [--json | --stamp <id>[,<id>] | --stamp-all | --sync-issue [--dry-run]]';

/** The arguments as one mode, or { error }. Anything unrecognised stops the
 *  run: a mistyped --dry-run must not fall through to a real sync. */
function parseArgs(args) {
  const flags = new Set();
  let stamp = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--stamp' || a.startsWith('--stamp=')) {
      const value = a === '--stamp' ? args[++i] : a.slice('--stamp='.length);
      if (value === undefined || value.startsWith('--')) return { error: '--stamp needs App Store ids, comma-separated' };
      stamp = value.split(',').map((s) => (/^\d{1,16}$/.test(s.trim()) ? Number(s.trim()) : NaN));
      if (!stamp.length || !stamp.every(Number.isSafeInteger)) return { error: `--stamp needs numeric App Store ids, got "${value}"` };
    } else if (['--json', '--stamp-all', '--sync-issue', '--dry-run'].includes(a)) {
      flags.add(a);
    } else {
      return { error: `unknown argument: ${a}` };
    }
  }
  const modes = [stamp ? '--stamp' : null, ...['--json', '--stamp-all', '--sync-issue'].filter((f) => flags.has(f))].filter(Boolean);
  if (modes.length > 1) return { error: `${modes.join(' and ')} can't be combined` };
  if (flags.has('--dry-run') && !flags.has('--sync-issue')) return { error: '--dry-run goes with --sync-issue' };
  if (stamp) return { mode: 'stamp', ids: stamp };
  if (flags.has('--stamp-all')) return { mode: 'stamp-all' };
  if (flags.has('--sync-issue')) return { mode: 'sync', dryRun: flags.has('--dry-run') };
  return { mode: flags.has('--json') ? 'json' : 'report' };
}

async function stamp(opts) {
  let result;
  try {
    result = await stampApps(opts);
  } catch (err) {
    console.error(`Nothing stamped: ${err?.message ?? err}`);
    return 2;
  }
  const { error, stamped, skipped } = result;
  // Refused (an id not in the catalog, no appNote, a broken stamps file):
  // nothing was done, which is 2 like a usage error, never 1 ("drift").
  if (error) {
    console.error(error);
    return 2;
  }
  for (const s of stamped) {
    const was = s.was ? ` (was v${s.was.version} ${s.was.desc}, checked ${s.was.checkedAt})` : ' (first stamp)';
    console.log(`stamped ${s.name} (${s.appId}) v${s.version} ${s.desc}${was}`);
  }
  if (skipped.length) console.log(`no appNote, not stamped: ${skipped.map((a) => `${a.name} (${a.appId})`).join(', ')}`);
  console.log(`\n${stamped.length} stamp(s) written to agent-core/catalog-watch.json: commit it with the appNotes you re-read.`);
  return 0;
}

/** The Actions run that is syncing, as a link for the issue. */
function runUrl(env) {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = env;
  return server && repo && /^\d+$/.test(String(id ?? '')) ? `${server}/${repo}/actions/runs/${id}` : null;
}

async function sync(report, dryRun) {
  const env = process.env;
  let result;
  try {
    result = await syncIssue(report, {
      repo: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
      apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
      dryRun,
      date: report.date,
      runUrl: runUrl(env),
    });
  } catch (err) {
    // Say what did go through: a close or a create is several calls, and the
    // one that failed may not be the first.
    const made = (err?.calls ?? []).filter((c) => c.ok && c.method !== 'GET');
    console.error(`\nIssue sync stopped: ${err?.message ?? err}`);
    console.error(made.length
      ? `Writes this run made before it stopped: ${made.map((c) => `${c.method} ${c.path}`).join(', ')}`
      : 'Nothing was written: the catalog-watch issue is as it was.');
    return 2;
  }
  if (result.action === 'untouched') {
    console.log('\nA check could not run: the catalog-watch issue is left as it was (exit 2).');
    return 2;
  }
  console.log('');
  for (const c of result.calls) console.log(`${c.dryRun ? 'would ' : ''}${c.method} ${c.path}`);
  const n = result.issue;
  // [what it did, what a dry run would do]
  const [done, plan] = {
    created: [`Opened issue #${n}`, 'Dry run, nothing written: it would open a new issue'],
    updated: [`Rewrote the list in issue #${n}`, `Dry run, nothing written: it would rewrite the list in issue #${n}`],
    unchanged: [`Issue #${n} already lists exactly this`, `Dry run: no change, issue #${n} already lists exactly this`],
    closed: [`Closed issue #${n}: nothing left to fix`, `Dry run, nothing written: it would close issue #${n}, nothing left to fix`],
    none: ['Nothing to fix and no issue open', 'Dry run: no change, nothing to fix and no issue open'],
  }[result.action];
  const dupes = result.closed.filter((x) => x !== n);
  console.log(`\n${dryRun ? plan : done}${dupes.length ? ` (duplicates ${dryRun ? 'to close' : 'closed'}: #${dupes.join(', #')})` : ''}.`);
  if (dryRun && (result.action === 'created' || result.action === 'updated')) {
    console.log('\nIssue body it would write:\n');
    console.log(issueBody(report, { date: report.date, runUrl: runUrl(env) }));
  }
  return 0;
}

async function main(args) {
  const parsed = parseArgs(args);
  if (parsed.error) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  if (parsed.mode === 'stamp') return stamp({ ids: parsed.ids });
  if (parsed.mode === 'stamp-all') return stamp({ all: true });

  let report;
  try {
    report = await runWatch();
  } catch (err) {
    // A bug here is not drift: exit 1 would read as "the lab is behind".
    console.error(`Catalog Watch could not run: ${err?.stack ?? err}`);
    return 2;
  }
  if (parsed.mode === 'json') {
    console.log(JSON.stringify(report, null, 2));
    return exitCodeFor(report);
  }
  if (parsed.mode !== 'sync') {
    console.log(formatReport(report));
    return exitCodeFor(report);
  }
  console.log(formatReport(report, { exitCodes: false }));
  return sync(report, parsed.dryRun);
}

// exitCode, not process.exit(): stdout to a pipe is asynchronous on macOS,
// and exit() can cut the report short.
process.exitCode = await main(process.argv.slice(2));
