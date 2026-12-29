// Catalog Watch suite: every check against fixture catalogs, the stamp file,
// and the issue sync against a fake GitHub API on 127.0.0.1. Offline: any
// request to another host fails the test, so nothing here reads iTunes or
// writes to a real repository. Never calls Gemini.
//   node --test agent-core/catalog-watch.test.mjs
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  descStamp, runWatch, exitCodeFor, formatReport, stampApps, readStamps, tourStarterIds, checkRadar, reviewReach, loadRadarStatus, stillJohns,
  RADAR_MAX_AGE_DAYS, RADAR_MAX_REVIEW_GAP_DAYS, STAMPS_FILE,
} from './catalog-watch.mjs';
import { syncIssue, issueBody, escapeMarkdown, LABEL, ISSUE_TITLE, MAX_ITEMS } from './catalog-issue.mjs';
import {
  checkDeploys, servedByCloudRun, servedByVercel, BACKENDS, NOT_SERVED, CLOUD_RUN_REDEPLOY, COMPARE_FILE_CAP,
} from './catalog-deploys.mjs';
import { GENERIC_WORDS, NAME_WORDS, titleNameWords, matchGuess } from './game.mjs';
import { _setFetcherForTests as _setRadarFetcherForTests, _resetCacheForTests as _resetRadarForTests } from './radar.mjs';
import {
  listTourApps, tourApp, carryForward, selectShots, tourKey, imageDigest,
  _setCatalogForTests, _setSnapshotForTests, _setFetcherForTests, _resetForTests,
} from './tours.mjs';

for (const k of ['GEMINI_API_KEY', 'GEMINI_AUTH', 'GEMINI_VERTEX', 'GOOGLE_CLOUD_PROJECT']) delete process.env[k];

// Offline means offline: only the fake GitHub API on this machine answers.
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const { hostname } = new URL(String(url));
  if (hostname !== '127.0.0.1') return Promise.reject(new Error(`offline suite tried to fetch ${url}`));
  return realFetch(url, init);
};
after(() => { globalThis.fetch = realFetch; });

// ------------------------------------------------------------------ fixtures

const TOEHOLD = 6801322941;
const CADETS = 6782706983;
const SNAKE = 6773937059;
const HIDDEN = 6776318136;   // Offside Eye, in HIDDEN_APPS
const SALON = 6818628510;
const NEWAPP = 6900000001;
const QUOKKA = 6900000002;
const GONE = 6900000002;

const shotUrl = (id, name, size = '392x696bb.jpg') =>
  `https://is1-ssl.mzstatic.com/image/thumb/PurpleSource211/v4/ab/cd/ef/${id}-0000-4000-8000-000000000000/${name}.png/${size}`;
const shots = (tag, n) => Array.from({ length: n }, (_, i) => shotUrl(tag, `0${i + 1}`));

// Listing text carries markers, so a test can prove none of it reaches a
// report or an issue.
const description = (id) => `ZZLISTING-${id} A calm app.\n\n• Every pose shows one figure at a time\n• No ads. No account.`;

function listing(trackId, trackName, extra = {}) {
  return {
    trackId,
    trackName,
    kind: 'software',
    version: '1.0',
    description: description(trackId),
    releaseNotes: `ZZNOTES-${trackId} fixed a crash`,
    supportedDevices: ['iPhone15-iPhone15', 'iPadPro11-iPadPro11'],
    screenshotUrls: shots(`${trackId}a`, 4),
    ipadScreenshotUrls: shots(`${trackId}p`, 4),
    artworkUrl512: '',
    ...extra,
  };
}

const BASE = [
  listing(TOEHOLD, 'Toehold: Sudoku Explained'),
  listing(CADETS, 'Cosmic Cadets'),
  listing(SNAKE, 'LCD Classic Snake'),
  listing(HIDDEN, 'Offside Eye'),
];
const noteOf = (a, note = 'An app for people who like apps, on iPhone and iPad') => ({ name: a.trackName, appId: a.trackId, note });
const NOTES = BASE.map((a) => noteOf(a));
const stampsOf = (apps) => Object.fromEntries(apps.map((a) => [a.trackId, { name: a.trackName, version: a.version, desc: descStamp(a.description), checkedAt: '2026-12-02' }]));

/** A reviewed tour drawn on the app's current screenshots. */
function reviewedTour(a, { key, urls = selectShots(a), digests } = {}) {
  return {
    tour: {
      appId: a.trackId,
      name: a.trackName,
      version: a.version,
      tourKey: key ?? tourKey(a.trackId, a.version, urls),
      shots: urls.map((url) => ({ url })),
      ...(digests ? { shotDigests: digests } : {}),
      callouts: [{ shot: 0, box_2d: [100, 100, 400, 400], label: 'Pose', quote: 'Every pose shows one figure at a time' }],
      dropped: { count: 0, reasons: {} },
    },
    receipt: { model: 'scripted' },
  };
}

// Screenshot bytes by URL: a JPEG header, then whatever names the picture.
const jpeg = (picture) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(picture)]);
let pictureOf = () => 'same';
const fakeShots = async (url) => new Response(jpeg(pictureOf(url)), { status: 200, headers: { 'content-type': 'image/jpeg' } });

/** runWatch over a fixture: the real tour code (listTourApps, tourApp,
 *  carryForward) on the fixture catalog, screenshots from fakeShots. */
function watch({ apps = BASE, notes = NOTES, stamps, snapshot, starters = [TOEHOLD], radar = { as_of: '2026-12-01', age_days: 1, newest_review: '2026-11-30', review_gap_days: 1 }, ...over } = {}) {
  _setCatalogForTests(async () => apps);
  _setSnapshotForTests(snapshot ?? Object.fromEntries(apps.map((a) => [a.trackId, reviewedTour(a)])));
  _setFetcherForTests(fakeShots);
  return runWatch({
    loadCatalog: async () => apps,
    loadNotes: () => notes,
    stillListed: async () => false,
    readStamps: () => ({ data: stamps ?? stampsOf(apps) }),
    readTourSnapshot: () => ({ data: {} }),
    listTours: listTourApps,
    tourApp,
    carryForward,
    readStarters: () => starters,
    loadRadar: async () => radar,
    // Both backends on main; the Deploys tests at the end swap this for the
    // real check against fake backends.
    checkDeploys: async () => ({ findings: [], errors: [], summary: { Vercel: 'c0ffee0', 'Cloud Run': 'c0ffee0', main: 'c0ffee0' } }),
    now: () => new Date(2026, 11, 2, 10),
    ...over,
  });
}

const drift = (r) => r.findings.filter((f) => f.severity === 'drift');
const about = (r, area, appId) => r.findings.filter((f) => f.area === area && (appId === undefined || f.appId === appId));

beforeEach(() => {
  _resetForTests();
  pictureOf = () => 'same';
});

// ------------------------------------------------------------------ the baseline

test('a catalog the lab is up to date with is clean (exit 0), Offside Eye hidden is info only', async () => {
  const r = await watch();
  assert.equal(r.status, 'clean');
  assert.equal(exitCodeFor(r), 0);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(drift(r), []);
  const [hidden] = about(r, 'tours', HIDDEN);
  assert.equal(hidden.severity, 'info');
  assert.match(hidden.item, /hidden \(HIDDEN_APPS/);
  assert.equal(r.date, '2026-12-02');
  assert.deepEqual(r.summary, {
    apps: 4, notes: 4, stamps: 4, tour: 3, reviewedTours: 3, radarAsOf: '2026-12-01', radarAgeDays: 1, radarNewestReview: '2026-11-30',
    deploys: { Vercel: 'c0ffee0', 'Cloud Run': 'c0ffee0', main: 'c0ffee0' },
  });
});

test('descStamp: 12 hex over the description with whitespace collapsed', () => {
  const d = 'Every pose shows\none figure.\n\n• No ads.';
  assert.match(descStamp(d), /^[0-9a-f]{12}$/);
  assert.equal(descStamp(d), descStamp('  Every pose shows one   figure.\n• No ads.  '));
  assert.notEqual(descStamp(d), descStamp(d.replace('one', 'two')));
  assert.equal(descStamp(undefined), descStamp(''));
});

// ------------------------------------------------------------------ (a) notes

test('a new app: no appNote (fix names the file and --stamp), its title words to classify, no stamp item', async () => {
  const fresh = listing(NEWAPP, 'Brand New Thing');
  const r = await watch({ apps: [...BASE, fresh], stamps: stampsOf(BASE) });
  assert.equal(r.status, 'drift');
  assert.equal(exitCodeFor(r), 1);
  const [note] = about(r, 'notes', NEWAPP);
  assert.match(note.item, /no appNote/);
  assert.match(note.fix, /agent-core\/tools\.mjs/);
  assert.match(note.fix, new RegExp(`npm run catalog:watch -- --stamp ${NEWAPP}`));
  assert.equal(note.name, 'Brand New Thing');
  // The notes item already says to stamp; a second item would be noise.
  assert.deepEqual(about(r, 'stamps', NEWAPP), []);
  assert.deepEqual(about(r, 'guess', NEWAPP).map((f) => f.item), ['classify title word "brand"', 'classify title word "new"', 'classify title word "thing"']);
});

test('a removed app: its appNote is reported, unless its own lookup still finds it (then an error, not drift)', async () => {
  const notes = [...NOTES, { name: 'Gone App', appId: GONE, note: 'gone' }];
  const r = await watch({ notes });
  const [gone] = about(r, 'notes', GONE);
  assert.match(gone.item, /no longer in the catalog/);
  assert.match(gone.fix, /agent-core\/tools\.mjs.*agent-core\/catalog-watch\.json/);
  assert.equal(r.status, 'drift');

  const partial = await watch({ notes, stillListed: async (id) => id === GONE });
  assert.deepEqual(about(partial, 'notes', GONE), []);
  assert.equal(partial.status, 'error');
  assert.match(partial.errors[0].item, /lookup was incomplete/);

  const failing = await watch({ notes, stillListed: async () => { throw new Error('503'); } });
  assert.equal(failing.status, 'error');
  assert.deepEqual(about(failing, 'notes', GONE), []);
});

test("an app that still answers by id counts as listed only under John's developer id", () => {
  assert.equal(stillJohns({ results: [{ trackId: GONE, artistId: 6771974020 }] }, GONE), true);
  // Moved to another account: it resolves by id, and is gone from his catalog.
  assert.equal(stillJohns({ results: [{ trackId: GONE, artistId: 1234567890 }] }, GONE), false);
  assert.equal(stillJohns({ results: [] }, GONE), false);
  assert.equal(stillJohns({ results: [{ trackId: TOEHOLD, artistId: 6771974020 }] }, GONE), false);
  assert.equal(stillJohns(null, GONE), false);
});

test('two appNotes for one app are reported', async () => {
  const r = await watch({ notes: [...NOTES, noteOf(BASE[0])] });
  assert.match(about(r, 'notes', TOEHOLD)[0].item, /two appNotes/);
});

// ------------------------------------------------------------------ (b) stamps

test('a changed description asks for a re-check with both versions; whitespace alone does not', async () => {
  const stamps = stampsOf(BASE);
  const changed = BASE.map((a) => (a.trackId === CADETS ? { ...a, version: '1.1', description: `${a.description}\n• Now with fractions` } : a));
  const r = await watch({ apps: changed, stamps });
  const [s] = about(r, 'stamps', CADETS);
  assert.match(s.item, /description changed since its appNote was checked on 2026-12-02 \(stamped v1\.0, now v1\.1\)/);
  assert.match(s.fix, new RegExp(`re-read its appNote.*--stamp ${CADETS}`));
  assert.equal(drift(r).length, 1);

  const rewrapped = BASE.map((a) => (a.trackId === CADETS ? { ...a, version: '1.1', description: a.description.replace(/\n/g, '\n\n  ') } : a));
  assert.equal((await watch({ apps: rewrapped, stamps })).status, 'clean');
});

test('a noted app without a stamp, and a stamp for a gone app, are reported', async () => {
  const stamps = stampsOf(BASE);
  delete stamps[SNAKE];
  stamps[GONE] = { name: 'Gone App', version: '1.0', desc: 'abcdefabcdef', checkedAt: '2026-11-01' };
  const r = await watch({ stamps });
  assert.match(about(r, 'stamps', SNAKE)[0].item, /no description stamp/);
  assert.match(about(r, 'stamps', GONE)[0].fix, new RegExp(`delete "${GONE}"`));
});

test('a broken stamps file is an error (exit 2), not "no stamps"', async () => {
  const r = await watch({ readStamps: () => ({ error: 'agent-core/catalog-watch.json is not valid JSON' }) });
  assert.equal(r.status, 'error');
  assert.equal(exitCodeFor(r), 2);
  assert.deepEqual(r.findings.filter((f) => f.area === 'stamps'), []);
});

// ------------------------------------------------------------------ (c) platform

const salon = (extra = {}) => listing(SALON, 'Salon Turns', {
  supportedDevices: ['iPadPro11-iPadPro11', 'iPadAir5-iPadAir5'],
  screenshotUrls: [],
  ipadScreenshotUrls: shots(`${SALON}p`, 5),
  ...extra,
});

test('an iPad-only listing: fine when its note says iPad-only, drift when it does not; toured like any other app', async () => {
  const apps = [...BASE, salon()];
  const says = await watch({ apps, notes: [...NOTES, noteOf(apps[4], 'An iPad-only front-desk tool for salons')] });
  assert.deepEqual(about(says, 'platform'), []);
  // Toured on its iPad screenshots, and its reviewed tour is current.
  assert.deepEqual(about(says, 'tours', SALON), []);
  assert.equal(says.status, 'clean');
  assert.deepEqual([says.summary.tour, says.summary.reviewedTours], [4, 4]);

  const silent = await watch({ apps, notes: [...NOTES, noteOf(apps[4], 'A front-desk tool for salons')] });
  const [p] = about(silent, 'platform', SALON);
  assert.equal(p.severity, 'drift');
  assert.match(p.item, /iPad-only listing, but its appNote does not say iPad-only/);
  assert.match(p.fix, /agent-core\/tools\.mjs/);
});

test('a note that claims iPad-only or a Mac app the listing contradicts; "iPhone, iPad and Mac" is no Mac claim', async () => {
  const notes = NOTES.map((n) => (n.appId === CADETS ? { ...n, note: 'A Mac app for space math' }
    : n.appId === SNAKE ? { ...n, note: 'An iPad-only snake game' }
      : n.appId === TOEHOLD ? { ...n, note: 'Sudoku on iPhone, iPad and Mac' } : n));
  const r = await watch({ notes });
  assert.match(about(r, 'platform', CADETS)[0].item, /calls it a Mac app, but the listing is an iOS app/);
  assert.match(about(r, 'platform', SNAKE)[0].item, /says iPad-only, but the listing names iPhone devices/);
  assert.deepEqual(about(r, 'platform', TOEHOLD), []);
});

test('a Mac claim must stand alone; on a Mac-only listing the note must not put it on iPhone or iPad', async () => {
  const toehold = (note) => watch({ notes: NOTES.map((n) => (n.appId === TOEHOLD ? { ...n, note } : n)) });
  for (const note of ['A universal iPhone, iPad and Mac app for sudoku', 'Sudoku on iPhone and iPad; its Mac app syncs too', 'An iPhone and Mac app']) {
    assert.deepEqual(about(await toehold(note), 'platform', TOEHOLD), [], note);
  }
  for (const note of ['A native macOS app for sudoku', 'Mac-only sudoku', 'Sudoku, only on Mac', 'A menu-bar Mac app']) {
    assert.match(about(await toehold(note), 'platform', TOEHOLD)[0]?.item ?? '', /calls it a Mac app/, note);
  }

  const mac = (note) => {
    const apps = [...BASE, listing(GONE, 'Stderr', { kind: 'mac-software', supportedDevices: [], screenshotUrls: [], ipadScreenshotUrls: [] })];
    return watch({ apps, notes: [...NOTES, noteOf(apps[4], note)], stamps: stampsOf(apps) });
  };
  // "a Mac app" is right on a Mac listing.
  assert.deepEqual(about(await mac('A Mac app for Java and Python errors'), 'platform', GONE), []);
  assert.deepEqual(about(await mac('A Mac app that pairs with the iPhone app'), 'platform', GONE), []);
  const [wrong] = about(await mac('A developer tool on iPhone, iPad and Mac'), 'platform', GONE);
  assert.equal(wrong.severity, 'drift');
  assert.match(wrong.item, /puts it on iPhone or iPad, but the listing is Mac-only \(kind 'mac-software'\)/);
});

// ------------------------------------------------------------------ (d) tours

test('an app left out of the tour for no known reason is drift; kind and HIDDEN_APPS are known reasons', async () => {
  const blank = listing(NEWAPP, 'Toehold: Sudoku Explained', { description: '  ' });
  const mac = listing(GONE, 'Stderr', { kind: 'mac-software' });
  const apps = [...BASE, blank, mac];
  const r = await watch({ apps, notes: apps.map((a) => noteOf(a)), stamps: stampsOf(apps) });
  const [unknown] = about(r, 'tours', NEWAPP);
  assert.equal(unknown.severity, 'drift');
  assert.match(unknown.item, /for no known reason/);
  assert.match(unknown.fix, /HIDDEN_APPS/);
  const [known] = about(r, 'tours', GONE);
  assert.equal(known.severity, 'info');
  assert.match(known.item, /kind 'mac-software'/);
});

test('iPad-only is no known exclusion: without a reviewed tour it needs a live --only run, like any new app', async () => {
  // Salon Turns until John's live run: in the strip, with no reviewed tour.
  const apps = [...BASE, salon()];
  const snapshot = Object.fromEntries(BASE.map((a) => [a.trackId, reviewedTour(a)]));
  const r = await watch({ apps, snapshot, notes: [...NOTES, noteOf(apps[4], 'An iPad-only salon tool')], stamps: stampsOf(apps) });
  const [item] = about(r, 'tours', SALON);
  assert.equal(item.severity, 'drift');
  assert.equal(item.item, 'no reviewed tour yet (v1.0)');
  assert.match(item.fix, new RegExp(`node scripts/tour-snapshot\\.mjs --only=${SALON}`));
  assert.equal(r.status, 'drift');
  assert.doesNotMatch(JSON.stringify(r.findings), /iPad-only listing \(too few/);

  // iPad-only with too few iPad screenshots has left the tour: drift, with the iPad count.
  const two = [...BASE, salon({ ipadScreenshotUrls: shots(`${SALON}p`, 2) })];
  const [out] = about(await watch({ apps: two, notes: [...NOTES, noteOf(two[4], 'An iPad-only salon tool')], stamps: stampsOf(two) }), 'tours', SALON);
  assert.equal(out.severity, 'drift');
  assert.equal(out.item, 'left out of the Screenshot Tour for no known reason (2 usable iPad screenshots, the tour needs 3)');
  assert.match(out.fix, /3\+ iPad ones when it is iPad-only/);
});

test('an iPhone app down to too few iPhone screenshots has left the tour: drift, never "iPad-only"', async () => {
  // Enough iPad screenshots, but the listing names iPhone devices.
  const apps = BASE.map((a) => (a.trackId === CADETS ? { ...a, screenshotUrls: shots(`${CADETS}a`, 2) } : a));
  const r = await watch({ apps, stamps: stampsOf(apps) });
  const [out] = about(r, 'tours', CADETS);
  assert.equal(out.severity, 'drift');
  assert.equal(out.item, 'left out of the Screenshot Tour for no known reason (2 usable iPhone screenshots, the tour needs 3)');
  assert.equal(r.status, 'drift');
});

test('a release without a reviewed tour: --carry when the pictures and quotes still hold, --only=<id> when not', async () => {
  // Both apps shipped v1.1 with new screenshot URLs. Cosmic Cadets' pictures
  // are the same bytes; Snake's second screenshot is a new picture.
  const apps = BASE.map((a) => (a.trackId === CADETS || a.trackId === SNAKE
    ? { ...a, version: '1.1', screenshotUrls: shots(`${a.trackId}b`, 4) } : a));
  const old = (a) => BASE.find((b) => b.trackId === a.trackId);
  const snapshot = Object.fromEntries(apps.map((a) => {
    if (a.trackId !== CADETS && a.trackId !== SNAKE) return [a.trackId, reviewedTour(a)];
    const before = selectShots(old(a));
    return [a.trackId, reviewedTour(old(a), { urls: before, digests: before.map((_, i) => imageDigest(jpeg(`${a.trackId}-${i}`))) })];
  }));
  pictureOf = (url) => {
    const i = Number(/\/0(\d)\.png\//.exec(url)[1]) - 1;
    const id = Number(/\/(\d+)b-0000/.exec(url)?.[1]);
    return id === SNAKE && i === 1 ? 'a new picture' : `${id}-${i}`;
  };
  const r = await watch({ apps, snapshot, stamps: stampsOf(apps), starters: [TOEHOLD, SNAKE, HIDDEN] });
  assert.equal(r.status, 'drift');
  assert.deepEqual(r.errors, []);

  const [carry] = about(r, 'tours', CADETS);
  assert.match(carry.item, /no reviewed tour for v1\.1, but its reviewed tour carries over/);
  assert.match(carry.fix, /node scripts\/tour-snapshot\.mjs --carry/);
  assert.doesNotMatch(carry.fix, /--only/);

  const [live, starter] = about(r, 'tours', SNAKE);
  assert.match(live.item, /can't carry to v1\.1: screenshot 2 changed/);
  assert.match(live.fix, new RegExp(`node scripts/tour-snapshot\\.mjs --only=${SNAKE}`));
  assert.match(live.fix, /review every callout/);
  // The starter chip that opens it is its own item; so is one naming a hidden app.
  assert.match(starter.item, /tour starter chip opens an app without a reviewed tour/);
  assert.match(about(r, 'tours', HIDDEN).find((f) => f.severity === 'drift').item, /starter chip names an app that is not in the tour/);
  assert.deepEqual(about(r, 'tours', TOEHOLD), []);
});

test('a brand-new toured app needs a live run; a screenshot fetch that fails is an error, not a verdict', async () => {
  const fresh = listing(NEWAPP, 'Cosmic Cadets');
  const apps = [...BASE, fresh];
  const snapshot = Object.fromEntries(BASE.map((a) => [a.trackId, reviewedTour(a)]));
  const r = await watch({ apps, snapshot, notes: apps.map((a) => noteOf(a)), stamps: stampsOf(apps) });
  const [item] = about(r, 'tours', NEWAPP);
  assert.equal(item.item, 'no reviewed tour yet (v1.0)');
  assert.match(item.fix, new RegExp(`--only=${NEWAPP}`));

  // A stale tour whose screenshots can't be fetched: no guess either way.
  const shipped = BASE.map((a) => (a.trackId === CADETS ? { ...a, version: '1.1', screenshotUrls: shots(`${CADETS}b`, 4) } : a));
  const stale = Object.fromEntries(BASE.map((a) => [a.trackId, reviewedTour(a)]));
  _setFetcherForTests(async () => new Response('busy', { status: 503 }));
  const out = await watch({ apps: shipped, snapshot: stale, stamps: stampsOf(shipped), carryForward: async (app) => {
    _setFetcherForTests(async () => new Response('busy', { status: 503 }));
    return carryForward(app);
  } });
  assert.equal(out.status, 'error');
  assert.equal(exitCodeFor(out), 2);
  assert.deepEqual(about(out, 'tours', CADETS), []);
  assert.match(out.errors.find((e) => e.appId === CADETS).item, /carry check failed: screenshot fetch failed: HTTP 503/);
});

test('tourStarterIds reads TOUR_STARTERS from app.ts, comments aside, and throws when it is gone', () => {
  const real = readFileSync(new URL('../src/app/app.ts', import.meta.url), 'utf8');
  const ids = tourStarterIds(real);
  assert.ok(ids.length >= 1 && ids.every(Number.isSafeInteger));
  const src = `// { appId: 1 }\nconst TOUR_STARTERS: TourStarter[] = [\n  { label: 'A', appId: 6801322941 }, // appId: 2\n  /* { appId: 3 } */ { label: 'https://x', appId: 6782706983 },\n];`;
  assert.deepEqual(tourStarterIds(src), [TOEHOLD, CADETS]);
  assert.throws(() => tourStarterIds('const STARTERS = [];'), /no TOUR_STARTERS/);
});

test('a tours.snapshot.json that does not parse is an error, not 18 apps needing a live run', async () => {
  const r = await watch({ snapshot: {}, readTourSnapshot: () => ({ error: 'agent-core/tours.snapshot.json is not valid JSON' }) });
  assert.equal(r.status, 'error');
  assert.deepEqual(r.findings.filter((f) => f.area === 'tours' && f.severity === 'drift'), []);
  assert.match(r.errors[0].item, /tours\.snapshot\.json is not valid JSON/);
});

test('starters that cannot be read are an error', async () => {
  const r = await watch({ readStarters: () => { throw new Error('no TOUR_STARTERS app ids found'); } });
  assert.equal(r.status, 'error');
  assert.match(r.errors[0].item, /tour starters/);
});

// ------------------------------------------------------------------ (e) guess

test('title words Guess My App reads as names, in neither list, are to classify', async () => {
  const apps = [...BASE, listing(QUOKKA, 'Quokka Ledger')];
  const r = await watch({ apps, notes: [...NOTES, noteOf(apps[4], 'A ledger app')] });
  assert.deepEqual(about(r, 'guess').map((f) => [f.appId, f.item]), [
    [QUOKKA, 'classify title word "ledger"'],
    [QUOKKA, 'classify title word "quokka"'],
  ]);
  const [f] = about(r, 'guess');
  assert.match(f.fix, /GENERIC_WORDS.*NAME_WORDS.*agent-core\/game\.mjs|agent-core\/game\.mjs.*GENERIC_WORDS.*NAME_WORDS/);
});

test('"salon" and "turns" are decided (generic, John 2026-12-02), so Salon Turns has nothing to classify', async () => {
  const apps = [...BASE, salon()];
  const r = await watch({ apps, notes: [...NOTES, noteOf(apps[4], 'An iPad-only salon tool')] });
  assert.deepEqual(about(r, 'guess'), []);
  assert.ok(GENERIC_WORDS.has('salon') && GENERIC_WORDS.has('turns'));
  assert.deepEqual(titleNameWords('Salon Turns'), []);
  // The full name is still a guess; a question about salons is not.
  const pool = [{ appId: SALON, name: 'Salon Turns' }, { appId: 2, name: 'LCD Classic Snake' }];
  assert.deepEqual(matchGuess('is it Salon Turns?', pool), [SALON]);
  assert.deepEqual(matchGuess('is it a salon app?', pool), []);
});

test('NAME_WORDS and GENERIC_WORDS never overlap, and titleNameWords is what matchGuess plays', () => {
  assert.deepEqual([...NAME_WORDS].filter((w) => GENERIC_WORDS.has(w)), []);
  assert.ok(NAME_WORDS.has('snake'));
  const apps = [
    { appId: 1, name: 'Three in a Row Duel' }, { appId: 2, name: 'LCD Classic Snake' },
    { appId: 3, name: 'Salon Turns' }, { appId: 4, name: 'Tabwise: Bills & Invoices' },
  ];
  assert.deepEqual(titleNameWords('Three in a Row Duel'), []);
  assert.deepEqual(titleNameWords('Tabwise: Bills & Invoices'), ['tabwise']);
  for (const a of apps) {
    for (const w of titleNameWords(a.name)) assert.deepEqual(matchGuess(`is it ${w}?`, apps), [a.appId], w);
  }
  // A generic title word alone names nothing.
  assert.deepEqual(matchGuess('is it classic?', apps), []);
});

// ------------------------------------------------------------------ (f) radar

test(`a Review Radar snapshot ${RADAR_MAX_AGE_DAYS}+ days old is drift with the Databricks fix; younger is nothing`, async () => {
  assert.deepEqual(checkRadar({ as_of: '2026-11-30', age_days: RADAR_MAX_AGE_DAYS - 1 }), []);
  assert.equal(checkRadar({ as_of: '2026-11-29', age_days: RADAR_MAX_AGE_DAYS })[0].severity, 'drift');
  const r = await watch({ radar: { as_of: '2026-11-06', age_days: 26 } });
  const [f] = about(r, 'radar');
  assert.equal(f.severity, 'drift');
  assert.equal(f.item, 'the published snapshot stopped at 2026-11-06 (3+ days old)');
  assert.match(f.fix, /sign in to Databricks, run the review-radar-daily job, then run the gold-snapshot workflow/);
  // The age is in the summary line, not the item: a snapshot that stays
  // stopped is the same item tomorrow, so the issue is not rewritten daily.
  assert.deepEqual(checkRadar({ as_of: '2026-11-06', age_days: 27 }), [f]);
  assert.match(formatReport(r), /Review Radar as of 2026-11-06 \(26 days old\)/);
  const down = await watch({ loadRadar: async () => { throw new Error('HTTP 503'); } });
  assert.equal(down.status, 'error');
  assert.match(down.errors[0].item, /Review Radar snapshot unreadable/);
});

// The rows of a gold snapshot these checks read, newest review per app.
const gold = (generated_at, ...newest) => ({
  generated_at, rating_by_version: [], weekly_velocity: [],
  overview: newest.map((newest_review_at, i) => ({ app_name: `app ${i}`, newest_review_at })),
});

test('reviewReach: the newest review of any app, in whole days before the export', () => {
  // Dec 29 2026: refreshed that day, 16 days after the last review it holds.
  assert.deepEqual(
    reviewReach(gold('2026-12-29T14:28:39Z', '2026-11-09T17:44:34.000Z', '2026-12-13T03:24:49.000Z', '2026-12-06T06:46:13.000Z')),
    { newest_review: '2026-12-13', review_gap_days: 16 },
  );
  // Dec 12 2026, the widest gap seen while the job was running.
  assert.equal(reviewReach(gold('2026-12-12T06:40:00Z', '2026-12-09T17:37:00.000Z')).review_gap_days, 2);
  assert.equal(reviewReach(gold('2026-12-12T06:40:00Z', '2026-12-12T09:00:00.000Z')).review_gap_days, 0, 'never negative');
  assert.equal(reviewReach(gold('2026-12-12T06:40:00Z', null, 'soon', '2026-12-11T00:00:00.000Z')).newest_review, '2026-12-11');
  for (const none of [gold('2026-12-12T06:40:00Z'), gold('2026-12-12T06:40:00Z', null, undefined, 'soon')]) {
    assert.throws(() => reviewReach(none), /no tracked app has a newest_review_at/);
  }
});

test(`a fresh snapshot whose newest review is ${RADAR_MAX_REVIEW_GAP_DAYS}+ days behind is drift: the job stopped, not the refresh`, async () => {
  const fresh = (review_gap_days, over = {}) => ({ as_of: '2026-12-29', age_days: 0, newest_review: '2026-12-13', review_gap_days, ...over });
  assert.deepEqual(checkRadar(fresh(RADAR_MAX_REVIEW_GAP_DAYS - 1)), []);
  assert.equal(checkRadar(fresh(RADAR_MAX_REVIEW_GAP_DAYS))[0].severity, 'drift');
  const r = await watch({ radar: fresh(16) });
  assert.equal(r.status, 'drift');
  assert.equal(exitCodeFor(r), 1);
  const [f, ...more] = about(r, 'radar');
  assert.deepEqual(more, []);
  assert.equal(f.item, 'the snapshot still refreshes, but its newest review is from 2026-12-13 (4+ days behind): ingestion has stopped');
  assert.match(f.fix, /see why the review-radar-daily job stopped, run it, then run the gold-snapshot workflow/);
  assert.match(formatReport(r), /Review Radar as of 2026-12-29 \(0 days old, newest review 2026-12-13\)/);
  // Tomorrow's refresh is a day further behind and the same item.
  assert.deepEqual(checkRadar(fresh(17, { as_of: '2026-12-30' })), [f]);
  // A snapshot that stopped too is one item, the refresh's: its fix runs the job.
  const both = checkRadar(fresh(16, { age_days: RADAR_MAX_AGE_DAYS }));
  assert.equal(both.length, 1);
  assert.match(both[0].item, /^the published snapshot stopped at/);
});

test('loadRadarStatus: reads the published snapshot; one with no review date is an error, not clean', async (t) => {
  t.after(() => { _setRadarFetcherForTests(); _resetRadarForTests(); });
  const publish = (snapshot) => { _resetRadarForTests(); _setRadarFetcherForTests(async () => snapshot); };
  const exported = new Date().toISOString();
  publish(gold(exported, '2026-01-02T03:04:05.000Z'));
  const stopped = await watch({ loadRadar: loadRadarStatus });
  assert.equal(stopped.summary.radarNewestReview, '2026-01-02');
  assert.equal(stopped.summary.radarAgeDays, 0);
  assert.match(about(stopped, 'radar')[0].item, /its newest review is from 2026-01-02/);
  publish(gold(exported, exported));
  assert.equal((await watch({ loadRadar: loadRadarStatus })).status, 'clean');
  publish(gold(exported));
  const blank = await watch({ loadRadar: loadRadarStatus });
  assert.equal(blank.status, 'error');
  assert.match(blank.errors[0].item, /Review Radar snapshot unreadable: no tracked app has a newest_review_at/);
});

// ------------------------------------------------------------------ outages

test('a catalog lookup failure is exit 2 with no catalog findings: never drift, never clean', async () => {
  const r = await watch({ loadCatalog: async () => { throw new Error('App Store catalog lookup came back empty'); } });
  assert.equal(r.status, 'error');
  assert.equal(exitCodeFor(r), 2);
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.errors, [{ area: 'catalog', item: 'App Store lookup failed: App Store catalog lookup came back empty' }]);
  const text = formatReport(r);
  assert.match(text, /Could not check/);
  assert.match(text, /exit 2/);
});

test('formatReport lists drift by area with fixes, then info, and never listing text', async () => {
  const apps = [...BASE, salon(), listing(NEWAPP, 'Brand New Thing')];
  const r = await watch({ apps, stamps: stampsOf(BASE), radar: { as_of: '2026-11-06', age_days: 26 } });
  const text = formatReport(r);
  assert.ok(text.indexOf('App notes') < text.indexOf('Guess My App') && text.indexOf('Guess My App') < text.indexOf('Review Radar snapshot'));
  assert.match(text, /fix: /);
  assert.match(text, /Known and expected/);
  assert.match(text, /item\(s\) to fix \(exit 1\)/);
  for (const out of [text, JSON.stringify(r)]) assert.doesNotMatch(out, /ZZLISTING|ZZNOTES|Every pose shows/);
});

// ------------------------------------------------------------------ --stamp

test('stampApps records { name, version, desc, checkedAt } in id order, and refuses a bad batch whole', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, 'catalog-watch.json'));
  const apps = [...BASE, listing(NEWAPP, 'Brand New Thing')];
  const deps = { loadCatalog: async () => apps, loadNotes: () => NOTES, file, now: () => new Date(2026, 11, 2, 23) };

  const one = await stampApps({ ids: [SNAKE, CADETS] }, deps);
  assert.deepEqual(one.stamped.map((s) => s.appId), [SNAKE, CADETS]);
  const written = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(written), [String(SNAKE), String(CADETS)].sort());
  assert.deepEqual(written[CADETS], { name: 'Cosmic Cadets', version: '1.0', desc: descStamp(description(CADETS)), checkedAt: '2026-12-02' });

  const before = readFileSync(file, 'utf8');
  for (const ids of [[TOEHOLD, 123], [NEWAPP]]) {
    const r = await stampApps({ ids }, deps);
    assert.match(r.error, /Nothing stamped/);
    assert.equal(readFileSync(file, 'utf8'), before, 'nothing written');
  }
  assert.match((await stampApps({ ids: [NEWAPP] }, deps)).error, /no appNote yet/);

  const all = await stampApps({ all: true }, deps);
  assert.equal(all.stamped.length, 4);
  assert.deepEqual(all.skipped, [{ appId: NEWAPP, name: 'Brand New Thing' }]);
  assert.deepEqual(Object.keys(readStamps(file).data).map(Number), [...BASE.map((a) => a.trackId)].sort((a, b) => a - b));
  // Exactly what the watch compares: a stamped catalog has no stamp drift.
  const r = await watch({ readStamps: () => readStamps(file) });
  assert.deepEqual(about(r, 'stamps'), []);

  writeFileSync(file, '{ "1": { "version": "1.0" } }');
  assert.match(readStamps(file).error, /needs \{ version, desc/);
  assert.match((await stampApps({ all: true }, deps)).error, /fix the file first/);
});

test('the committed stamps file parses', () => {
  const { data, error } = readStamps(STAMPS_FILE);
  assert.equal(error, undefined);
  assert.ok(Object.keys(data).length > 0);
});

test('the CLI refuses unknown or mismatched arguments before any network call (exit 2)', () => {
  const script = fileURLToPath(new URL('../scripts/catalog-watch.mjs', import.meta.url));
  for (const args of [['--dryrun'], ['--dry-run'], ['--json', '--sync-issue'], ['--stamp'], ['--stamp', 'abc'], ['--stamp-all', '--json']]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /usage: /);
  }
});

// ------------------------------------------------------------------ issue sync: a fake GitHub API

/** A small stand-in for the REST API: issues (and PRs) with labels, labels,
 *  comments, and pages of `pageSize` with a Link header the way GitHub
 *  sends them (the next page under /repositories/<id>/). `failOn(method,
 *  path)` returns an HTTP status to fail that request with. Records every
 *  request with its method, path and auth. */
async function fakeGitHub({ issues = [], labels = [], down = false, dropLabels = false, failOn = () => null, pageSize = 100, nextLink } = {}) {
  const state = { issues: structuredClone(issues), labels: new Set(labels), comments: [], requests: [] };
  let next = Math.max(0, ...state.issues.map((i) => i.number)) + 1;
  let apiUrl = '';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.authorization ?? null, body });
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    if (down) return send(503, { message: 'Service Unavailable' });
    const failed = failOn(req.method, url.pathname);
    if (failed) return send(failed, { message: 'injected failure' });
    const base = '/repos/o/r';
    const m = url.pathname.match(/^\/repos\/o\/r\/issues\/(\d+)(\/comments|\/labels)?$/);
    if (req.method === 'GET' && (url.pathname === `${base}/issues` || url.pathname === '/repositories/1/issues')) {
      const label = url.searchParams.get('labels');
      const all = state.issues.filter((i) => i.state === url.searchParams.get('state') && i.labels.some((l) => l.name === label));
      const page = Number(url.searchParams.get('page') ?? 1);
      const more = page * pageSize < all.length;
      const link = nextLink ?? `${apiUrl}/repositories/1/issues?labels=${label}&state=open&per_page=${pageSize}&page=${page + 1}`;
      return send(200, all.slice((page - 1) * pageSize, page * pageSize), more ? { link: `<${link}>; rel="next", <${apiUrl}/repositories/1/issues?page=99>; rel="last"` } : {});
    }
    if (req.method === 'GET' && url.pathname === `${base}/labels/${LABEL}`) {
      return state.labels.has(LABEL) ? send(200, { name: LABEL }) : send(404, { message: 'Not Found' });
    }
    if (req.method === 'POST' && url.pathname === `${base}/labels`) {
      state.labels.add(body.name);
      return send(201, { name: body.name });
    }
    if (req.method === 'POST' && url.pathname === `${base}/issues`) {
      // dropLabels: what GitHub does with labels a token may not set.
      const issue = { number: next++, title: body.title, body: body.body, state: 'open', labels: dropLabels ? [] : body.labels.map((name) => ({ name })) };
      state.issues.push(issue);
      return send(201, issue);
    }
    const issue = m && state.issues.find((i) => i.number === Number(m[1]));
    if (issue && req.method === 'POST' && m[2] === '/labels') {
      issue.labels.push(...body.labels.map((name) => ({ name })));
      return send(200, issue.labels);
    }
    if (issue && req.method === 'POST' && m[2]) {
      state.comments.push({ issue: issue.number, body: body.body });
      return send(201, { id: state.comments.length });
    }
    if (issue && req.method === 'PATCH' && !m[2]) {
      Object.assign(issue, body);
      return send(200, issue);
    }
    return send(404, { message: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${server.address().port}`;
  return { state, apiUrl, close: () => new Promise((resolve) => server.close(resolve)) };
}

const opened = (number, body = 'old', extra = {}) => ({ number, title: ISSUE_TITLE, body, state: 'open', labels: [{ name: LABEL }], ...extra });
const writes = (gh) => gh.state.requests.filter((r) => r.method !== 'GET');
const RUN = 'https://github.com/o/r/actions/runs/123';

/** A drift report from the fixtures: Quokka Ledger's two title words to classify. */
async function driftReport(extraApps = []) {
  const apps = [...BASE, salon(), listing(QUOKKA, 'Quokka Ledger'), ...extraApps];
  return watch({ apps, notes: apps.map((a) => noteOf(a, 'An iPad-only app on iPad')).map((n) => (n.appId === SALON ? n : { ...n, note: 'on iPhone and iPad' })), stamps: stampsOf(apps) });
}
const clean = () => watch();

async function withGitHub(t, setup, run) {
  const gh = await fakeGitHub(setup);
  t.after(gh.close);
  return run(gh, (report, opts = {}) => syncIssue(report, { repo: 'o/r', token: 'fake-token', apiUrl: gh.apiUrl, date: '2026-12-02', runUrl: RUN, ...opts }));
}

test('sync: drift and no open issue creates the label, then one labelled issue', async (t) => {
  const report = await driftReport();
  assert.equal(report.status, 'drift');
  await withGitHub(t, {}, async (gh, sync) => {
    const r = await sync(report);
    assert.equal(r.action, 'created');
    assert.deepEqual(gh.state.requests.map((q) => `${q.method} ${q.path.split('?')[0]}`), [
      'GET /repos/o/r/issues', 'GET /repos/o/r/labels/catalog-watch', 'POST /repos/o/r/labels', 'POST /repos/o/r/issues',
    ]);
    assert.ok(gh.state.requests.every((q) => q.auth === 'Bearer fake-token'));
    const [issue] = gh.state.issues;
    assert.equal(r.issue, issue.number);
    assert.equal(issue.title, ISSUE_TITLE);
    assert.deepEqual(issue.labels, [{ name: LABEL }]);
    assert.match(issue.body, /### Guess My App title words/);
    assert.match(issue.body, /- \[ \] \*\*Quokka Ledger\*\* \(6900000002\): classify title word "ledger"/);
    assert.match(issue.body, /  Fix: in `agent-core\/game\.mjs`, add "ledger" to GENERIC_WORDS/);
    assert.match(issue.body, /List last changed 2026-12-02 by \[this run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/123\)/);
    assert.doesNotMatch(issue.body, /Offside Eye/, 'info items stay out of the issue');
  });
});

test('sync: a label GitHub silently dropped on create is added again, so the next run finds the issue', async (t) => {
  await withGitHub(t, { labels: [LABEL], dropLabels: true }, async (gh, sync) => {
    const r = await sync(await driftReport());
    assert.equal(r.action, 'created');
    assert.deepEqual(writes(gh).map((q) => `${q.method} ${q.path}`), ['POST /repos/o/r/issues', `POST /repos/o/r/issues/${r.issue}/labels`]);
    assert.equal((await sync(await driftReport())).action, 'unchanged');
    assert.equal(gh.state.issues.length, 1);
  });
});

test('sync: a dropped label that cannot be added again closes the new issue and fails, so issues never pile up', async (t) => {
  const setup = { labels: [LABEL], dropLabels: true, failOn: (m, p) => (m === 'POST' && /\/issues\/\d+\/labels$/.test(p) ? 403 : null) };
  await withGitHub(t, setup, async (gh, sync) => {
    for (let day = 0; day < 3; day++) {
      await assert.rejects(sync(await driftReport()), /labels answered HTTP 403.*closed issue #\d+ again/);
    }
    assert.deepEqual(gh.state.issues.filter((i) => i.state === 'open'), [], 'no unlabelled issue left open');
    assert.ok(gh.state.issues.every((i) => i.state_reason === 'not_planned'));
    assert.equal(gh.state.comments.length, 0);
  });
});

test('sync: the label is not created again when it exists', async (t) => {
  await withGitHub(t, { labels: [LABEL] }, async (gh, sync) => {
    assert.equal((await sync(await driftReport())).action, 'created');
    assert.deepEqual(writes(gh).map((q) => q.path), ['/repos/o/r/issues']);
  });
});

test('sync: an identical run is a no-op (GET only), a changed list rewrites the body with no comment', async (t) => {
  await withGitHub(t, { labels: [LABEL] }, async (gh, sync) => {
    const first = await driftReport();
    await sync(first);
    const created = gh.state.requests.length;
    // The next day's run: same list, new run link and date.
    const again = await sync(first, { date: '2026-12-03', runUrl: 'https://github.com/o/r/actions/runs/124' });
    assert.equal(again.action, 'unchanged');
    assert.deepEqual(gh.state.requests.slice(created).map((q) => q.method), ['GET']);

    const changed = await driftReport([listing(NEWAPP, 'Brand New Thing')]);
    const before = gh.state.issues[0].body;
    const updated = await sync(changed, { date: '2026-12-04' });
    assert.equal(updated.action, 'updated');
    const w = writes(gh).slice(-1);
    assert.deepEqual(w.map((q) => [q.method, Object.keys(q.body)]), [['PATCH', ['body']]]);
    assert.notEqual(gh.state.issues[0].body, before);
    assert.match(gh.state.issues[0].body, /Brand New Thing/);
    assert.equal(gh.state.comments.length, 0, 'no comment, no notification');
  });
});

test('sync: a Review Radar snapshot that stays stopped does not rewrite the issue day after day', async (t) => {
  await withGitHub(t, { labels: [LABEL] }, async (gh, sync) => {
    const day = (age) => watch({ radar: { as_of: '2026-11-06', age_days: age } });
    assert.equal((await sync(await day(26))).action, 'created');
    assert.equal((await sync(await day(27), { date: '2026-12-03' })).action, 'unchanged');
    assert.equal((await sync(await day(28), { date: '2026-12-04' })).action, 'unchanged');
    assert.deepEqual(writes(gh).map((q) => q.method), ['POST']);
  });
});

test('sync: reviews that stay stopped under a daily refresh do not rewrite the issue either', async (t) => {
  await withGitHub(t, { labels: [LABEL] }, async (gh, sync) => {
    const day = (n) => watch({ radar: { as_of: `2026-12-${28 + n}`, age_days: 0, newest_review: '2026-12-13', review_gap_days: 15 + n } });
    assert.equal((await sync(await day(0))).action, 'created');
    assert.equal((await sync(await day(1), { date: '2026-12-03' })).action, 'unchanged');
    assert.equal((await sync(await day(2), { date: '2026-12-04' })).action, 'unchanged');
    assert.deepEqual(writes(gh).map((q) => q.method), ['POST']);
  });
});

test('sync: follows every page, so 100 labelled PRs ahead of the issue do not hide it', async (t) => {
  const prs = Array.from({ length: 100 }, (_, i) => opened(i + 1, 'a PR', { pull_request: { url: 'x' } }));
  await withGitHub(t, { issues: [...prs, opened(101)], labels: [LABEL], pageSize: 30 }, async (gh, sync) => {
    const r = await sync(await driftReport());
    assert.equal(r.action, 'updated');
    assert.equal(r.issue, 101);
    assert.equal(gh.state.issues.length, 101, 'no second issue');
    const gets = gh.state.requests.filter((q) => q.method === 'GET').map((q) => q.path);
    assert.equal(gets.length, 4);
    assert.ok(gets.slice(1).every((p) => p.startsWith('/repositories/1/issues?')), 'the Link header is followed as GitHub sends it');
  });
  // A page link off the API is never followed: the token would go with it.
  await withGitHub(t, { issues: [opened(1), opened(2)], labels: [LABEL], pageSize: 1, nextLink: 'https://evil.example/repositories/1/issues?page=2' }, async (gh, sync) => {
    await assert.rejects(sync(await driftReport()), /next page of issues off its API/);
    assert.equal(gh.state.requests.length, 1);
  });
  // Past the page cap the run stops rather than guess which issue is the one.
  await withGitHub(t, { issues: Array.from({ length: 12 }, (_, i) => opened(i + 1)), labels: [LABEL], pageSize: 1 }, async (gh, sync) => {
    await assert.rejects(sync(await driftReport()), /carry the catalog-watch label: close the extra ones by hand/);
    assert.deepEqual(writes(gh), []);
  });
});

test('sync: a close that keeps failing posts no comment, day after day', async (t) => {
  await withGitHub(t, { issues: [opened(4)], failOn: (m) => (m === 'PATCH' ? 500 : null) }, async (gh, sync) => {
    for (let day = 0; day < 3; day++) {
      const err = await sync(await clean()).then(() => null, (e) => e);
      assert.match(err.message, /PATCH \/repos\/o\/r\/issues\/4 answered HTTP 500/);
      assert.deepEqual(err.calls.filter((c) => c.ok && c.method !== 'GET'), [], 'nothing written');
    }
    assert.equal(gh.state.comments.length, 0, 'no comment, no notification');
    assert.equal(gh.state.issues[0].state, 'open');
  });
});

test('sync: a failure after some writes says which writes went through', async (t) => {
  // The duplicate closes; rewriting the kept issue then fails.
  await withGitHub(t, { issues: [opened(4), opened(5)], failOn: (m, p) => (m === 'PATCH' && p.endsWith('/4') ? 500 : null) }, async (gh, sync) => {
    const err = await sync(await driftReport()).then(() => null, (e) => e);
    assert.match(err.message, /PATCH \/repos\/o\/r\/issues\/4 answered HTTP 500/);
    assert.deepEqual(err.calls.filter((c) => c.ok && c.method !== 'GET').map((c) => `${c.method} ${c.path}`),
      ['PATCH /repos/o/r/issues/5', 'POST /repos/o/r/issues/5/comments']);
  });
});

test('sync: an edited body without its digest is rewritten', async (t) => {
  await withGitHub(t, { issues: [opened(7, 'someone rewrote this')] }, async (gh, sync) => {
    const r = await sync(await driftReport());
    assert.equal(r.action, 'updated');
    assert.equal(r.issue, 7);
    assert.deepEqual(writes(gh).map((q) => `${q.method} ${q.path}`), ['PATCH /repos/o/r/issues/7']);
  });
});

test('sync: clean closes the open issue with one short comment; clean with none open touches nothing', async (t) => {
  await withGitHub(t, { issues: [opened(4)] }, async (gh, sync) => {
    const r = await sync(await clean());
    assert.equal(r.action, 'closed');
    // Closed first, then the comment (see the failing-close test below).
    assert.deepEqual(writes(gh).map((q) => `${q.method} ${q.path}`), ['PATCH /repos/o/r/issues/4', 'POST /repos/o/r/issues/4/comments']);
    assert.deepEqual(gh.state.comments, [{ issue: 4, body: `Caught up on 2026-12-02: Catalog Watch found nothing to fix ([this run](${RUN})).` }]);
    assert.equal(gh.state.issues[0].state, 'closed');
    assert.equal(gh.state.issues[0].state_reason, 'completed');

    const after = gh.state.requests.length;
    assert.equal((await sync(await clean())).action, 'none');
    assert.deepEqual(gh.state.requests.slice(after).map((q) => q.method), ['GET']);
  });
});

test('sync: several open issues keep the oldest and close the rest as duplicates; a labelled PR is ignored', async (t) => {
  const issues = [opened(9), opened(3), opened(5), opened(2, 'a PR', { pull_request: { url: 'x' } })];
  await withGitHub(t, { issues, labels: [LABEL] }, async (gh, sync) => {
    const r = await sync(await driftReport());
    assert.equal(r.action, 'updated');
    assert.equal(r.issue, 3);
    assert.deepEqual(r.closed, [5, 9]);
    assert.deepEqual(gh.state.comments.map((c) => [c.issue, c.body]), [
      [5, 'Duplicate of #3: Catalog Watch keeps one issue open.'], [9, 'Duplicate of #3: Catalog Watch keeps one issue open.'],
    ]);
    assert.deepEqual(gh.state.issues.filter((i) => i.state === 'open').map((i) => i.number).sort(), [2, 3]);
    assert.ok(gh.state.issues.find((i) => i.number === 5).state_reason === 'not_planned');
    assert.ok(!writes(gh).some((q) => q.path.includes('/issues/2')), 'the PR is never touched');
  });
});

test('sync: a check that could not run leaves the issue alone (no request at all)', async (t) => {
  const outage = await watch({ loadCatalog: async () => { throw new Error('503'); } });
  await withGitHub(t, { issues: [opened(4)] }, async (gh, sync) => {
    const r = await sync(outage);
    assert.equal(r.action, 'untouched');
    assert.deepEqual(gh.state.requests, []);
    assert.equal(gh.state.issues[0].state, 'open');
  });
});

test('sync: a GitHub outage throws before any write', async (t) => {
  await withGitHub(t, { issues: [opened(4)], down: true }, async (gh, sync) => {
    await assert.rejects(sync(await clean()), /GitHub GET \/repos\/o\/r\/issues\?.* answered HTTP 503/);
    assert.deepEqual(writes(gh), []);
  });
});

test('sync: --dry-run sends GETs only, records every write it would make, and needs no token', async (t) => {
  await withGitHub(t, { issues: [opened(9), opened(3)] }, async (gh, sync) => {
    const r = await sync(await driftReport(), { dryRun: true, token: undefined });
    assert.equal(r.action, 'updated');
    assert.deepEqual(writes(gh), [], 'nothing but GET reached the API');
    assert.ok(gh.state.requests.every((q) => q.auth === null));
    assert.deepEqual(r.calls.filter((c) => c.dryRun).map((c) => `${c.method} ${c.path}`), [
      'PATCH /repos/o/r/issues/9', 'POST /repos/o/r/issues/9/comments', 'PATCH /repos/o/r/issues/3',
    ]);
    assert.equal(gh.state.issues.every((i) => i.state === 'open' && i.body === 'old'), true);
  });
  await withGitHub(t, {}, async (gh, sync) => {
    const r = await sync(await driftReport(), { dryRun: true });
    assert.equal(r.action, 'created');
    assert.equal(r.issue, null);
    assert.deepEqual(r.calls.filter((c) => c.dryRun).map((c) => c.path), ['/repos/o/r/labels', '/repos/o/r/issues']);
    assert.deepEqual(writes(gh), []);
  });
});

test('sync: refuses without a token, a bad repo, or an API URL that is not https (or this machine)', async () => {
  const report = await clean();
  const base = { repo: 'o/r', token: 't', date: '2026-12-02', fetchImpl: () => { throw new Error('must not fetch'); } };
  await assert.rejects(syncIssue(report, { ...base, token: '' }), /GITHUB_TOKEN is not set/);
  await assert.rejects(syncIssue(report, { ...base, repo: 'o/r/../x' }), /owner\/repo/);
  await assert.rejects(syncIssue(report, { ...base, apiUrl: 'http://api.example.com' }), /refusing GitHub API URL/);
  await assert.rejects(syncIssue({ findings: [] }, base), /not a Catalog Watch report/);
  // fetch would quote a malformed token whole in its error; this never does.
  for (const token of ['ghs_SENTINEL\nX-Evil: 1', 'ghs_SENTINEL\u0000', 'ghs_SENTINEL é']) {
    await assert.rejects(syncIssue(report, { ...base, token }), (err) => /GITHUB_TOKEN is malformed/.test(err.message) && !err.message.includes('SENTINEL'));
  }
  // Actions' real GITHUB_TOKEN is longer than 255 characters: it passes the
  // check and reaches fetch (which this stub refuses).
  await assert.rejects(syncIssue(report, { ...base, token: `ghs_${'A1b2'.repeat(300)}` }), (err) => !/malformed/.test(err.message) && /must not fetch/.test(err.message));
});

// ------------------------------------------------------------------ issue body

test('issue body: app names are escaped markdown, with no mention, reference, link or HTML', () => {
  const name = 'Evil **Bold** [x](http://evil.example) @someone #12 <img src=x onerror=alert(1)> _u_ `c` www.evil.example\nnext';
  assert.equal(escapeMarkdown('Tabwise: Bills & Invoices'), 'Tabwise: Bills &amp; Invoices');
  const report = { status: 'drift', findings: [{ area: 'notes', appId: NEWAPP, name, item: 'no appNote', fix: 'write it @team', severity: 'drift' }] };
  const body = issueBody(report, { date: '2026-12-02', runUrl: 'javascript:alert(1)' });
  const line = body.split('\n').find((l) => l.startsWith('- [ ]'));
  assert.ok(line.startsWith(`- [ ] **Evil \\*\\*Bold\\*\\* \\[x\\]\\(http:\u2060//evil\\.example\\) @\u2060someone \\#\u206012 &lt;img src=x onerror=alert\\(1\\)&gt; \\_u\\_ \\\`c\\\` www\u2060\\.evil\\.example next** (${NEWAPP}): no appNote`), line);
  for (const bad of ['<img', '](http', '@someone', '#12', 'http://', '\nnext']) assert.ok(!body.includes(bad), bad);
  assert.match(body, /Fix: write it @\u2060team/);
  assert.match(body, /by a local run\./, 'a URL that is not an Actions run is not linked');
  // GitHub links GH-12 and commit SHAs in the rendered text, past any backslash.
  assert.equal(escapeMarkdown('GH-12 Notes'), 'GH\u2060\\-12 Notes');
  assert.equal(escapeMarkdown('Build c33e8562'), 'Build c\u206033e8562');
  assert.equal(escapeMarkdown('Budget 503020'), 'Budget 503020', 'six digits are no SHA');
});

test('issue body: a list too long for one issue stops short of GitHub\'s limit; an item past the cap still changes the digest', () => {
  const digest = (b) => /digest=([0-9a-f]{12})/.exec(b)[1];
  const report = (n, { last = 'z', name = (i) => `App ${i}`, fix = 'in `agent-core/game.mjs`, add it to GENERIC_WORDS or NAME_WORDS' } = {}) => ({
    status: 'drift',
    findings: Array.from({ length: n }, (_, i) => ({ area: 'guess', appId: NEWAPP + i, name: name(i), item: `classify title word "w${i === n - 1 ? last : i}"`, fix, severity: 'drift' })),
  });
  const body = issueBody(report(400), { date: '2026-12-02', runUrl: RUN });
  assert.equal(body.match(/^- \[ \] /gm).length, MAX_ITEMS);
  assert.match(body, new RegExp(`\u2026and ${400 - MAX_ITEMS} more: run \`npm run catalog:watch\` locally`));
  assert.match(body, /Catalog Watch found 400 things/);
  assert.notEqual(digest(issueBody(report(400, { last: 'y' }))), digest(body));
  // Long lines hit the character budget before the item cap.
  const long = issueBody(report(150, { name: () => '*'.repeat(120), fix: 'x'.repeat(1500) }));
  assert.ok(long.length < 65_536, `${long.length} characters`);
  assert.match(long, /\u2026and \d+ more/);
  // A short list is whole, with no "more" line.
  assert.doesNotMatch(issueBody(report(3)), /more: run/);
});

test('issue body: never listing text (descriptions, release notes), from a report over the real checks', async () => {
  const report = await driftReport([listing(NEWAPP, 'Brand New Thing')]);
  const body = issueBody(report, { date: '2026-12-02', runUrl: RUN });
  assert.doesNotMatch(body, /ZZLISTING|ZZNOTES|Every pose shows|fixed a crash|A calm app/);
  assert.doesNotMatch(JSON.stringify(report), /ZZLISTING|ZZNOTES/);
  assert.match(body, /<!-- catalog-watch digest=[0-9a-f]{12} -->/);
});

// ------------------------------------------------------------------ (g) deploys: fake backends, a fake compare API

const SHA_MAIN = 'c0ffee0000000000000000000000000000000001';
const SHA_OLD = '58037e4400000000000000000000000000000002';
const SHA_BRANCH = 'b4a7c40000000000000000000000000000000003';
const SHA_GONE = 'dead000000000000000000000000000000000004';
const NOW = new Date('2026-12-02T15:00:00Z');
const LONG_AGO = '2026-11-20T09:00:00Z';
const slug = (name) => (name === 'Vercel' ? 'vercel' : 'cloudrun');

/**
 * Both backends' GET /api/agent and the two GitHub calls the check makes, on
 * one 127.0.0.1 server. A backend is a list of answers, one per request (the
 * last one repeats): a commit, null (a build from before the version check,
 * which answers { ok, hasKey, auth } only), an HTTP status, or 'hang'.
 * `compares` maps 'base...head' to a compare answer; anything else is 404,
 * GitHub's answer for a commit it does not know. Records every request.
 */
async function fakeDeploys({ vercel = [SHA_MAIN], cloudrun = [SHA_MAIN], main = SHA_MAIN, mainStatus = 200, compares = {} } = {}) {
  const requests = [];
  const seen = { vercel: 0, cloudrun: 0 };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname, auth: req.headers.authorization ?? null });
    const send = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const backend = /^\/(vercel|cloudrun)\/api\/agent$/.exec(url.pathname)?.[1];
    if (backend) {
      const plan = backend === 'vercel' ? vercel : cloudrun;
      const answer = plan[Math.min(seen[backend]++, plan.length - 1)];
      if (answer === 'hang') return undefined;   // the client's timeout ends it
      if (typeof answer === 'number') return send(answer, { error: 'unavailable' });
      return send(200, { ok: true, hasKey: true, auth: 'adc', ...(answer === null ? {} : { commit: answer, commitSource: 'image' }) });
    }
    if (url.pathname === '/repos/o/r/branches/main') {
      return mainStatus === 200 ? send(200, { name: 'main', commit: { sha: main } }) : send(mainStatus, { message: 'unavailable' });
    }
    const key = /^\/repos\/o\/r\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/.exec(url.pathname)?.[1];
    if (key && compares[key]) return send(200, compares[key]);
    return send(404, { message: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
  return { requests, url, close, gh: () => requests.filter((r) => r.path.startsWith('/repos/')) };
}

/** A compare answer: `files` as paths (or file objects), `commits` of them
 *  committed at `at`, oldest first, as GitHub lists them. */
function compared(status, files = [], { commits = 1, at = LONG_AGO } = {}) {
  return {
    status,
    total_commits: commits,
    commits: Array.from({ length: Math.min(commits, 250) }, (_, i) => ({ sha: `${i}`, commit: { committer: { date: at } } })),
    files: files.map((f) => (typeof f === 'string' ? { filename: f, status: 'modified' } : f)),
  };
}
const since = (base, head = SHA_MAIN) => `${base}...${head}`;

/** checkDeploys over the fake: `run(over)` runs the real check. */
async function withDeploys(t, setup) {
  const fake = await fakeDeploys(setup);
  t.after(fake.close);
  const opts = {
    backends: BACKENDS.map((b) => ({ ...b, url: `${fake.url}/${slug(b.name)}/api/agent` })),
    repo: 'o/r',
    token: 'fake-token',
    apiUrl: fake.url,
    env: {},
    timeoutMs: 2_000,
    now: () => NOW,
  };
  return { fake, run: (over = {}) => checkDeploys({ ...opts, ...over }) };
}
const items = (r) => r.findings.map((f) => `${f.severity}: ${f.item}`);

// What the Cloud Run image serves, from a real compare's paths.
const SERVED = ['ai-lab/agent-core/tools.mjs', 'ai-lab/api/agent.mjs', 'ai-lab/server.mjs', 'ai-lab/package-lock.json', 'ai-lab/Dockerfile'];
const ELSEWHERE = ['review-radar/public/gold_snapshot.json', 'Hangman/index.html', 'README.md', '.github/workflows/catalog-watch.yml'];
const FRONT_END = ['ai-lab/src/app/app.ts', 'ai-lab/public/favicon.ico', 'ai-lab/README.md', 'ai-lab/scripts/tour-snapshot.mjs', 'ai-lab/dev-server.mjs'];
const CATALOG_WATCH_AND_TESTS = [
  'ai-lab/agent-core/catalog-watch.test.mjs', 'ai-lab/agent-core/api.test.mjs', 'ai-lab/agent-core/catalog-watch.mjs',
  'ai-lab/agent-core/catalog-watch.json', 'ai-lab/agent-core/catalog-issue.mjs', 'ai-lab/agent-core/catalog-deploys.mjs',
  'ai-lab/agent-core/trapcapture.mjs',
];

test('deploys: what each backend serves (Vercel: all of ai-lab/; Cloud Run: the image, less tests and Catalog Watch)', () => {
  for (const p of SERVED) assert.ok(servedByCloudRun(p) && servedByVercel(p), p);
  for (const p of ['ai-lab/agent-core/tours.snapshot.json', 'ai-lab/agent-core/traps.source.json', 'ai-lab/agent-core/build-info.json', 'ai-lab/.dockerignore', 'ai-lab/package.json']) {
    assert.ok(servedByCloudRun(p), p);
  }
  for (const p of [...FRONT_END, ...CATALOG_WATCH_AND_TESTS, 'ai-lab/server.mjs.orig', 'ai-lab/api-notes/agent.mjs']) {
    assert.ok(!servedByCloudRun(p) && servedByVercel(p), p);
  }
  for (const p of [...ELSEWHERE, 'ai-lab', 'xai-lab/server.mjs', undefined]) assert.ok(!servedByCloudRun(p) && !servedByVercel(p), String(p));
});

/** Every module `entry` loads through relative static imports (and import()
 *  of a literal), as absolute file paths. */
function importGraph(entry) {
  const seen = new Set();
  const visit = (url) => {
    const path = fileURLToPath(url);
    if (seen.has(path)) return;
    seen.add(path);
    const code = readFileSync(url, 'utf8');
    const specs = /^\s*(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|^\s*import\s*['"](\.{1,2}\/[^'"]+)['"]|\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gm;
    for (const m of code.matchAll(specs)) visit(new URL(m[1] ?? m[2] ?? m[3], url));
  };
  visit(entry);
  return seen;
}

test('deploys: the Cloud Run rule leaves out exactly the agent-core/ and api/ modules server.mjs never loads', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const repoPath = (p) => `ai-lab/${relative(root, p).split(sep).join('/')}`;
  const loaded = new Set([...importGraph(new URL('../server.mjs', import.meta.url))].map(repoPath));
  assert.ok(loaded.has('ai-lab/agent-core/version.mjs') && loaded.has('ai-lab/agent-core/jsonfile.mjs'), [...loaded].join(' '));
  for (const p of loaded) assert.ok(servedByCloudRun(p), `${p} is loaded by server.mjs, so a change to it needs a redeploy`);

  const own = (dir) => readdirSync(new URL(`../${dir}/`, import.meta.url)).map((f) => `ai-lab/${dir}/${f}`);
  const modules = [...own('agent-core'), ...own('api')].filter((p) => p.endsWith('.mjs') && !p.endsWith('.test.mjs'));
  assert.deepEqual(modules.filter((p) => !loaded.has(p)).sort(), Object.keys(NOT_SERVED).filter((p) => p.endsWith('.mjs')).sort(),
    'a module server.mjs does not load belongs in NOT_SERVED (with why), and one it loads must not be there');

  // Data: a JSON file counts for Cloud Run exactly when a loaded module names it.
  const sources = [...loaded].map((p) => readFileSync(new URL(`../${p.slice('ai-lab/'.length)}`, import.meta.url), 'utf8')).join('\n');
  for (const p of own('agent-core').filter((x) => x.endsWith('.json'))) {
    assert.equal(servedByCloudRun(p), sources.includes(`'./${basename(p)}'`), p);
  }
});

test('deploys: a backend built before the version check is drift with its redeploy, and GitHub is not asked', async (t) => {
  const { fake, run } = await withDeploys(t, { vercel: [null], cloudrun: [null] });
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(items(r), [
    'drift: Vercel does not report its commit (built before the version check)',
    'drift: Cloud Run does not report its commit (built before the version check)',
  ]);
  assert.match(r.findings[0].fix, /^redeploy main on Vercel; .*VERCEL_GIT_COMMIT_SHA/);
  assert.equal(r.findings[1].fix, CLOUD_RUN_REDEPLOY);
  assert.deepEqual(r.summary, { Vercel: 'no commit', 'Cloud Run': 'no commit' });
  assert.deepEqual(fake.gh(), [], 'no GitHub call while no backend reports a commit');
});

test('deploys: the Cloud Run fix is the whole redeploy: two clean exports, the server tests, build and deploy', () => {
  for (const step of [
    'git archive origin/main ai-lab | tar -x -C "$B"',
    'git archive origin/main ai-lab | tar -x -C "$T"',
    '(cd "$T/ai-lab" && npm ci && npm run test:server)',
    "R=$(gcloud run services describe ai-lab-agent --region us-central1 --format='value(spec.template.spec.containers[0].image)') && R=${R%:*}",
    'gcloud builds submit "$B/ai-lab" --tag "$R:vN"',
    'gcloud run deploy ai-lab-agent --image "$R:vN" --region us-central1',
  ]) assert.ok(CLOUD_RUN_REDEPLOY.includes(step), step);
  // The issue says commands run from ai-lab/; git archive needs the repo root.
  assert.match(CLOUD_RUN_REDEPLOY, /`cd "\$\(git rev-parse --show-toplevel\)" && git fetch origin && /);
  assert.ok(CLOUD_RUN_REDEPLOY.indexOf('only if those tests pass') < CLOUD_RUN_REDEPLOY.indexOf('gcloud builds submit'));
});

test('deploys: the README\'s Cloud Run block is one && chain, so failing tests stop the build', () => {
  // Pasted whole: a line that does not chain would build and deploy after
  // `npm run test:server` failed.
  const fences = readFileSync(new URL('../README.md', import.meta.url), 'utf8').split('```');
  const blocks = fences.filter((b, i) => i % 2 === 1 && b.includes('gcloud run deploy'));
  assert.equal(blocks.length, 1, 'one Cloud Run block in the README');
  const lines = blocks[0].trim().split('\n');
  assert.equal(lines.shift(), 'bash');
  lines.forEach((line, i) => {
    if (i < lines.length - 1) assert.match(line, / &&$/, line);
    // zsh runs a pasted # as a command unless interactivecomments is set.
    assert.ok(!/(^|\s)#/.test(line), `no comment: ${line}`);
  });
  const at = (text) => lines.findIndex((l) => l.includes(text));
  for (const step of [
    'cd "$(git rev-parse --show-toplevel)" && git fetch origin',
    'git archive origin/main ai-lab | tar -x -C "$B"',
    'git archive origin/main ai-lab | tar -x -C "$T"',
    '(cd "$T/ai-lab" && npm ci && npm run test:server)',
    "R=$(gcloud run services describe ai-lab-agent --region us-central1 --format='value(spec.template.spec.containers[0].image)') && R=${R%:*}",
    'gcloud builds submit "$B/ai-lab" --tag "$R:vN"',
    'gcloud run deploy ai-lab-agent --image "$R:vN" --region us-central1',
  ]) {
    assert.ok(at(step) >= 0, `README block: ${step}`);
    assert.ok(CLOUD_RUN_REDEPLOY.includes(step), `fix text: ${step}`);
  }
  assert.ok(at('npm run test:server') < at('gcloud builds submit'));
  assert.ok(at('gcloud builds submit') < at('gcloud run deploy'));
});

test('deploys: both on main is clean, with one look at main and no comparison', async (t) => {
  const { fake, run } = await withDeploys(t, {});
  const r = await run();
  assert.deepEqual(r, { findings: [], errors: [], summary: { Vercel: 'c0ffee0', 'Cloud Run': 'c0ffee0', main: 'c0ffee0' } });
  assert.deepEqual(fake.gh().map((q) => q.path), ['/repos/o/r/branches/main']);
});

test('deploys: GitHub answering "identical" is clean too', async (t) => {
  const { run } = await withDeploys(t, { cloudrun: [SHA_OLD], compares: { [since(SHA_OLD)]: compared('identical', [], { commits: 0 }) } });
  const r = await run();
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.errors, []);
});

test('deploys: behind main only in files a backend does not serve is no drift (front end and other projects for Cloud Run)', async (t) => {
  const { run } = await withDeploys(t, {
    vercel: [SHA_BRANCH],
    cloudrun: [SHA_OLD],
    compares: {
      [since(SHA_OLD)]: compared('ahead', [...ELSEWHERE, ...FRONT_END], { commits: 6 }),
      [since(SHA_BRANCH)]: compared('ahead', ELSEWHERE, { commits: 2 }),
    },
  });
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(items(r), [
    'info: Vercel runs b4a7c40; main has moved on only in files it does not serve',
    'info: Cloud Run runs 58037e4; main has moved on only in files it does not serve',
  ]);
});

test('deploys: behind main in files it serves is drift, with the count, a few paths and the fix', async (t) => {
  const { fake, run } = await withDeploys(t, {
    vercel: [SHA_OLD],
    cloudrun: [SHA_OLD],
    compares: { [since(SHA_OLD)]: compared('ahead', [...ELSEWHERE, ...SERVED, ...FRONT_END], { commits: 9 }) },
  });
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(items(r), [
    'drift: Vercel runs 58037e4, 10 relevant files changed on main since: `Dockerfile`, `README.md`, `agent-core/tools.mjs` and 7 more',
    'drift: Cloud Run runs 58037e4, 5 relevant files changed on main since: `Dockerfile`, `agent-core/tools.mjs`, `api/agent.mjs` and 2 more',
  ]);
  assert.match(r.findings[0].fix, /^check the Vercel deployment for 58037e4 /);
  assert.equal(r.findings[1].fix, CLOUD_RUN_REDEPLOY);
  assert.deepEqual(r.summary, { Vercel: '58037e4', 'Cloud Run': '58037e4', main: 'c0ffee0' });
  // One comparison serves both backends; the token goes to GitHub, never to a backend.
  assert.deepEqual(fake.gh().map((q) => q.path), ['/repos/o/r/branches/main', `/repos/o/r/compare/${since(SHA_OLD)}`]);
  assert.ok(fake.gh().every((q) => q.auth === 'Bearer fake-token'));
  assert.ok(fake.requests.filter((q) => q.path.endsWith('/api/agent')).every((q) => q.auth === null && q.method === 'GET'));
});

test('deploys: a change to tests or Catalog Watch alone is no drift for Cloud Run, and is for Vercel', async (t) => {
  const { run } = await withDeploys(t, {
    vercel: [SHA_OLD],
    cloudrun: [SHA_OLD],
    compares: { [since(SHA_OLD)]: compared('ahead', CATALOG_WATCH_AND_TESTS, { commits: 3 }) },
  });
  const r = await run();
  assert.deepEqual(items(r), [
    'drift: Vercel runs 58037e4, 7 relevant files changed on main since: `agent-core/api.test.mjs`, `agent-core/catalog-deploys.mjs`, `agent-core/catalog-issue.mjs` and 4 more',
    'info: Cloud Run runs 58037e4; main has moved on only in files it does not serve',
  ]);
});

test('deploys: a renamed file counts by its old path too', async (t) => {
  const moved = { filename: 'ai-lab/scripts/radar.mjs', previous_filename: 'ai-lab/agent-core/radar.mjs', status: 'renamed' };
  const { run } = await withDeploys(t, { cloudrun: [SHA_OLD], compares: { [since(SHA_OLD)]: compared('ahead', [moved]) } });
  assert.deepEqual(items(await run()), ['drift: Cloud Run runs 58037e4, 1 relevant file changed on main since: `agent-core/radar.mjs`']);
});

test('deploys: a commit GitHub does not know (404) is drift: built from an unpushed or rewritten commit', async (t) => {
  const { run } = await withDeploys(t, { vercel: [SHA_GONE], cloudrun: [SHA_GONE] });
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(items(r), [
    'drift: Vercel runs dead000, a commit GitHub does not know (built from an unpushed or rewritten commit)',
    'drift: Cloud Run runs dead000, a commit GitHub does not know (built from an unpushed or rewritten commit)',
  ]);
  assert.match(r.findings[0].fix, /^redeploy main on Vercel/);
  assert.equal(r.findings[1].fix, CLOUD_RUN_REDEPLOY);
});

test('deploys: a commit off main (behind or diverged) also counts its own side, since the two split', async (t) => {
  const { fake, run } = await withDeploys(t, {
    cloudrun: [SHA_BRANCH],
    vercel: [SHA_OLD],
    compares: {
      // Cloud Run: built from a branch ahead of main, which changed a served file.
      [since(SHA_BRANCH)]: compared('behind', [], { commits: 0 }),
      [since(SHA_MAIN, SHA_BRANCH)]: compared('ahead', ['ai-lab/agent-core/tools.mjs', 'ai-lab/README.md']),
      // Vercel: diverged, but both sides only outside ai-lab/.
      [since(SHA_OLD)]: compared('diverged', ['Hangman/index.html']),
      [since(SHA_MAIN, SHA_OLD)]: compared('ahead', ['review-radar/README.md']),
    },
  });
  const r = await run();
  assert.deepEqual(r.errors, []);
  assert.deepEqual(items(r), [
    'info: Vercel runs 58037e4, which is not on main, but differs from it only in files it does not serve',
    'drift: Cloud Run runs b4a7c40, which is not on main; 1 relevant file changed on main or on its branch since the two split: `agent-core/tools.mjs`',
  ]);
  assert.equal(r.findings[1].fix, CLOUD_RUN_REDEPLOY);
  assert.equal(fake.gh().filter((q) => q.path.includes('/compare/')).length, 4);
});

test('deploys: GitHub lists 300 files at most, so a capped list without a served file is still drift', async (t) => {
  const many = (n) => Array.from({ length: n }, (_, i) => `review-radar/data/part-${String(i).padStart(3, '0')}.json`);
  const { run } = await withDeploys(t, {
    vercel: [SHA_OLD],
    cloudrun: [SHA_BRANCH],
    compares: {
      [since(SHA_OLD)]: compared('ahead', [...many(298), ...SERVED.slice(0, 2)], { commits: 40 }),
      [since(SHA_BRANCH)]: compared('ahead', many(COMPARE_FILE_CAP), { commits: 300 }),
    },
  });
  const r = await run();
  assert.deepEqual(items(r), [
    'drift: Vercel runs 58037e4, 2+ relevant files changed on main since: `agent-core/tools.mjs`, `api/agent.mjs`',
    "drift: Cloud Run runs b4a7c40, and more files changed on main since than GitHub lists (300), so a relevant change can't be ruled out",
  ]);
  assert.equal(r.findings[1].fix, CLOUD_RUN_REDEPLOY);
});

test('deploys: a comparison too large to list its files is drift too, never clean', async (t) => {
  const huge = { ...compared('ahead', [], { commits: 900 }), files: undefined };
  const { run } = await withDeploys(t, { cloudrun: [SHA_OLD], compares: { [since(SHA_OLD)]: huge } });
  assert.match(items(await run())[0], /^drift: Cloud Run runs 58037e4, and more files changed on main since than GitHub lists/);
});

test('deploys: Vercel a few minutes behind is a deploy in progress (info); hours behind is drift; Cloud Run gets no grace', async (t) => {
  const fresh = new Date(NOW.getTime() - 4 * 60_000).toISOString();
  const { run } = await withDeploys(t, {
    vercel: [SHA_OLD],
    cloudrun: [SHA_OLD],
    compares: { [since(SHA_OLD)]: compared('ahead', SERVED, { commits: 2, at: fresh }) },
  });
  const r = await run();
  assert.deepEqual(items(r), [
    'info: Vercel runs 58037e4; main changed 5 relevant files since, all in commits from the last 4 min, so its deploy is likely still running',
    'drift: Cloud Run runs 58037e4, 5 relevant files changed on main since: `Dockerfile`, `agent-core/tools.mjs`, `api/agent.mjs` and 2 more',
  ]);
  const later = await run({ now: () => new Date(NOW.getTime() + 2 * 3_600_000) });
  assert.equal(later.findings[0].severity, 'drift');
});

test('deploys: a cold start that fails once is retried; a backend that never answers is an error, not drift', async (t) => {
  const { fake, run } = await withDeploys(t, { vercel: [503, SHA_MAIN], cloudrun: ['hang', 'hang'] });
  const r = await run({ timeoutMs: 300 });
  assert.deepEqual(r.findings, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /^Cloud Run did not answer GET \/api\/agent: .*(timeout|aborted)/i);
  assert.deepEqual(r.summary, { Vercel: 'c0ffee0', 'Cloud Run': 'no answer', main: 'c0ffee0' });
  assert.equal(fake.requests.filter((q) => q.path === '/vercel/api/agent').length, 2, 'Vercel: one retry after a 503');
  assert.equal(fake.requests.filter((q) => q.path === '/cloudrun/api/agent').length, 2, 'Cloud Run: two tries, then an error');
});

test('deploys: an answer that is not the lab\'s health check is an error; a malformed commit reads as none', async (t) => {
  const { run } = await withDeploys(t, { vercel: [404], cloudrun: ['not-a-sha'] });
  const r = await run();
  assert.deepEqual(r.errors, ['Vercel did not answer GET /api/agent: HTTP 404']);
  assert.deepEqual(items(r), ['drift: Cloud Run does not report its commit (built before the version check)']);
});

test('deploys: a GitHub failure is an error, never drift; no token means anonymous GETs; a bad token is never printed', async (t) => {
  const down = await withDeploys(t, { cloudrun: [SHA_OLD], mainStatus: 503 });
  const r = await down.run();
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.errors, [
    'Vercel runs c0ffee0, but comparing it with main failed: GitHub GET /repos/o/r/branches/main answered HTTP 503',
    'Cloud Run runs 58037e4, but comparing it with main failed: GitHub GET /repos/o/r/branches/main answered HTTP 503',
  ]);

  const anon = await withDeploys(t, { cloudrun: [SHA_OLD], compares: { [since(SHA_OLD)]: compared('ahead', ELSEWHERE) } });
  await anon.run({ token: '' });
  assert.ok(anon.fake.gh().length && anon.fake.gh().every((q) => q.auth === null));

  const bad = await withDeploys(t, { cloudrun: [SHA_OLD] });
  const refused = await bad.run({ token: 'ghs_SENTINEL\nX-Evil: 1' });
  assert.ok(refused.errors.length === 2 && refused.errors.every((e) => /GITHUB_TOKEN is malformed/.test(e) && !e.includes('SENTINEL')), refused.errors.join('\n'));
  assert.deepEqual(bad.fake.gh(), []);
  const offsite = await bad.run({ apiUrl: 'http://api.example.com' });
  assert.match(offsite.errors[0], /refusing GitHub API URL/);
});

test('deploys: GitHub answering an unknown comparison status is an error', async (t) => {
  const { run } = await withDeploys(t, { cloudrun: [SHA_OLD], compares: { [since(SHA_OLD)]: { status: 'sideways', files: [] } } });
  assert.deepEqual((await run()).errors, ['Cloud Run runs 58037e4, but comparing it with main failed: GitHub answered a comparison without a known status']);
});

test('deploys in the watch: drift under its own heading, last, in the report and the issue, with commits in the summary', async (t) => {
  const { run } = await withDeploys(t, {
    vercel: [null],
    cloudrun: [SHA_OLD],
    compares: { [since(SHA_OLD)]: compared('ahead', [...SERVED, ...FRONT_END], { commits: 7 }) },
  });
  const r = await watch({ radar: { as_of: '2026-11-06', age_days: 26 }, checkDeploys: () => run() });
  assert.equal(r.status, 'drift');
  assert.equal(exitCodeFor(r), 1);
  assert.deepEqual(r.findings.filter((f) => f.area === 'deploys').map((f) => f.item), [
    'Cloud Run runs 58037e4, 5 relevant files changed on main since: `Dockerfile`, `agent-core/tools.mjs`, `api/agent.mjs` and 2 more',
    'Vercel does not report its commit (built before the version check)',
  ]);
  assert.deepEqual(r.summary.deploys, { Vercel: 'no commit', 'Cloud Run': '58037e4', main: 'c0ffee0' });

  const text = formatReport(r);
  assert.match(text, /deploys: Vercel no commit, Cloud Run 58037e4, main c0ffee0/);
  assert.ok(text.indexOf('Review Radar snapshot\n') < text.indexOf('Deploys (Vercel and Cloud Run)\n'), text);
  assert.ok(text.includes(`  - Cloud Run runs 58037e4, 5 relevant files changed on main since: \`Dockerfile\`, \`agent-core/tools.mjs\`, \`api/agent.mjs\` and 2 more\n    fix: ${CLOUD_RUN_REDEPLOY}`), text);

  const body = issueBody(r, { date: '2026-12-02', runUrl: RUN });
  const section = body.slice(body.indexOf('### Deploys (Vercel and Cloud Run)'));
  assert.ok(body.indexOf('### Review Radar snapshot') < body.indexOf('### Deploys (Vercel and Cloud Run)'), body);
  assert.ok(section.startsWith([
    '### Deploys (Vercel and Cloud Run)',
    '',
    '- [ ] Cloud Run runs 58037e4, 5 relevant files changed on main since: `Dockerfile`, `agent-core/tools.mjs`, `api/agent.mjs` and 2 more',
    `  Fix: ${CLOUD_RUN_REDEPLOY}`,
    '- [ ] Vercel does not report its commit (built before the version check)',
    '  Fix: redeploy main on Vercel; ',
  ].join('\n')), section);
  assert.match(body, /missing from John's App Store catalog, or behind on in its deploys/);
  assert.doesNotMatch(body, /<(?!!-- catalog-watch digest)/, 'no HTML but the digest comment');
});

test('deploys in the watch: a backend that does not answer is exit 2, and the issue is left alone', async (t) => {
  const { run } = await withDeploys(t, { cloudrun: [503] });
  const r = await watch({ checkDeploys: () => run() });
  assert.equal(r.status, 'error');
  assert.equal(exitCodeFor(r), 2);
  assert.deepEqual(r.findings.filter((f) => f.area === 'deploys'), []);
  assert.deepEqual(r.errors, [{ area: 'deploys', item: 'Cloud Run did not answer GET /api/agent: HTTP 503' }]);
  assert.match(formatReport(r), /Deploys \(Vercel and Cloud Run\): Cloud Run did not answer GET \/api\/agent: HTTP 503/);
  await withGitHub(t, { issues: [opened(4)] }, async (gh, sync) => {
    assert.equal((await sync(r)).action, 'untouched');
    assert.deepEqual(gh.state.requests, []);
    assert.equal(gh.state.issues[0].body, 'old');
  });
  // A check that throws outright is an error the same way.
  const broken = await watch({ checkDeploys: async () => { throw new Error('boom'); } });
  assert.deepEqual(broken.errors, [{ area: 'deploys', item: 'deploy check failed: boom' }]);
});
