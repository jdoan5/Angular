// One GitHub issue that says, app by app, what the lab is missing, kept in
// step with Catalog Watch by `npm run catalog:watch -- --sync-issue`, which
// .github/workflows/catalog-watch.yml runs daily. The issue is the signal,
// not a red run: drift opens it (its one notification), a changed list
// rewrites its body (an edit notifies nobody), and a clean run closes it
// with one short comment. When a check could not run, nothing is touched.
//
// Plain fetch on the REST API with the job's GITHUB_TOKEN (issues: write):
// no new dependency, and every call goes through one function, so a dry run
// can't make a write by accident.
//
// The body carries app names (escaped), ids, commits, commands and file
// paths, never listing text: descriptions and release notes are store copy,
// and a repo issue is the wrong place to republish or render them.

import { createHash } from 'node:crypto';
import { AREAS } from './catalog-watch.mjs';

export const LABEL = 'catalog-watch';
export const ISSUE_TITLE = 'Catalog Watch: the lab is behind the App Store catalog';
const LABEL_COLOR = 'c5def5';
const LABEL_DESCRIPTION = 'Daily Catalog Watch: what the AI Lab is missing from the App Store catalog';
const API_TIMEOUT_MS = 15_000;

const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
// https anywhere (GitHub Enterprise serves /api/v3), plain http only on this
// machine (the tests' fake API): the token never crosses a network in clear.
const API = /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._/-]*)?|http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?)$/;
const RUN_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/actions\/runs\/\d{1,20}$/;
const DIGEST = /<!-- catalog-watch digest=([0-9a-f]{12}) -->/;

// ---------------------------------------------------------------- the body

// Word joiner: invisible when rendered, and it breaks what GitHub would
// otherwise turn into a link or a notification (@user, #123, a bare URL).
const WJ = '⁠';

/** An app name as inert markdown: one line, every markdown character
 *  escaped, HTML as text, and no @mention, #reference, GH-reference, commit
 *  SHA or autolink. Names come from Apple's catalog, so they are data, never
 *  markup. GitHub links references in the rendered text, after backslash
 *  escapes are gone, so those get a word joiner instead. */
export function escapeMarkdown(s) {
  return String(s ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[\\`*_{}[\]()#+\-.!|~]/g, '\\$&')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[@#]/g, `$&${WJ}`)
    .replace(/:\/\//g, `:${WJ}//`)
    .replace(/\bwww\\\./gi, (m) => `${m.slice(0, 3)}${WJ}${m.slice(3)}`)
    .replace(/\bgh(?=\\-\d)/gi, `$&${WJ}`)
    .replace(/\b[0-9a-f](?=[0-9a-f]{6,39}\b)/gi, `$&${WJ}`);
}

/** Item and fix text: written by catalog-watch.mjs from its own words, ids,
 *  title words and sanitized versions, with code spans meant as markdown.
 *  Still one line, no HTML and no mention. */
const safeText = (s) => String(s ?? '')
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/@/g, `@${WJ}`);

const dateToken = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d ?? '')) ? d : 'today');
const runLink = (url) => (RUN_URL.test(String(url ?? '')) ? `[this run](${url})` : 'a local run');
const digestOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12);
const digestIn = (body) => DIGEST.exec(String(body ?? ''))?.[1] ?? null;

// GitHub refuses a body over 65,536 characters (HTTP 422), which would
// freeze the issue on the day the lab is furthest behind. The list stops
// well short of that and says how many more there are.
export const MAX_ITEMS = 150;
const MAX_CHARS = 60_000;

/** The checklist: drift items only, grouped by area (info items are known
 *  and fine), at most `maxItems` of them and `maxChars` in all. */
export function issueContent(report, { maxItems = MAX_ITEMS, maxChars = MAX_CHARS } = {}) {
  const drift = report.findings.filter((f) => f.severity === 'drift');
  const n = drift.length;
  const lines = [
    `Catalog Watch found ${n} thing${n === 1 ? '' : 's'} the AI Lab is missing from John's App Store catalog, or behind on in its deploys. Each line names the app (or the deploy) and the command or file that fixes it.`,
    '',
    'Commands run from `ai-lab/`, and paths are under it; `npm run catalog:watch` prints the same list locally. A daily run rewrites this list when it changes and closes the issue once nothing is left.',
  ];
  let size = lines.join('\n').length;
  let shown = 0;
  fill: for (const area of Object.keys(AREAS)) {
    const items = drift.filter((f) => f.area === area);
    for (const [i, f] of items.entries()) {
      const app = f.appId ? `**${escapeMarkdown(f.name || 'unnamed app')}** (${Number(f.appId)}): ` : '';
      const entry = [...(i === 0 ? ['', `### ${AREAS[area]}`, ''] : []), `- [ ] ${app}${safeText(f.item)}`, `  Fix: ${safeText(f.fix)}`];
      const add = entry.join('\n').length + 1;
      if (shown === maxItems || size + add > maxChars) break fill;
      lines.push(...entry);
      size += add;
      shown++;
    }
  }
  if (shown < n) lines.push('', `…and ${n - shown} more: run \`npm run catalog:watch\` locally for the whole list.`);
  return lines.join('\n');
}

/** What a run compares to decide whether the issue changed: the whole
 *  checklist, uncapped, so an item past the cap still counts. */
const contentDigest = (report) => digestOf(issueContent(report, { maxItems: Infinity, maxChars: Infinity }));

/** The whole body: the checklist, when it last changed and by which run,
 *  and a digest of the checklist for the next run to compare. */
export function issueBody(report, { date, runUrl } = {}) {
  return [
    issueContent(report),
    '',
    '---',
    `List last changed ${dateToken(date)} by ${runLink(runUrl)}.`,
    `<!-- catalog-watch digest=${contentDigest(report)} -->`,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- the sync

// A token is one line of printable ASCII. Anything else makes fetch throw an
// error that quotes the whole Authorization header, token included. The cap
// is only a sanity bound: Actions' GITHUB_TOKEN is longer than 255 characters
// (a 255 cap rejected the real one on the first run, 2026-12-02).
const TOKEN = /^[\x21-\x7e]{1,8192}$/;
// The label listing follows GitHub's pages up to this many: the issues API
// lists pull requests too, so 100 labelled PRs ahead of the issue would hide
// it on page one, and the run would open a second issue every day.
const MAX_PAGES = 10;

/**
 * Bring the one open catalog-watch issue in line with `report`:
 *   error  -> nothing read or written ('untouched')
 *   drift  -> create it (and the label, if missing) when none is open, else
 *             rewrite its body only when the checklist changed
 *             ('created', 'updated', 'unchanged')
 *   clean  -> close every open one with one short comment ('closed', or
 *             'none' when there was nothing to close)
 * Several open ones: the oldest is kept, the rest closed as duplicates.
 *
 * Returns { action, issue, closed, calls }, where calls lists every API call
 * made (ok: true once it succeeded) or, with dryRun, planned: a dry run sends
 * GETs only (with no token it reads a public repo anonymously) and records
 * each write it would make. Throws on any failed call, so the job goes red
 * instead of guessing; the error carries `calls`, so the caller can say
 * which writes went through before it stopped.
 */
export async function syncIssue(report, opts = {}) {
  const { repo, token, apiUrl = 'https://api.github.com', dryRun = false, date, runUrl, fetchImpl = (...a) => fetch(...a) } = opts;
  if (report?.status === 'error') return { action: 'untouched', issue: null, closed: [], calls: [] };
  if (report?.status !== 'drift' && report?.status !== 'clean') throw new Error('not a Catalog Watch report');
  if (!REPO.test(String(repo ?? ''))) throw new Error('GITHUB_REPOSITORY must be owner/repo');
  const api = String(apiUrl).replace(/\/+$/, '');
  if (!API.test(api)) throw new Error(`refusing GitHub API URL ${api}`);
  if (!token && !dryRun) throw new Error('GITHUB_TOKEN is not set (only --dry-run runs without one)');
  if (token && !TOKEN.test(token)) throw new Error('GITHUB_TOKEN is malformed (not one line of printable ASCII); its value is not printed');

  const calls = [];
  try {
    return await sync(report, { repo, token, api, dryRun, date, runUrl, fetchImpl, calls });
  } catch (err) {
    err.calls = calls;
    throw err;
  }
}

async function sync(report, { repo, token, api, dryRun, date, runUrl, fetchImpl, calls }) {
  // The only door to the API. A dry run records a write and returns before
  // fetch, so no flag elsewhere can let one through. `paged` also returns
  // the path of the next page.
  const call = async (method, path, body = null, { missingOk = false, paged = false } = {}) => {
    const planned = dryRun && method !== 'GET';
    const entry = { method, path, ...(body ? { body } : {}), ...(planned ? { dryRun: true } : {}) };
    calls.push(entry);
    if (planned) return null;
    const res = await fetchImpl(`${api}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'ai-lab-catalog-watch',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (missingOk && res.status === 404) {
      await res.body?.cancel();
      entry.ok = true;
      return null;
    }
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
      throw new Error(`GitHub ${method} ${path} answered HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const data = res.status === 204 ? null : await res.json();
    entry.ok = true;
    return paged ? { data, next: nextPage(res.headers.get('link'), api) } : data;
  };

  const issues = `/repos/${repo}/issues`;
  const listed = [];
  let page = `${issues}?labels=${LABEL}&state=open&sort=created&direction=asc&per_page=100`;
  for (let n = 0; page; n++) {
    if (n === MAX_PAGES) throw new Error(`more than ${MAX_PAGES * 100} open issues and pull requests carry the ${LABEL} label: close the extra ones by hand`);
    const { data, next } = await call('GET', page, null, { paged: true });
    if (!Array.isArray(data)) throw new Error('GitHub did not answer with a list of issues');
    listed.push(...data);
    page = next;
  }
  // A labelled PR is not the issue. Numbers grow with creation, so the
  // lowest is the oldest.
  const open = listed.filter((i) => !i?.pull_request && Number.isSafeInteger(i?.number)).sort((a, b) => a.number - b.number);
  const [keep, ...dupes] = open;
  const closed = [];
  // Closed first, then the comment: a close that keeps failing must not
  // leave one more comment, and one more notification, every day.
  const close = async (number, comment, reason) => {
    await call('PATCH', `${issues}/${number}`, { state: 'closed', state_reason: reason });
    closed.push(number);
    await call('POST', `${issues}/${number}/comments`, { body: comment });
  };

  if (report.status === 'clean') {
    for (const i of open) {
      await close(i.number, `Caught up on ${dateToken(date)}: Catalog Watch found nothing to fix (${runLink(runUrl)}).`, 'completed');
    }
    return { action: open.length ? 'closed' : 'none', issue: keep?.number ?? null, closed, calls };
  }

  for (const i of dupes) await close(i.number, `Duplicate of #${keep.number}: Catalog Watch keeps one issue open.`, 'not_planned');
  const body = issueBody(report, { date, runUrl });
  if (!keep) {
    // Created only here: a label nobody uses would sit in the repo for nothing.
    if (!(await call('GET', `/repos/${repo}/labels/${LABEL}`, null, { missingOk: true }))) {
      await call('POST', `/repos/${repo}/labels`, { name: LABEL, color: LABEL_COLOR, description: LABEL_DESCRIPTION });
    }
    const created = await call('POST', issues, { title: ISSUE_TITLE, body, labels: [LABEL] });
    if (created && !Number.isSafeInteger(created.number)) throw new Error('GitHub did not answer with an issue number');
    // GitHub drops labels it won't let this token set, without an error. An
    // unlabelled issue is invisible to the next run, which would open
    // another every day: the label is added again, or the issue is closed
    // and the run fails, so nothing piles up while the token is fixed.
    if (created && !(created.labels ?? []).some((l) => (l?.name ?? l) === LABEL)) {
      try {
        await call('POST', `${issues}/${created.number}/labels`, { labels: [LABEL] });
      } catch (err) {
        try {
          await call('PATCH', `${issues}/${created.number}`, { state: 'closed', state_reason: 'not_planned' });
        } catch (closeErr) {
          throw new Error(`${err.message}; closing the unlabelled issue #${created.number} failed too (${closeErr.message}): close it by hand, or the next run opens another`);
        }
        throw new Error(`${err.message}; closed issue #${created.number} again, since without the ${LABEL} label the next run could not find it. Check that the workflow's token can label issues (issues: write)`);
      }
    }
    return { action: 'created', issue: created?.number ?? null, closed, calls };
  }
  // The checklist alone decides: the footer's run link changes every day.
  if (digestIn(keep.body) === contentDigest(report)) return { action: 'unchanged', issue: keep.number, closed, calls };
  await call('PATCH', `${issues}/${keep.number}`, { body });
  return { action: 'updated', issue: keep.number, closed, calls };
}

/** The path of the next page in a Link header, or null on the last page.
 *  Only ever a page of the same API: the token goes wherever it points. */
function nextPage(link, api) {
  const m = /<([^>]+)>\s*;\s*rel="next"/.exec(String(link ?? ''));
  if (!m) return null;
  if (!m[1].startsWith(`${api}/`)) throw new Error('GitHub pointed the next page of issues off its API');
  return m[1].slice(api.length);
}
