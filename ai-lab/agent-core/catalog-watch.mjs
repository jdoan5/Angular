// Catalog Watch: is the lab behind John's App Store catalog? He ships a new
// iOS app every week or two, and in November 2026 the lab fell five weeks
// behind with nothing saying so: three apps without appNotes, 14 reviewed
// tours orphaned by updates, title words nobody classified for Guess My App.
// This compares the live catalog with everything written by hand about it
// and returns one list of what to fix, each item with the command or file
// that fixes it.
//
// Key-free and GET-only: the iTunes developer lookup, the Review Radar
// snapshot on raw.githubusercontent.com, mzstatic screenshots only for an
// app whose reviewed tour is not current (carryForward compares image data),
// and, for the Deploys check (catalog-deploys.mjs), each backend's GET
// /api/agent and GitHub's compare API. It never builds a model client.
// scripts/catalog-watch.mjs is the CLI, and catalog-issue.mjs keeps one
// GitHub issue in step with the result.
//
// A check that cannot run (an iTunes outage, an unreadable file) is an
// error, never drift and never clean: a red run is honest, an issue closed
// because the lookup came back empty is not.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { catalogApps, getDeveloperProfile, getJSON, isIPadOnly, DEVELOPER_ID } from './tools.mjs';
import {
  listTourApps, tourApp, carryForward, readSnapshotFile, shotsFor, HIDDEN_APPS, isHidden, MIN_SHOTS,
} from './tours.mjs';
import { titleNameWords, NAME_WORDS } from './game.mjs';
import { loadSnapshot, sourceOf } from './radar.mjs';
import { readJsonFile } from './jsonfile.mjs';
import { checkDeploys } from './catalog-deploys.mjs';

/** Per app, what its appNote was last checked against: { name, version,
 *  desc, checkedAt }. Written only by --stamp / --stamp-all. */
export const STAMPS_FILE = new URL('./catalog-watch.json', import.meta.url);
const APP_TS = new URL('../src/app/app.ts', import.meta.url);

// The gold snapshot lands daily at 13:30 UTC and this runs at 15:00, so one
// failed refresh reads 1 day old and a slow one 2; 3 means it has stopped
// (the free Databricks workspace went dormant: Sept 28 to Nov 3 2026, and
// again from Nov 6 to Dec 2).
export const RADAR_MAX_AGE_DAYS = 3;

// A fresh snapshot can still hold old reviews: the refresh only exports the
// gold tables, so it goes on passing after the job that fills them stops
// (exported Dec 29 2026, newest review Dec 13). This is the most whole days
// an export may trail its newest review. In the 39 exports from Aug 23 to
// Dec 29 2026 the gap was 1 or 2 while the job ran, and 3 or more only after
// it had stopped; 4 lets one missed run pass.
export const RADAR_MAX_REVIEW_GAP_DAYS = 4;
const RADAR_DAY_MS = 86_400_000;

/** Report order, and the headings the report and the issue use. */
export const AREAS = Object.freeze({
  catalog: 'App Store catalog',
  notes: 'App notes (agent-core/tools.mjs)',
  stamps: 'Description stamps (agent-core/catalog-watch.json)',
  platform: 'Platform claims in app notes',
  tours: 'Screenshot Tour',
  guess: 'Guess My App title words (agent-core/game.mjs)',
  radar: 'Review Radar snapshot',
  deploys: 'Deploys (Vercel and Cloud Run)',
});
const AREA_ORDER = Object.keys(AREAS);

// ---------------------------------------------------------------- helpers

/** First 12 hex of SHA-256 over the description with its whitespace
 *  collapsed. Apple changes a description only with a release, and a
 *  re-wrapped line is not a new claim, so this moves only when the copy an
 *  appNote was checked against really changed. */
export function descStamp(description) {
  const text = String(description ?? '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

// Versions, dates and kinds come from the listing or a hand-edited file;
// only these characters reach a report or an issue.
const token = (s, max = 32) => String(s ?? '').replace(/[^0-9A-Za-z._-]/g, '').slice(0, max);

/** The local date: a stamp is John's re-read, so it is his day (CI is UTC). */
export function today(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const ref = (appId, name) => ({ appId, name: String(name ?? '') });
const appRef = (a) => ref(a.trackId, a.trackName);
const finding = (area, who, item, fix, severity = 'drift') => ({ area, ...(who ?? {}), item, fix, severity });

const STAMP_FIX = (id) => `re-read its appNote in agent-core/tools.mjs against the current listing, then \`npm run catalog:watch -- --stamp ${id}\``;

// ---------------------------------------------------------------- (a) notes

/** Every listed app has an appNote, and every appNote's app is still
 *  listed. `stillListed`: appNotes whose app the developer lookup left out
 *  but its own lookup still finds under John's id (an incomplete answer,
 *  reported as an error by runWatch rather than as a removed app). */
export function checkNotes(apps, notes, stillListed = new Set()) {
  const out = [];
  const seen = new Set();
  for (const n of notes) {
    if (seen.has(n.appId)) out.push(finding('notes', ref(n.appId, n.name), 'two appNotes for one app', 'keep one of them in getDeveloperProfile().appNotes in `agent-core/tools.mjs`'));
    seen.add(n.appId);
  }
  for (const a of apps) {
    if (seen.has(a.trackId)) continue;
    out.push(finding('notes', appRef(a), 'no appNote: the Concierge knows it only from list_my_apps',
      `write its appNote in getDeveloperProfile().appNotes (\`agent-core/tools.mjs\`) from the current listing, then \`npm run catalog:watch -- --stamp ${a.trackId}\``));
  }
  const listed = new Set(apps.map((a) => a.trackId));
  for (const n of notes) {
    if (listed.has(n.appId) || stillListed.has(n.appId)) continue;
    out.push(finding('notes', ref(n.appId, n.name), 'appNote for an app no longer in the catalog',
      'delete its appNote from `agent-core/tools.mjs` and its entry from `agent-core/catalog-watch.json`'));
  }
  return out;
}

// ---------------------------------------------------------------- (b) stamps

/** An appNote checked against a description that has since changed. Apps
 *  without a note are left to checkNotes, whose fix ends with the stamp. */
export function checkStamps(apps, notes, stamps) {
  const out = [];
  const noted = new Set(notes.map((n) => n.appId));
  for (const a of apps) {
    if (!noted.has(a.trackId)) continue;
    const s = Object.hasOwn(stamps, String(a.trackId)) ? stamps[a.trackId] : null;
    if (!s) {
      out.push(finding('stamps', appRef(a), 'no description stamp: nothing records which listing its appNote was checked against', STAMP_FIX(a.trackId)));
    } else if (s.desc !== descStamp(a.description)) {
      out.push(finding('stamps', appRef(a),
        `description changed since its appNote was checked on ${token(s.checkedAt)} (stamped v${token(s.version)}, now v${token(a.version)})`,
        STAMP_FIX(a.trackId)));
    }
  }
  const listed = new Set(apps.map((a) => a.trackId));
  for (const [id, s] of Object.entries(stamps)) {
    if (listed.has(Number(id)) || noted.has(Number(id))) continue;
    out.push(finding('stamps', ref(Number(id), s?.name), 'stamp for an app no longer in the catalog',
      `delete "${token(id)}" from \`agent-core/catalog-watch.json\``));
  }
  return out;
}

// ---------------------------------------------------------------- (c) platform

// Only claims the lookup can settle: supportedDevices says iPad-only, kind
// says iOS or Mac. A Mac claim is one that stands alone ("a Mac app", "a
// native macOS app", "Mac-only", "only on Mac"); the universal "an iPhone,
// iPad and Mac app" and "its Mac app syncs too" are not.
const IPAD_ONLY_CLAIM = /\biPad[-\s]only\b|\bdoes not run on iPhone\b/i;
const MAC_ONLY_CLAIM = /\bmac(?:OS)?[-\s]only\b|\bonly (?:on|for) (?:the )?mac(?:OS)?\b|\b(?:a|an)\s+(?:(?!(?:and|or|iphone|ipad|ios)\b)[\w-]+\s+){0,2}mac(?:OS)?\s+app\b/i;
// The other half, for a Mac-only listing: a note that puts it on iPhone or
// iPad ("on iPhone, iPad and Mac", "an iPad app"). "Pairs with the iPhone
// app" is no such claim.
const IOS_CLAIM = /\b(?:on|for)\s+(?:the\s+)?iP(?:hone|ad)\b|\b(?:a|an)\s+iP(?:hone|ad)\s+app\b|\biP(?:hone|ad)[-\s]only\b/i;

export function checkPlatform(apps, notes) {
  const out = [];
  const noteOf = new Map(notes.map((n) => [n.appId, String(n.note ?? '')]));
  for (const a of apps) {
    const note = noteOf.get(a.trackId);
    if (note === undefined) continue;
    const ipadOnly = isIPadOnly(a.supportedDevices);
    const saysIPadOnly = IPAD_ONLY_CLAIM.test(note);
    if (ipadOnly && !saysIPadOnly) {
      out.push(finding('platform', appRef(a), 'iPad-only listing, but its appNote does not say iPad-only',
        'say "iPad-only" in its appNote in `agent-core/tools.mjs`: without it the Concierge calls it an iPhone app'));
    }
    // Only when the listing names devices: a missing field proves nothing.
    if (!ipadOnly && saysIPadOnly && Array.isArray(a.supportedDevices) && a.supportedDevices.length) {
      out.push(finding('platform', appRef(a), 'appNote says iPad-only, but the listing names iPhone devices',
        'drop the iPad-only claim from its appNote in `agent-core/tools.mjs`'));
    }
    if (a.kind === 'software' && MAC_ONLY_CLAIM.test(note)) {
      out.push(finding('platform', appRef(a), "appNote calls it a Mac app, but the listing is an iOS app (kind 'software')",
        'reword its appNote in `agent-core/tools.mjs` (an iOS app that also runs on Mac is "on iPhone, iPad and Mac")'));
    }
    if (a.kind === 'mac-software' && IOS_CLAIM.test(note)) {
      out.push(finding('platform', appRef(a), "appNote puts it on iPhone or iPad, but the listing is Mac-only (kind 'mac-software')",
        'reword its appNote in `agent-core/tools.mjs` to say it runs on Mac only'));
    }
  }
  return out;
}

// ---------------------------------------------------------------- (d) tours

/** Why tourEntries() in tours.mjs leaves a listed app out, or null when no
 *  known rule explains it. iPad-only is no longer one: an iPad-only app is
 *  toured on its iPad screenshots (tourShots), so it needs a reviewed tour
 *  like any other, and one that drops out has left the tour, which is drift. */
export function exclusionReason(a) {
  if (isHidden(a.trackId)) return `hidden (HIDDEN_APPS: ${HIDDEN_APPS[a.trackId]})`;
  if (a.kind !== undefined && a.kind !== 'software') return `kind '${token(a.kind)}', not an iOS app`;
  return null;
}

/** The app ids of TOUR_STARTERS in src/app/app.ts, read from the source
 *  (the Angular file can't be imported here). Throws when the array can't
 *  be found, so a renamed constant is an error, not "no starters". */
export function tourStarterIds(source) {
  const code = String(source ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const block = /\bconst TOUR_STARTERS\b[^=]*=\s*\[([\s\S]*?)\];/.exec(code);
  const ids = block ? [...block[1].matchAll(/\bappId:\s*(\d{1,16})\b/g)].map((m) => Number(m[1])) : [];
  if (!ids.length) throw new Error('no TOUR_STARTERS app ids found in src/app/app.ts');
  return ids;
}

/**
 * Tour coverage. `tour` is listTourApps(); `verdicts` maps each app without
 * a reviewed tour to { carry: true } (scripts/tour-snapshot.mjs --carry
 * moves its reviewed tour over, no model call) or { reason } it can't. An app
 * missing from `verdicts` had its carry check fail, which runWatch reports
 * as an error instead.
 */
export function checkTours(apps, tour, verdicts, starters) {
  const out = [];
  const inTour = new Map(tour.map((t) => [t.appId, t]));
  for (const a of apps) {
    if (inTour.has(a.trackId)) continue;
    const why = exclusionReason(a);
    if (why) {
      out.push(finding('tours', appRef(a), `left out of the Screenshot Tour: ${why}`, 'nothing to do while the listing stays this way', 'info'));
      continue;
    }
    // The likeliest cause, when the listing shows it: too few screenshots
    // for the device it would be toured on.
    const ipad = isIPadOnly(a.supportedDevices);
    const n = shotsFor(a, ipad ? 'ipad' : 'iphone').length;
    out.push(finding('tours', appRef(a),
      `left out of the Screenshot Tour for no known reason${n < MIN_SHOTS ? ` (${n} usable ${ipad ? 'iPad' : 'iPhone'} screenshot${n === 1 ? '' : 's'}, the tour needs ${MIN_SHOTS})` : ''}`,
      'compare its listing with tourEntries() in `agent-core/tours.mjs` (an iOS app with a description and 3+ iPhone screenshots, or 3+ iPad ones when it is iPad-only); if it should stay out, add it to HIDDEN_APPS there with the reason'));
  }
  for (const t of tour) {
    if (t.hasSnapshot) continue;
    const v = verdicts.get(t.appId);
    if (!v) continue;
    const who = ref(t.appId, t.name);
    if (v.carry) {
      out.push(finding('tours', who, `no reviewed tour for v${token(t.version)}, but its reviewed tour carries over (same screenshots, quotes still in the listing)`,
        'run `node scripts/tour-snapshot.mjs --carry` (no key, no model call), then commit `agent-core/tours.snapshot.json`'));
    } else {
      const item = v.reason === 'no reviewed tour'
        ? `no reviewed tour yet (v${token(t.version)})`
        : `reviewed tour can't carry to v${token(t.version)}: ${v.reason}`;
      out.push(finding('tours', who, item,
        `run \`node scripts/tour-snapshot.mjs --only=${t.appId}\` locally (a live tour on the Gemini key in .env.local), review every callout, then \`npm run tour:check\` and commit \`agent-core/tours.snapshot.json\``));
    }
  }
  const byId = new Map(apps.map((a) => [a.trackId, a]));
  for (const id of new Set(starters)) {
    const t = inTour.get(id);
    const who = ref(id, t?.name ?? byId.get(id)?.trackName ?? '');
    if (!t) {
      out.push(finding('tours', who, 'tour starter chip names an app that is not in the tour',
        'point the chip at a toured app in TOUR_STARTERS (`src/app/app.ts`)'));
    } else if (!t.hasSnapshot) {
      out.push(finding('tours', who, 'tour starter chip opens an app without a reviewed tour',
        'fix its tour (the item above), or point the chip at an app with a reviewed tour in TOUR_STARTERS (`src/app/app.ts`)'));
    }
  }
  return out;
}

// ---------------------------------------------------------------- (e) guess

/** Every title word Guess My App reads as a name on its own that John has
 *  not classified: a genre word there ("is it a salon app?") spends the
 *  player's one guess. */
export function checkGuessWords(apps) {
  const out = [];
  for (const a of apps) {
    for (const w of titleNameWords(a.trackName)) {
      if (NAME_WORDS.has(w)) continue;
      out.push(finding('guess', appRef(a), `classify title word "${w}"`,
        `in \`agent-core/game.mjs\`, add "${w}" to GENERIC_WORDS (players would say it in a question, which must not spend their guess) or to NAME_WORDS (it names this app on its own)`));
    }
  }
  return out;
}

// ---------------------------------------------------------------- (f) radar

/** How far ingestion had reached when the snapshot was exported, from the
 *  newest review of any tracked app: one app can go weeks without a review,
 *  but Duolingo, the high-volume control, gets them daily. Measured to the
 *  export, not to now, so a late refresh is not counted twice. A snapshot
 *  with no review date at all throws: that is unreadable, not up to date. */
export function reviewReach(snapshot) {
  const newest = Math.max(...snapshot.overview.map((o) => Date.parse(o?.newest_review_at)).filter(Number.isFinite));
  if (!Number.isFinite(newest)) throw new Error('no tracked app has a newest_review_at');
  return {
    newest_review: new Date(newest).toISOString().slice(0, 10),
    review_gap_days: Math.max(0, Math.floor((Date.parse(snapshot.generated_at) - newest) / RADAR_DAY_MS)),
  };
}

/** The published snapshot's age and reach: sourceOf() plus reviewReach(). */
export async function loadRadarStatus() {
  const { snapshot, fetchError } = await loadSnapshot();
  // Only a long-lived process holds an old copy; this one never should.
  if (fetchError) throw new Error('the snapshot refresh failed');
  return { ...sourceOf(snapshot), ...reviewReach(snapshot) };
}

/** `source` is loadRadarStatus() for the published snapshot. An item names
 *  the day things stopped, not an age: the age grows daily, and the issue's
 *  list must change only when the lab does (the exact age is in the report's
 *  summary line). One item at most: a stopped snapshot's fix already runs
 *  the job, and its reach says nothing new until it is refreshed. */
export function checkRadar(source) {
  if (source.age_days >= RADAR_MAX_AGE_DAYS) {
    return [finding('radar', null, `the published snapshot stopped at ${token(source.as_of)} (${RADAR_MAX_AGE_DAYS}+ days old)`,
      'sign in to Databricks, run the review-radar-daily job, then run the gold-snapshot workflow')];
  }
  if (source.review_gap_days >= RADAR_MAX_REVIEW_GAP_DAYS) {
    return [finding('radar', null, `the snapshot still refreshes, but its newest review is from ${token(source.newest_review)} (${RADAR_MAX_REVIEW_GAP_DAYS}+ days behind): ingestion has stopped`,
      'in Databricks, see why the review-radar-daily job stopped, run it, then run the gold-snapshot workflow')];
  }
  return [];
}

// ---------------------------------------------------------------- stamps file

const STAMP_DESC = /^[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function stampsShape(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'not a JSON object of app ids';
  for (const [id, s] of Object.entries(data)) {
    if (!/^\d{1,16}$/.test(id)) return `"${token(id)}" is not an App Store id`;
    if (!s || typeof s.version !== 'string' || !STAMP_DESC.test(String(s.desc)) || !DAY.test(String(s.checkedAt))) {
      return `entry ${id} needs { version, desc: 12 hex, checkedAt: YYYY-MM-DD }`;
    }
  }
  return null;
}

/** { data } (an empty object before the first stamp) or { error }. */
export function readStamps(file = STAMPS_FILE) {
  return readJsonFile(file, { missing: {}, check: stampsShape });
}

/** Write atomically, in app-id order so a stamp diffs as one entry. Sorted
 *  by hand: ids are past 2^32, so JavaScript keeps them in insertion order. */
function writeStamps(data, file = STAMPS_FILE) {
  const path = fileURLToPath(file);
  const ordered = Object.fromEntries(Object.entries(data).sort(([a], [b]) => Number(a) - Number(b)));
  writeFileSync(`${path}.tmp`, `${JSON.stringify(ordered, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}

/**
 * Record { name, version, desc, checkedAt } for the named apps (or, with
 * all, every app that has an appNote): John's "I re-read this app's note
 * against its current listing". Network: the catalog lookup only. Nothing is
 * written unless every id is a listed app with an appNote, so a typo can't
 * half-stamp a batch, and a stamp can't stand in for a missing note.
 * Returns { stamped: [{ appId, name, version, desc, was }] } or { error }.
 */
export async function stampApps({ ids = [], all = false } = {}, deps = {}) {
  const { loadCatalog = catalogApps, loadNotes = () => getDeveloperProfile().appNotes, file = STAMPS_FILE, now = () => new Date() } = deps;
  const read = readStamps(file);
  if (read.error) return { error: `${read.error}. Nothing stamped: fix the file first.` };
  const apps = await loadCatalog();
  const noted = new Set(loadNotes().map((n) => n.appId));
  const byId = new Map(apps.map((a) => [a.trackId, a]));
  let targets;
  if (all) {
    targets = apps.filter((a) => noted.has(a.trackId));
  } else {
    const problems = [];
    for (const id of ids) {
      if (!byId.has(id)) problems.push(`${id} is not in the catalog`);
      else if (!noted.has(id)) problems.push(`${id} (${byId.get(id).trackName}) has no appNote yet: write it first`);
    }
    if (problems.length) return { error: `${problems.join('; ')}. Nothing stamped.` };
    targets = [...new Set(ids)].map((id) => byId.get(id));
  }
  const data = { ...read.data };
  const checkedAt = today(now());
  const stamped = targets.map((a) => {
    const was = data[a.trackId] ?? null;
    data[a.trackId] = { name: String(a.trackName ?? ''), version: String(a.version ?? ''), desc: descStamp(a.description), checkedAt };
    return { appId: a.trackId, name: a.trackName, version: a.version, desc: data[a.trackId].desc, was };
  });
  if (stamped.length) writeStamps(data, file);
  // --stamp-all passes over apps without a note; say which, so none is missed.
  const skipped = all ? apps.filter((a) => !noted.has(a.trackId)).map((a) => ({ appId: a.trackId, name: a.trackName })) : [];
  return { stamped, skipped };
}

// ---------------------------------------------------------------- the run

const errorText = (err) => String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 200);

/** True when an app's own iTunes lookup still lists it under John's
 *  developer id. Any answer is not enough: an app moved to another account
 *  still resolves by id, and is gone from his catalog all the same. */
export function stillJohns(lookup, appId) {
  return (lookup?.results ?? []).some((r) => r?.trackId === Number(appId) && String(r?.artistId) === DEVELOPER_ID);
}

const DEFAULT_DEPS = {
  loadCatalog: catalogApps,
  loadNotes: () => getDeveloperProfile().appNotes,
  // Does this app's own lookup still find it, under John's account? Only
  // asked for an appNote the developer lookup left out.
  stillListed: async (appId) => stillJohns(await getJSON(`https://itunes.apple.com/lookup?id=${Number(appId)}&country=us`), appId),
  readStamps: () => readStamps(),
  // Serving reads a broken tours.snapshot.json as "no reviewed tours";
  // here that would list every app as needing a live run.
  readTourSnapshot: () => readSnapshotFile(),
  listTours: listTourApps,
  tourApp,
  carryForward,
  readStarters: () => tourStarterIds(readFileSync(APP_TS, 'utf8')),
  loadRadar: loadRadarStatus,
  checkDeploys: () => checkDeploys(),
  now: () => new Date(),
};

const byReportOrder = (a, b) => AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area)
  || (a.appId ?? Infinity) - (b.appId ?? Infinity)
  || a.item.localeCompare(b.item);

/**
 * Run every check. Returns { date, status, summary, findings, errors }:
 * status 'error' when any check could not run (its findings are what the
 * others found, and must not be read as the whole picture), else 'drift'
 * when any finding has severity 'drift', else 'clean'. Findings are
 * [{ area, appId?, name?, item, fix, severity: 'drift' | 'info' }], sorted
 * so the same catalog always gives the same list. Every dependency can be
 * swapped for a test.
 */
export async function runWatch(deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  const findings = [];
  const errors = [];
  const fail = (area, item, who) => errors.push({ area, ...(who ?? {}), item });
  const summary = {};

  let apps = null;
  try {
    apps = await d.loadCatalog();
    summary.apps = apps.length;
  } catch (err) {
    fail('catalog', `App Store lookup failed: ${errorText(err)}`);
  }
  const notes = d.loadNotes();
  summary.notes = notes.length;
  const stamps = d.readStamps();
  if (stamps.error) fail('stamps', stamps.error);
  else summary.stamps = Object.keys(stamps.data).length;

  if (apps) {
    const listed = new Set(apps.map((a) => a.trackId));
    const stillListed = new Set();
    for (const n of notes.filter((x) => !listed.has(x.appId))) {
      try {
        if (!(await d.stillListed(n.appId))) continue;
        fail('notes', "the developer lookup left this app out, but its own listing still answers under John's developer id: the lookup was incomplete", ref(n.appId, n.name));
      } catch (err) {
        fail('notes', `could not confirm it left the catalog: ${errorText(err)}`, ref(n.appId, n.name));
      }
      stillListed.add(n.appId);
    }
    findings.push(...checkNotes(apps, notes, stillListed));
    if (!stamps.error) findings.push(...checkStamps(apps, notes, stamps.data));
    findings.push(...checkPlatform(apps, notes));
    findings.push(...checkGuessWords(apps));

    let tour = null;
    const committed = d.readTourSnapshot();
    if (committed.error) {
      fail('tours', committed.error);
    } else {
      try {
        tour = await d.listTours();
      } catch (err) {
        fail('tours', `tour strip failed: ${errorText(err)}`);
      }
    }
    let starters = null;
    try {
      starters = d.readStarters();
    } catch (err) {
      fail('tours', `could not read the tour starters: ${errorText(err)}`);
    }
    if (tour) {
      summary.tour = tour.length;
      summary.reviewedTours = tour.filter((t) => t.hasSnapshot).length;
      const verdicts = new Map();
      // One app at a time: each check may fetch up to 8 screenshots.
      for (const t of tour.filter((x) => !x.hasSnapshot)) {
        try {
          const app = await d.tourApp(t.appId);
          const { entry, reason } = app ? await d.carryForward(app) : { reason: 'left the tour during this run' };
          verdicts.set(t.appId, entry ? { carry: true } : { reason });
        } catch (err) {
          fail('tours', `carry check failed: ${errorText(err)}`, ref(t.appId, t.name));
        }
      }
      findings.push(...checkTours(apps, tour, verdicts, starters ?? []));
    }
  }

  try {
    const radar = await d.loadRadar();
    summary.radarAsOf = radar.as_of;
    summary.radarAgeDays = radar.age_days;
    summary.radarNewestReview = radar.newest_review;
    findings.push(...checkRadar(radar));
  } catch (err) {
    fail('radar', `Review Radar snapshot unreadable: ${errorText(err)}`);
  }

  // Is either backend behind main in what it serves? A backend that does
  // not answer is an error, like an iTunes outage.
  try {
    const deploys = await d.checkDeploys();
    summary.deploys = deploys.summary;
    findings.push(...deploys.findings);
    for (const e of deploys.errors) fail('deploys', e);
  } catch (err) {
    fail('deploys', `deploy check failed: ${errorText(err)}`);
  }

  findings.sort(byReportOrder);
  const drift = findings.some((f) => f.severity === 'drift');
  return {
    date: today(d.now()),
    status: errors.length ? 'error' : drift ? 'drift' : 'clean',
    summary,
    findings,
    errors,
  };
}

/** 0 clean, 1 drift, 2 a check could not run. */
export const exitCodeFor = (report) => (report.status === 'error' ? 2 : report.status === 'drift' ? 1 : 0);

// ---------------------------------------------------------------- text report

const who = (f) => (f.appId ? `${f.name || '(unnamed)'} (${f.appId}): ` : '');

/** The report as plain text for a terminal or an Actions log. `exitCodes`
 *  off for --sync-issue, whose exit code is the sync's, not the report's. */
export function formatReport(report, { exitCodes = true } = {}) {
  const s = report.summary;
  const facts = [
    s.apps !== undefined ? `${s.apps} apps in the catalog` : null,
    s.tour !== undefined ? `${s.tour} in the Screenshot Tour (${s.reviewedTours} reviewed)` : null,
    `${s.notes} appNotes`,
    s.stamps !== undefined ? `${s.stamps} stamps` : null,
    s.radarAsOf ? `Review Radar as of ${s.radarAsOf} (${s.radarAgeDays} days old${s.radarNewestReview ? `, newest review ${s.radarNewestReview}` : ''})` : null,
    s.deploys ? `deploys: ${Object.entries(s.deploys).map(([k, v]) => `${k} ${v}`).join(', ')}` : null,
  ].filter(Boolean);
  const lines = [`Catalog Watch ${report.date}: ${facts.join(', ')}`];
  const drift = report.findings.filter((f) => f.severity === 'drift');
  for (const area of AREA_ORDER) {
    const items = drift.filter((f) => f.area === area);
    if (!items.length) continue;
    lines.push('', AREAS[area]);
    for (const f of items) lines.push(`  - ${who(f)}${f.item}`, `    fix: ${f.fix}`);
  }
  const info = report.findings.filter((f) => f.severity === 'info');
  if (info.length) {
    lines.push('', 'Known and expected');
    for (const f of info) lines.push(`  - ${who(f)}${f.item}`);
  }
  if (report.errors.length) {
    lines.push('', 'Could not check (an outage or a broken file is neither drift nor clean)');
    for (const e of report.errors) lines.push(`  - ${AREAS[e.area] ?? e.area}: ${who(e)}${e.item}`);
  }
  const code = (n) => (exitCodes ? ` (exit ${n})` : '');
  lines.push('', report.status === 'error'
    ? `Incomplete: ${report.errors.length} check(s) could not run, so this is not the whole list${code(2)}.`
    : drift.length
      ? `${drift.length} item(s) to fix${code(1)}.`
      : `The lab is up to date with the catalog${code(0)}.`);
  return lines.join('\n');
}
