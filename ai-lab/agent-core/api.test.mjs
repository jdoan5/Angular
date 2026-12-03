// API guard + agent loop regression suite — no network, no Gemini.
//   node --test agent-core/api.test.mjs
//
// The handlers are driven with credentials unset, so every request that gets
// past the guards stops at the 503 credential gate before any model call. The
// loop tests inject a scripted stand-in for the GenAI client instead. At the
// end, the Concierge's grounding: the profile it repeats as fact, and the
// catalog facts tools.mjs derives (against a stubbed fetch).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import agentHandler, { sanitizeHistory, historyForTurn, visitorError } from '../api/agent.mjs';
import missionHandler from '../api/mission.mjs';
import tourHandler from '../api/tour.mjs';
import { runAgentStream, sourcesOf } from './agent.mjs';
import { seal, unseal } from './game.mjs';
import {
  sourceOf, TRACKED,
  _setFetcherForTests as _setRadarFetcherForTests, _setClockForTests as _setRadarClockForTests,
  _resetCacheForTests as _resetRadarForTests,
} from './radar.mjs';
import {
  tourKey, selectShots, _setCatalogForTests, _setFetcherForTests, _setSnapshotForTests, _resetForTests,
} from './tours.mjs';
import { getDeveloperProfile, listMyApps, getAppDetails, isIPadOnly, getJSON, useFreshLookups } from './tools.mjs';
import { deployedCommit, BUILD_INFO_FILE } from './version.mjs';

// Read lazily by client.mjs, so clearing them here is early enough.
for (const k of ['GEMINI_API_KEY', 'GEMINI_AUTH', 'GEMINI_VERTEX', 'GOOGLE_CLOUD_PROJECT']) {
  delete process.env[k];
}

// ------------------------------------------------------------------ helpers

// The in-memory limiter allows 8/min per IP, so every call gets its own.
let ipSeq = 0;
const nextIp = () => `203.0.113.${++ipSeq}`;

function mockReq({ method = 'POST', headers = {}, body, ip = nextIp(), url = '/api/test' } = {}) {
  return { method, url, headers: { 'x-forwarded-for': ip, ...headers }, body, socket: {} };
}

function mockRes() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 200, body: undefined, chunks: [], headers: {}, writableEnded: false });
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => { res.body = obj; res.writableEnded = true; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.write = (s) => { res.chunks.push(s); return true; };
  res.end = () => { res.writableEnded = true; };
  return res;
}

async function call(handler, opts) {
  const res = mockRes();
  await handler(mockReq(opts), res);
  return res;
}

const JSON_TYPE = { 'content-type': 'application/json' };
const NO_KEY_BODY = { error: 'The lab\'s agents are offline right now — try again later.', code: 'NO_KEY' };
const ENDPOINTS = [
  ['agent', agentHandler, { agent: 'reviews', message: 'How is Toehold rated?' }],
  ['mission', missionHandler, { skill: 'addition', tier: 1 }],
  // Toehold: a visible app, so the body passes every check before the 503.
  ['tour', tourHandler, { appId: 6801322941 }],
];

/** A scripted GenAI client. `script` is a list of rounds (each a list of
 *  chunks) or a function (roundIndex) => chunks. Records every request. */
function fakeAI(script) {
  const requests = [];
  return {
    requests,
    models: {
      async generateContentStream(params) {
        const i = requests.length;
        // Snapshot: the loop keeps pushing to the same contents array.
        requests.push({ contents: structuredClone(params.contents), config: { ...params.config } });
        const chunks = typeof script === 'function' ? script(i) : script[i];
        if (!chunks) throw new Error(`unexpected model call #${i}`);
        return (async function* () { yield* chunks; })();
      },
    },
  };
}

const chunk = (parts, finishReason) => ({
  candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }],
});
const fnCall = (name, id, args = {}) => ({ functionCall: { name, args, ...(id ? { id } : {}) } });
const text = (t) => ({ text: t });

/** Run one turn; resolves to the events plus the error, if it threw. */
async function runTurn({ agent = 'concierge', history = [], message = 'hi', context, ai }) {
  const events = [];
  let error = null;
  try {
    await runAgentStream(agent, history, message, (e) => events.push(e), undefined, context, { ai });
  } catch (err) {
    error = err;
  }
  return { events, error, of: (type) => events.filter((e) => e.type === type) };
}

/** A Guess-shaped context whose onFinish is observable. */
function gameCtx() {
  const ctx = {
    state: { appId: 1, name: 'Secret App', url: '', asked: 3, over: false },
    systemSuffix: '\nSECRET APP FACT SHEET: (test)',
    finished: 0,
    onFinish: (send) => {
      ctx.finished++;
      send({ type: 'game', token: 'sealed', asked: 3, remaining: 17, over: ctx.state.over === true });
    },
  };
  return ctx;
}

const NO_ANSWER_RE = /ran out of tool budget/;

// ---------------------------------------------------------- H1: request guard

for (const [name, handler, body] of ENDPOINTS) {
  test(`${name}: form-encoded POST is refused with 415`, async () => {
    const res = await call(handler, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      // What Vercel would have parsed out of `agent=reviews&message=...`.
      body,
    });
    assert.equal(res.statusCode, 415);
    assert.deepEqual(res.body, { error: 'JSON only' });
  });

  test(`${name}: missing content-type is refused with 415`, async () => {
    const res = await call(handler, { body });
    assert.equal(res.statusCode, 415);
  });

  test(`${name}: text/plain (the other no-preflight type) is refused with 415`, async () => {
    const res = await call(handler, { headers: { 'content-type': 'text/plain;charset=UTF-8' }, body });
    assert.equal(res.statusCode, 415);
  });

  for (const site of ['cross-site', 'same-site']) {
    test(`${name}: Sec-Fetch-Site ${site} is refused with 403`, async () => {
      const res = await call(handler, { headers: { ...JSON_TYPE, 'sec-fetch-site': site }, body });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.body, { error: 'cross-site request' });
    });
  }

  test(`${name}: same-origin JSON reaches the credential gate (503)`, async () => {
    const res = await call(handler, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' },
      body,
    });
    assert.equal(res.statusCode, 503);
    // The page shows this text as is, on the public site too: a sentence for
    // visitors and a code, never the setup detail (which env var).
    assert.deepEqual(res.body, NO_KEY_BODY);
    assert.doesNotMatch(JSON.stringify(res.body), /GEMINI|GOOGLE_|API_KEY|credential|configured|\.env/i);
  });

  test(`${name}: JSON without Sec-Fetch-Site (curl, servers) reaches the credential gate (503)`, async () => {
    const res = await call(handler, { headers: JSON_TYPE, body });
    assert.equal(res.statusCode, 503);
  });

  test(`${name}: refused requests do not spend the visitor's rate limit`, async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i++) {
      const res = await call(handler, { ip, headers: { ...JSON_TYPE, 'sec-fetch-site': 'cross-site' }, body });
      assert.equal(res.statusCode, 403);
    }
    const res = await call(handler, { ip, headers: { ...JSON_TYPE, 'sec-fetch-site': 'same-origin' }, body });
    assert.equal(res.statusCode, 503);
  });
}

test('agent: GET health still answers 200 with no content-type', async () => {
  const res = await call(agentHandler, { method: 'GET' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.hasKey, false);
});

// ------------------------------------------------------ which commit it runs

const SHA_A = '0123456789abcdef0123456789abcdef01234567';
const SHA_B = 'fedcba9876543210fedcba9876543210fedcba98';

/** A build-info.json in a temp dir, as its URL. */
function buildInfo(t, text) {
  const dir = mkdtempSync(join(tmpdir(), 'build-info-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'build-info.json');
  if (text !== undefined) writeFileSync(file, text);
  return pathToFileURL(file);
}
const info = (commit) => JSON.stringify({ commit, committedAt: '2026-12-02T18:00:00-08:00' });
const PLACEHOLDER = '{"commit": "$Format:%H$", "committedAt": "$Format:%cI$"}\n';

test('deployedCommit: Vercel\'s env var wins over build-info.json', (t) => {
  const file = buildInfo(t, info(SHA_B));
  assert.deepEqual(deployedCommit({ env: { VERCEL_GIT_COMMIT_SHA: SHA_A }, file }), { commit: SHA_A, source: 'vercel' });
  assert.deepEqual(deployedCommit({ env: {}, file }), { commit: SHA_B, source: 'image' });
  // Upper case is still a commit id; it is reported the way git prints it.
  assert.deepEqual(deployedCommit({ env: { VERCEL_GIT_COMMIT_SHA: SHA_A.toUpperCase() }, file }), { commit: SHA_A, source: 'vercel' });
});

test('deployedCommit: the $Format placeholders of a checkout read as unknown', (t) => {
  assert.deepEqual(deployedCommit({ env: {}, file: buildInfo(t, PLACEHOLDER) }), { commit: null, source: null });
});

test('deployedCommit: malformed values, a broken file and no file read as unknown', (t) => {
  const file = buildInfo(t, PLACEHOLDER);
  for (const bad of ['', ' ', SHA_A.slice(0, 7), SHA_A.slice(1), `${SHA_A}0`, ` ${SHA_A}`, `${SHA_A}\n`, SHA_A.replace('a', 'g'), '$Format:%H$', 'HEAD']) {
    assert.deepEqual(deployedCommit({ env: { VERCEL_GIT_COMMIT_SHA: bad }, file }), { commit: null, source: null }, JSON.stringify(bad));
  }
  for (const text of [info(SHA_A.slice(2)), info(42), info(null), info([SHA_A]), '{"committedAt": "x"}', '[]', 'null', '{ not json', '']) {
    assert.deepEqual(deployedCommit({ env: {}, file: buildInfo(t, text) }), { commit: null, source: null }, text);
  }
  assert.deepEqual(deployedCommit({ env: {}, file: buildInfo(t) }), { commit: null, source: null }, 'no file');
});

test('agent: GET adds commit and commitSource to { ok, hasKey, auth }, and nothing else', async (t) => {
  const saved = process.env.VERCEL_GIT_COMMIT_SHA;
  t.after(() => {
    if (saved === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = saved;
  });
  process.env.VERCEL_GIT_COMMIT_SHA = SHA_A;
  const vercel = await call(agentHandler, { method: 'GET' });
  assert.equal(vercel.statusCode, 200);
  assert.deepEqual(vercel.body, { ok: true, hasKey: false, auth: 'aistudio', commit: SHA_A, commitSource: 'vercel' });

  // Without it, the committed build-info.json: unknown in a checkout, the
  // archived commit in a `git archive` export (how the Cloud Run image is built).
  delete process.env.VERCEL_GIT_COMMIT_SHA;
  const own = await call(agentHandler, { method: 'GET' });
  const { commit, source } = deployedCommit({ env: {} });
  assert.deepEqual(own.body, { ok: true, hasKey: false, auth: 'aistudio', commit, commitSource: source });
});

// ------------------------------------------- GET ?radar=1, the date chip

// Exported 2026-11-06, as the snapshot John's Analyst was reading in December.
const RADAR_SNAPSHOT = { generated_at: '2026-11-06T20:01:25Z', overview: [], rating_by_version: [], weekly_velocity: [] };
const RADAR_AT = Date.parse(RADAR_SNAPSHOT.generated_at);

/** The snapshot fetcher and clock behind radar.mjs, restored after the test. */
function stubRadar(t, { fetcher = async () => RADAR_SNAPSHOT, now = RADAR_AT + 3_600_000 } = {}) {
  _resetRadarForTests();
  _setRadarFetcherForTests(fetcher);
  _setRadarClockForTests(() => now);
  t.after(() => {
    _setRadarFetcherForTests(null);
    _setRadarClockForTests(null);
    _resetRadarForTests();
  });
}

test('agent: GET ?radar=1 answers the snapshot\'s date and age without credentials, edge-cached', async (t) => {
  stubRadar(t);
  const res = await call(agentHandler, { method: 'GET', url: '/api/agent?radar=1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { as_of: '2026-11-06', age_days: 0, stale: false });
  assert.equal(res.headers['cache-control'], 'public, s-maxage=900');
});

test('agent: GET ?radar=1 on an old snapshot says how old, in days', async (t) => {
  stubRadar(t, { now: RADAR_AT + 26 * 86_400_000 });
  const res = await call(agentHandler, { method: 'GET', url: '/api/agent?radar=1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { as_of: '2026-11-06', age_days: 26, stale: true });
  // The same numbers the Analyst's tools hand the model.
  const { as_of, age_days, stale } = sourceOf(RADAR_SNAPSHOT, false, RADAR_AT + 26 * 86_400_000);
  assert.deepEqual(res.body, { as_of, age_days, stale });
});

test('agent: GET ?radar=1 after a failed refresh flags the last good copy and holds it a minute', async (t) => {
  t.mock.method(console, 'error', () => {});
  stubRadar(t);
  assert.equal((await call(agentHandler, { method: 'GET', url: '/api/agent?radar=1' })).statusCode, 200);
  _setRadarFetcherForTests(async () => { throw new Error('raw.githubusercontent.com 503'); });
  _resetRadarForTests({ keepCopy: true });
  const res = await call(agentHandler, { method: 'GET', url: '/api/agent?radar=1' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { as_of: '2026-11-06', age_days: 0, stale: false, fetch_error: true });
  assert.equal(res.headers['cache-control'], 'public, s-maxage=60');
});

test('agent: GET ?radar=1 with no copy at all is a visitor-safe 503, never cached', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  stubRadar(t, { fetcher: async () => { throw new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com'); } });
  const res = await call(agentHandler, { method: 'GET', url: '/api/agent?radar=1' });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { error: 'The Review Radar snapshot is unavailable right now.' });
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.doesNotMatch(JSON.stringify(res.body), /ENOTFOUND|github/i, 'the cause stays in the log');
  assert.equal(logged.mock.callCount(), 1);
});

test('agent: GET radar= anything but 1 is 400; the plain GET is unchanged and never reads the snapshot', async (t) => {
  let fetches = 0;
  stubRadar(t, { fetcher: async () => { fetches++; return RADAR_SNAPSHOT; } });
  for (const q of ['radar=0', 'radar=true', 'radar=', 'radar=2&radar=1']) {
    const res = await call(agentHandler, { method: 'GET', url: `/api/agent?${q}` });
    assert.equal(res.statusCode, 400, q);
    assert.deepEqual(res.body, { error: 'radar must be 1' });
  }
  const { commit, source } = deployedCommit();
  const health = { ok: true, hasKey: false, auth: 'aistudio', commit, commitSource: source };
  for (const url of ['/api/agent', '/api/agent?', '/api/agent?app=1', '/api/agent?Radar=1']) {
    const res = await call(agentHandler, { method: 'GET', url });
    assert.equal(res.statusCode, 200, String(url));
    assert.deepEqual(res.body, health, String(url));
    assert.equal(res.headers['cache-control'], undefined, 'the health check stays uncached');
  }
  assert.equal(fetches, 0);
});

test('build-info.json holds its $Format placeholders in a checkout, the archived commit in an export', () => {
  const committed = JSON.parse(readFileSync(BUILD_INFO_FILE, 'utf8'));
  assert.deepEqual(Object.keys(committed), ['commit', 'committedAt']);
  if (committed.commit === '$Format:%H$') {
    assert.equal(committed.committedAt, '$Format:%cI$');
    assert.deepEqual(deployedCommit({ env: {} }), { commit: null, source: null });
  } else {
    // A `git archive` export (npm run test:server before a Cloud Run build).
    assert.match(committed.commit, /^[0-9a-f]{40}$/);
    assert.match(committed.committedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    assert.deepEqual(deployedCommit({ env: {} }), { commit: committed.commit, source: 'image' });
  }
});

test('the repo-root .gitattributes marks build-info.json export-subst', (t) => {
  const attributes = new URL('../../.gitattributes', import.meta.url);
  if (!existsSync(attributes)) return t.skip('no repo-root .gitattributes here (an export of ai-lab/ alone)');
  assert.match(readFileSync(attributes, 'utf8'), /^ai-lab\/agent-core\/build-info\.json export-subst$/m);
});

test('mission: GET is still 405', async () => {
  const res = await call(missionHandler, { method: 'GET' });
  assert.equal(res.statusCode, 405);
});

// ------------------------------------------------------- Screenshot Tour

// The handler reads the catalog through tours.mjs's seam, so none of these
// touch iTunes. Streak Rings is in it to prove the hidden rule.
const TOUR_APP = 6801322941;
const HIDDEN_APP = 6784836738;
const tourShot = (n) => `https://is1-ssl.mzstatic.com/image/thumb/PurpleSource211/v4/ab/cd/ef/toe-0000/${n}.png/392x696bb.jpg`;
const TOUR_CATALOG = [
  {
    wrapperType: 'software', trackId: TOUR_APP, trackName: 'Toehold: Sudoku Explained', version: '1.0',
    description: 'A panel sits beside your board and keeps a live inventory of the techniques available right now.',
    artworkUrl512: 'https://is1-ssl.mzstatic.com/image/thumb/Purple211/v4/ab/46/49/x/AppIcon.png/512x512bb.jpg',
    screenshotUrls: ['01', '02', '03', '05', '04'].map(tourShot),
  },
  {
    wrapperType: 'software', trackId: HIDDEN_APP, trackName: 'Streak Rings', version: '1.0.3',
    description: 'Habit tracker made only for Apple Watch.', artworkUrl512: '',
    screenshotUrls: ['a', 'b', 'c'].map(tourShot),
  },
];
const TOUR_KEY = tourKey(TOUR_APP, '1.0', selectShots(TOUR_CATALOG[0]));
const TOUR_SNAPSHOT = {
  [TOUR_APP]: {
    tour: {
      appId: TOUR_APP, name: 'Toehold: Sudoku Explained', version: '1.0', tourKey: TOUR_KEY,
      shots: selectShots(TOUR_CATALOG[0]).map((url) => ({ url })),
      callouts: [{ shot: 0, box_2d: [716, 30, 930, 969], label: 'Available techniques', quote: 'keeps a live inventory of the techniques available right now' }],
      dropped: { count: 0, reasons: {} },
    },
    receipt: { model: 'gemini-3.5-flash', ms: 7800, promptTokenCount: 5257, imageTokens: 4312, candidatesTokenCount: 700, thoughtsTokenCount: 200, attempts: 1, mediaResolution: 'MEDIA_RESOLUTION_HIGH' },
  },
};

function stubTour(t, snapshot = {}) {
  _resetForTests();
  _setCatalogForTests(async () => TOUR_CATALOG);
  _setSnapshotForTests(snapshot);
  // If a bug ever routed one of these to a live tour, it would fail here,
  // fetching screenshots, before any model call.
  _setFetcherForTests(async () => { throw new Error('tests must not fetch screenshots'); });
  t.after(() => _resetForTests());
}

/** Credentials that exist but are never used: every test that sets them
 *  stops at a snapshot or a 400 before the model client is built. */
function fakeKey(t) {
  process.env.GEMINI_API_KEY = 'test-key-never-sent';
  t.after(() => { delete process.env.GEMINI_API_KEY; });
}

const lines = (res) => res.chunks.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('tour: PUT is 405', async () => {
  const res = await call(tourHandler, { method: 'PUT', headers: JSON_TYPE, body: { appId: TOUR_APP } });
  assert.equal(res.statusCode, 405);
});

test('tour: GET strip answers without credentials, edge-cached', async (t) => {
  stubTour(t);
  const res = await call(tourHandler, { method: 'GET', url: '/api/tour' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'public, s-maxage=600, stale-while-revalidate=3600');
  assert.deepEqual(res.body.apps.map((a) => a.appId), [TOUR_APP], 'the hidden app is not in the strip');
  const [app] = res.body.apps;
  assert.equal(app.tourKey, TOUR_KEY);
  assert.equal(app.hasSnapshot, false);
  assert.deepEqual(app.shots, ['01', '02', '03', '05'].map((n) => tourShot(n).replace('392x696bb.jpg', '600x1300bb.jpg')));
});

test('tour: GET a ready tour is 200 from the snapshot, without credentials', async (t) => {
  stubTour(t, TOUR_SNAPSHOT);
  const res = await call(tourHandler, { method: 'GET', url: `/api/tour?app=${TOUR_APP}&key=${encodeURIComponent(TOUR_KEY)}` });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'public, s-maxage=86400');
  assert.equal(res.body.source, 'snapshot');
  assert.equal(res.body.tour.tourKey, TOUR_KEY);
  assert.equal(res.body.receipt.attempts, 1);
});

test('tour: GET is 404 needsLive with no ready tour, 409 stale for an old key', async (t) => {
  stubTour(t);
  const miss = await call(tourHandler, { method: 'GET', url: `/api/tour?app=${TOUR_APP}&key=${encodeURIComponent(TOUR_KEY)}` });
  assert.equal(miss.statusCode, 404);
  assert.deepEqual(miss.body, { needsLive: true });
  assert.equal(miss.headers['cache-control'], 'no-store');
  for (const key of ['&key=6801322941:0.9:000000000000', '']) {
    const stale = await call(tourHandler, { method: 'GET', url: `/api/tour?app=${TOUR_APP}${key}` });
    assert.equal(stale.statusCode, 409);
    assert.deepEqual(stale.body, { error: 'stale', tourKey: TOUR_KEY });
  }
});

test('tour: GET refuses non-numeric, hidden and unknown apps with 400', async (t) => {
  stubTour(t, TOUR_SNAPSHOT);
  for (const app of ['abc', '6801322941abc', '', '1.5', '-1', '__proto__', '99999999999999999']) {
    const res = await call(tourHandler, { method: 'GET', url: `/api/tour?app=${encodeURIComponent(app)}&key=x` });
    assert.equal(res.statusCode, 400, `app=${app}`);
  }
  for (const app of [HIDDEN_APP, 424242]) {
    const res = await call(tourHandler, { method: 'GET', url: `/api/tour?app=${app}&key=x` });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { error: 'not in the tour' });
  }
});

test('tour: POST with a bad appId is 400 before the 503 gate', async () => {
  for (const appId of ['__proto__', 1.5, '6801322941abc', '6801322941', null, {}, [TOUR_APP]]) {
    const res = await call(tourHandler, { headers: JSON_TYPE, body: { appId } });
    assert.equal(res.statusCode, 400, JSON.stringify(appId));
  }
  const none = await call(tourHandler, { headers: JSON_TYPE, body: {} });
  assert.equal(none.statusCode, 400);
});

test('tour: POST for the hidden app is 400, not the 503 gate', async () => {
  const res = await call(tourHandler, { headers: JSON_TYPE, body: { appId: HIDDEN_APP, fresh: true } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'not in the tour' });
});

test('tour: POST without credentials is 503 with the visitor message and code NO_KEY', async () => {
  const res = await call(tourHandler, { headers: JSON_TYPE, body: { appId: TOUR_APP } });
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, NO_KEY_BODY);
});

test('tour: POST for an app outside the catalog is 400 once credentials exist, with no stream', async (t) => {
  stubTour(t);
  fakeKey(t);
  const res = await call(tourHandler, { headers: JSON_TYPE, body: { appId: 424242 } });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'not in the tour' });
  assert.deepEqual(res.chunks, []);
});

test('tour: POST streams a ready tour as NDJSON with no model call', async (t) => {
  stubTour(t, TOUR_SNAPSHOT);
  fakeKey(t);
  const res = await call(tourHandler, { headers: { ...JSON_TYPE, 'sec-fetch-site': 'same-origin' }, body: { appId: TOUR_APP } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-cache, no-transform');
  const events = lines(res);
  assert.deepEqual(events.map((e) => e.type), ['tour', 'done']);
  assert.equal(events[0].source, 'snapshot');
  assert.equal(events[0].tour.tourKey, TOUR_KEY);
  assert.equal(res.writableEnded, true);
});

test('tour: a live tour that fails reports a visitor-safe error in the stream', async (t) => {
  t.mock.method(console, 'warn', () => {});
  stubTour(t);
  fakeKey(t);
  // fresh:true skips the ready tour; the stubbed fetcher throws before any
  // model call, and the stream carries only the generic line.
  const res = await call(tourHandler, { headers: JSON_TYPE, body: { appId: TOUR_APP, fresh: true } });
  assert.equal(res.statusCode, 200);
  const events = lines(res);
  assert.deepEqual(events.at(-1), { type: 'error', error: 'The live tour failed — try again in a moment.' });
  assert.ok(!res.chunks.join('').includes('must not fetch'), 'internals stay in the log');
});

// The review probe: 'close' fired 5 ms into a 30 ms catalog load, before the
// old listener existed, and the tour went on to fetch four screenshots. A
// real ServerResponse whose visitor left earlier emits nothing to a late
// listener but reads destroyed, so both paths are covered.
for (const [how, leave] of [
  ['close fires', (res) => res.emit('close')],
  ['the response is already destroyed', (res) => { res.destroyed = true; }],
]) {
  test(`tour: a visitor who leaves during the catalog load starts nothing (${how})`, async (t) => {
    stubTour(t);
    fakeKey(t);
    const req = mockReq({ headers: JSON_TYPE, body: { appId: TOUR_APP, fresh: true } });
    const res = mockRes();
    let fetches = 0;
    _setFetcherForTests(async () => { fetches++; throw new Error('nobody is there'); });
    _setCatalogForTests(async () => {
      await new Promise((r) => setTimeout(r, 5));
      leave(res);
      await new Promise((r) => setTimeout(r, 25));
      return TOUR_CATALOG;
    });
    await tourHandler(req, res);
    assert.equal(fetches, 0);
    assert.deepEqual(res.chunks, [], 'no stream is started');
  });
}

test('tour: POST is rate limited per IP (429 after 8 a minute)', async () => {
  const ip = nextIp();
  for (let i = 0; i < 8; i++) {
    const res = await call(tourHandler, { ip, headers: JSON_TYPE, body: { appId: HIDDEN_APP } });
    assert.equal(res.statusCode, 400);
  }
  const res = await call(tourHandler, { ip, headers: JSON_TYPE, body: { appId: HIDDEN_APP } });
  assert.equal(res.statusCode, 429);
});

// ------------------------------------------------------ H2: loop cost ceilings

// The budget tests call a tool the agent does not have: it counts against the
// budget like any call but answers in a few bytes. With get_developer_profile,
// 16 results passed the 150K contents cap once the profile grew to 15 app
// notes, and the turn stopped there instead of on the budget under test.
const CHEAP = 'not_a_tool';
const ranCheap = (e) => e.summary === `error: Unknown tool: ${CHEAP}`;

test('20 calls in one round: exactly 16 run, 4 get the budget error', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
  const ai = fakeAI([
    [chunk(ids.map((id) => fnCall(CHEAP, id)))],
    [chunk([text('Here is John.')], 'STOP')],
  ]);
  const { error, of } = await runTurn({ ai });
  assert.equal(error, null);

  const ends = of('tool-end');
  assert.equal(of('tool-start').length, 20, 'every requested call shows in the trace');
  assert.equal(ends.filter(ranCheap).length, 16);
  const skipped = ends.filter((e) => /tool budget for this turn is used up/.test(e.summary));
  assert.equal(skipped.length, 4);
  assert.ok(skipped.every((e) => e.summary.startsWith('skipped')), 'trace says skipped, not failed');

  // The model gets one functionResponse per call, ids echoed, 4 of them errors.
  const responses = ai.requests[1].contents.at(-1).parts.map((p) => p.functionResponse);
  assert.equal(responses.length, 20);
  assert.deepEqual(responses.map((r) => r.id), ids);
  const errored = responses.filter((r) => r.response.result.error === 'tool budget for this turn is used up');
  assert.equal(errored.length, 4);
  assert.deepEqual(errored.map((r) => r.id), ['c16', 'c17', 'c18', 'c19']);
  assert.equal(of('done').length, 1);
});

test('the call budget spans rounds, not just one', async () => {
  const ai = fakeAI([
    [chunk(Array.from({ length: 10 }, () => fnCall(CHEAP)))],
    [chunk(Array.from({ length: 10 }, () => fnCall(CHEAP)))],
    [chunk([text('Done.')], 'STOP')],
  ]);
  const { error, of } = await runTurn({ ai });
  assert.equal(error, null);
  const ends = of('tool-end');
  assert.equal(ends.filter(ranCheap).length, 16);
  assert.equal(ends.filter((e) => e.summary.startsWith('skipped')).length, 4);
  assert.equal(ai.requests.length, 3, 'the turn reached its answer, not the contents cap');
});

test('round cap: 4 tool rounds, then the budget-exhausted answer', async () => {
  // A model that never stops asking for tools.
  const ai = fakeAI(() => [chunk([fnCall('get_developer_profile')])]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ ai, context: ctx });
  assert.equal(error, null);
  assert.equal(of('tool-start').length, 4, 'tools run in 4 rounds');
  assert.equal(ai.requests.length, 5, '4 tool rounds + the final round whose calls are dropped');
  assert.match(of('delta').map((e) => e.text).join(''), NO_ANSWER_RE);
  assert.equal(of('done').length, 1);
  assert.equal(ctx.finished, 0, 'a budget stop is not an answer, so no Guess question is charged');
});

test('round cap after a give_up this turn: the finished round is still sealed', async () => {
  // give_up ends the round in round 0, then the model keeps calling tools
  // until the cap. Not charging would leave the browser playing a round whose
  // answer it has just been shown.
  const ai = fakeAI(() => [chunk([fnCall('give_up')])]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error, null);
  assert.equal(ctx.state.over, true);
  assert.match(of('delta').map((e) => e.text).join(''), NO_ANSWER_RE);
  assert.equal(ctx.finished, 1);
  assert.equal(of('game').length, 1);
  assert.equal(of('done').length, 1);
});

test('generation config caps output and sets a thinking level (no budget, no thoughts)', async () => {
  const ai = fakeAI([[chunk([text('Hi!')], 'STOP')]]);
  await runTurn({ ai });
  const { config } = ai.requests[0];
  assert.equal(config.maxOutputTokens, 4096);
  assert.deepEqual(config.thinkingConfig, { thinkingLevel: 'LOW' });
  assert.equal(config.automaticContinuation, false, 'one call = one billed request, no resumed stream');
});

test('contents past ~150k chars stops the loop before another model call', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const ai = fakeAI([[chunk([fnCall('get_developer_profile')])]]);
  const history = [{ role: 'user', text: 'x'.repeat(150_000) }, { role: 'model', text: 'ok' }];
  const { error, of } = await runTurn({ ai, history });
  assert.equal(error, null);
  assert.equal(ai.requests.length, 1);
  assert.match(of('delta').map((e) => e.text).join(''), NO_ANSWER_RE);
  assert.equal(of('done').length, 1);
});

// ------------------------------------------------- H4: empty / blocked rounds

test('an empty SAFETY round throws; no done, no onFinish, no fake answer', async () => {
  const ai = fakeAI([[chunk([], 'SAFETY')]]);
  const ctx = gameCtx();
  const { error, events, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.ok(error, 'the turn fails');
  assert.equal(error.code, 'EMPTY_ROUND');
  assert.equal(error.finishReason, 'SAFETY');
  assert.doesNotMatch(error.message, /SAFETY|finish/i, 'visitor-safe message');
  assert.equal(of('done').length, 0);
  assert.equal(of('game').length, 0);
  assert.equal(ctx.finished, 0, 'the question must not be charged');
  assert.ok(!events.some((e) => e.type === 'delta' && NO_ANSWER_RE.test(e.text)));
});

test('a prompt blocked via promptFeedback throws EMPTY_ROUND', async () => {
  const ai = fakeAI([[{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }]]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error?.code, 'EMPTY_ROUND');
  assert.equal(error.blockReason, 'PROHIBITED_CONTENT');
  assert.equal(of('done').length, 0);
  assert.equal(ctx.finished, 0);
});

test('an empty STOP round on round 0 is an error, not "ran out of tool budget"', async () => {
  const ai = fakeAI([[chunk([], 'STOP')]]);
  const { error, of } = await runTurn({ ai });
  assert.equal(error?.code, 'EMPTY_ROUND');
  assert.equal(of('delta').length, 0);
  assert.equal(of('done').length, 0);
});

test('MALFORMED_FUNCTION_CALL retries the round once, then succeeds', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ai = fakeAI([
    [chunk([], 'MALFORMED_FUNCTION_CALL')],
    [chunk([text('Yes, it is a game.')], 'STOP')],
  ]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error, null);
  assert.equal(ai.requests.length, 2);
  assert.deepEqual(ai.requests[1].contents, ai.requests[0].contents, 'the same round is re-asked');
  assert.equal(of('delta').map((e) => e.text).join(''), 'Yes, it is a game.');
  assert.equal(of('done').length, 1);
  assert.equal(ctx.finished, 1);
  assert.equal(warn.mock.callCount(), 1);
});

test('MALFORMED_FUNCTION_CALL twice gives up after one retry', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const ai = fakeAI(() => [chunk([], 'MALFORMED_FUNCTION_CALL')]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error?.code, 'EMPTY_ROUND');
  assert.equal(ai.requests.length, 2);
  assert.equal(of('done').length, 0);
  assert.equal(ctx.finished, 0);
});

test('MAX_TOKENS with partial text keeps the text and warns', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const ai = fakeAI([[chunk([text('Toehold teaches sudoku by')]), chunk([], 'MAX_TOKENS')]]);
  const { error, of } = await runTurn({ ai });
  assert.equal(error, null);
  assert.equal(of('delta').map((e) => e.text).join(''), 'Toehold teaches sudoku by');
  assert.equal(of('done').length, 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /MAX_TOKENS/);
});

for (const reason of ['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL']) {
  test(`${reason} after chatter: the chatter is withdrawn and the round retried`, async (t) => {
    t.mock.method(console, 'warn', () => {});
    const ai = fakeAI([
      [chunk([text('Let me check the facts.')], reason)],
      [chunk([text('Yes.')], 'STOP')],
    ]);
    const ctx = gameCtx();
    const { error, events } = await runTurn({ agent: 'guess', ai, context: ctx });
    assert.equal(error, null);
    assert.equal(ai.requests.length, 2, 'the broken round is re-asked, not taken as the answer');
    assert.deepEqual(
      events.map((e) => (e.type === 'delta' ? `delta:${e.text}` : e.type)),
      ['delta:Let me check the facts.', 'draft-discard', 'delta:Yes.', 'game', 'done']
    );
    assert.equal(ctx.finished, 1);
  });
}

for (const reason of ['SAFETY', 'RECITATION', 'OTHER']) {
  test(`${reason} mid-answer: the half answer is withdrawn and the turn fails`, async () => {
    const ai = fakeAI([[chunk([text('It is a puz')]), chunk([], reason)]]);
    const ctx = gameCtx();
    const { error, events, of } = await runTurn({ agent: 'guess', ai, context: ctx });
    assert.equal(error?.code, 'EMPTY_ROUND');
    assert.equal(error.finishReason, reason);
    assert.deepEqual(events.map((e) => e.type), ['delta', 'draft-discard']);
    assert.equal(of('done').length, 0);
    assert.equal(ctx.finished, 0, 'a cut answer is not charged or replayed');
  });
}

test('give_up, then a blocked round: the finished round is still sealed (no done)', async () => {
  const ai = fakeAI([
    [chunk([fnCall('give_up')])],
    [chunk([], 'SAFETY')],
  ]);
  const ctx = gameCtx();
  ctx.state.name = 'Toehold';
  const { error, events, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error?.code, 'EMPTY_ROUND');
  assert.equal(of('tool-end')[0].summary, 'revealed — Toehold');
  assert.equal(ctx.finished, 1, 'the browser must learn the round is over');
  assert.deepEqual(of('game').map((e) => e.over), [true]);
  assert.equal(of('done').length, 0);
  assert.deepEqual(events.map((e) => e.type), ['tool-start', 'tool-end', 'game']);
});

test('give_up, then a transport error: the finished round is still sealed', async () => {
  const boom = Object.assign(new Error('socket hang up'), { status: 503 });
  const ai = fakeAI((i) => { if (i === 0) return [chunk([fnCall('give_up')])]; throw boom; });
  const ctx = gameCtx();
  const { error, of } = await runTurn({ agent: 'guess', ai, context: ctx });
  assert.equal(error, boom, 'the original error still reaches the API layer');
  assert.equal(ctx.finished, 1);
  assert.equal(of('done').length, 0);
});

test('a failed turn that did not end the round seals nothing', async () => {
  const ai = fakeAI([
    [chunk([fnCall('get_developer_profile')])],
    [chunk([], 'SAFETY')],
  ]);
  const ctx = gameCtx();
  const { error, of } = await runTurn({ ai, context: ctx });
  assert.equal(error?.code, 'EMPTY_ROUND');
  assert.equal(ctx.state.over, false);
  assert.equal(ctx.finished, 0);
  assert.equal(of('game').length, 0);
});

test('visitorError: EMPTY_ROUND text passes through, everything else stays generic', () => {
  const empty = Object.assign(new Error('The model declined to answer that one.'), { code: 'EMPTY_ROUND' });
  assert.equal(visitorError(empty), empty.message);
  assert.equal(visitorError(new Error('ECONNRESET at 10.0.0.3:443')), 'Agent request failed.');
  assert.equal(visitorError(Object.assign(new Error('x'), { code: 'NO_KEY' })), 'Agent request failed.');
  assert.match(visitorError({ status: 429 }), /quota/);
  assert.equal(visitorError(undefined), 'Agent request failed.');
});

test('the 6-argument call still builds the real client (NO_KEY without credentials)', async () => {
  await assert.rejects(
    runAgentStream('concierge', [], 'hi', () => {}, undefined, undefined),
    (err) => err.code === 'NO_KEY'
  );
});

// ------------------------------------------------------ the Sources drawer

/** Every key at any depth: a source may carry no review words under any name. */
const keysDeep = (v) => (v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keysDeep(x)]) : []);
const WORD_KEYS = /^(?:text|title|content|author|reviews?|body|label|guessed)$/i;

const STORE = 'https://apps.apple.com/us/app/toehold-sudoku-explained/id6801322941';
const appDetails = (over = {}) => ({
  appId: 6801322941, name: 'Toehold: Sudoku Explained', description: 'Sudoku that explains.', version: '1.2',
  averageRating: 4.666667, ratingCount: 3, url: `${STORE}?uo=4`, releaseNotes: 'Fixes.', iPadOnly: false, ...over,
});

test('sources: get_app_details is an app card with a clean store link', () => {
  assert.deepEqual(sourcesOf('get_app_details', { appId: 6801322941 }, appDetails()), [{
    kind: 'app', appId: 6801322941, name: 'Toehold: Sudoku Explained', version: '1.2',
    rating: 4.67, ratingCount: 3, url: STORE,
  }]);
  // No ratings yet: null, not 0 stars.
  const [fresh] = sourcesOf('get_app_details', {}, appDetails({ averageRating: null, ratingCount: 0 }));
  assert.equal(fresh.rating, null);
  assert.equal(fresh.ratingCount, 0);
});

test('sources: the app card keeps a listing version only as dotted numbers, and bounds names', () => {
  const versionOf = (version) => sourcesOf('get_app_details', {}, appDetails({ version }))[0].version;
  for (const ok of ['1.0', '2.1.1', '10.12.3', '7']) assert.equal(versionOf(ok), ok);
  for (const bad of ['1.2 <b>beta</b>', '1.0 ', 'v1.2', '1..2', '1.2.3.4.5.6', '1'.repeat(7), '9'.repeat(5000), '', null, 42, ['1.2']]) {
    assert.equal(versionOf(bad), null, JSON.stringify(bad));
  }

  // The store caps names at 30 characters; anything past 100 is cut, by code point.
  const long = '🍩'.repeat(150);
  const nameOf = (name) => sourcesOf('get_app_details', {}, appDetails({ name }))[0].name;
  assert.equal(nameOf('Toehold: Sudoku Explained'), 'Toehold: Sudoku Explained');
  assert.equal(nameOf('x'.repeat(100)), 'x'.repeat(100));
  assert.equal(nameOf(long), `${'🍩'.repeat(99)}…`);
  for (const bad of [null, undefined, 42, { name: 'X' }]) assert.equal(nameOf(bad), '', String(bad));

  const reveal = { correct: true, appId: 6801322941, appName: long, appUrl: STORE, questionsUsed: 7 };
  assert.equal(sourcesOf('check_guess', {}, reveal)[0].name, `${'🍩'.repeat(99)}…`);
  assert.equal(sourcesOf('give_up', {}, { ...reveal, correct: undefined, revealed: true, appName: 7 })[0].name, '');
});

test('sources: a store link survives only as an https://apps.apple.com app or developer page', () => {
  const urlOf = (url) => sourcesOf('get_app_details', {}, appDetails({ url }))[0].url;
  assert.equal(urlOf(`${STORE}?uo=4#reviews`), STORE, 'query and fragment dropped');
  assert.equal(urlOf('https://apps.apple.com/us/developer/john-doan/id6771974020'), 'https://apps.apple.com/us/developer/john-doan/id6771974020');
  assert.equal(urlOf('https://apps.apple.com/app/id6801322941'), 'https://apps.apple.com/app/id6801322941');
  for (const bad of [
    'javascript:alert(document.cookie)',
    'JAVASCRIPT:alert(1)//https://apps.apple.com/us/app/x/id1',
    'data:text/html,<script>alert(1)</script>',
    'http://apps.apple.com/us/app/x/id6801322941',
    '//apps.apple.com/us/app/x/id6801322941',
    'https://apps.apple.com.evil.example/us/app/x/id6801322941',
    'https://apps.apple.com@evil.example/us/app/x/id6801322941',
    'https://evil.example/?u=https://apps.apple.com/us/app/x/id1',
    'https://xapps.apple.com/us/app/x/id6801322941',
    'https://apps-apple.com/us/app/x/id6801322941',
    'https://apps.apple.co/us/app/x/id6801322941',
    'https://user:pw@apps.apple.com/us/app/x/id6801322941',
    'https://apps.apple.com:8443/us/app/x/id6801322941',
    'https://apps.apple.com\\@evil.example/us/app/x/id1',
    ' https://apps.apple.com/us/app/x/id6801322941',
    'https://apps.apple.com/us/app/x/id6801322941\n',
    'https://apps.apple.com/us/app/x/id1/../../../redirect?to=https://evil.example',
    'https://apps.apple.com/',
    'https://apps.apple.com/us/story/id1',
    'HTTPS://APPS.APPLE.COM/us/app/x/id6801322941',
    '', null, undefined, 42, { href: STORE }, [STORE],
  ]) {
    assert.equal(urlOf(bad), null, JSON.stringify(bad) ?? String(bad));
  }
});

test('sources: list_my_apps is the catalog count', () => {
  assert.deepEqual(sourcesOf('list_my_apps', {}, { developerId: '6771974020', count: 20, apps: [] }), [{ kind: 'catalog', count: 20 }]);
});

test('sources: each snapshot tool cites the snapshot date, age and staleness, from radar.mjs', () => {
  const fresh = sourceOf(RADAR_SNAPSHOT, false, RADAR_AT + 3_600_000);
  const old = sourceOf(RADAR_SNAPSHOT, true, RADAR_AT + 26 * 86_400_000);
  for (const tool of ['get_market_overview', 'get_version_ratings', 'get_rating_trend']) {
    assert.deepEqual(sourcesOf(tool, {}, { apps: [], ...fresh }), [{ kind: 'radar', as_of: '2026-11-06', age_days: 0, stale: false }], tool);
    assert.deepEqual(sourcesOf(tool, {}, { versions: [], ...old }),
      [{ kind: 'radar', as_of: '2026-11-06', age_days: 26, stale: true, fetch_error: true }], tool);
    // The notes are for the model; the drawer gets numbers only.
    assert.ok(!keysDeep(sourcesOf(tool, {}, old)).some((k) => /note|source$/.test(k)), tool);
  }
});

/** A review as each feed tool returns one, with words that must never leak. */
const competitorReview = (rating, version, date) =>
  ({ rating, title: 'SECRET TITLE', text: 'SECRET TEXT about my health', version, date });
const ownReview = (rating, appVersion, date) =>
  ({ rating, title: 'SECRET TITLE', text: 'SECRET TEXT', appVersion, date });

test('sources: a competitor feed is counts, stars, versions and dates, never a review\'s words', () => {
  const result = {
    app: 'Finch: Self-Care Pet', page: 2, sort: 'mostHelpful', max_rating: 2, count: 4, page_reviews: 50, page_matching: 4,
    reviews: [
      competitorReview(1, '3.12.0', '2026-09-18'), competitorReview(2, '3.9.1', '2025-01-02'),
      competitorReview(1, '3.14.2', '2026-11-30'), competitorReview(2, 'beta <b>x</b>', null),
    ],
    source: 'live App Store RSS (US)', feed_note: 'note',
  };
  const sources = sourcesOf('get_competitor_reviews', { app: 'Finch' }, result);
  assert.deepEqual(sources, [{
    kind: 'feed', app: 'Finch', appId: TRACKED['Finch: Self-Care Pet'].appId, sort: 'mostHelpful', page: 2, max_rating: 2,
    count: 4, byStars: { 1: 2, 2: 2, 3: 0, 4: 0, 5: 0 },
    versions: ['3.9.1', '3.14.2'], dates: ['2025-01-02', '2026-11-30'],
  }]);
  const json = JSON.stringify(sources);
  assert.doesNotMatch(json, /SECRET|health|beta|<b>/);
  assert.deepEqual(keysDeep(sources).filter((k) => WORD_KEYS.test(k)), []);
  // All stars: no max_rating; an empty page: zero counts and no ranges.
  const [all] = sourcesOf('get_competitor_reviews', {}, { ...result, max_rating: undefined, sort: 'mostRecent', page: 1, reviews: [] });
  assert.deepEqual(all, { kind: 'feed', app: 'Finch', appId: TRACKED['Finch: Self-Care Pet'].appId, sort: 'mostRecent', page: 1, count: 0, byStars: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
  // Only an app the tool resolved: never a prototype key.
  for (const app of ['__proto__', 'constructor', 'Finch', 42, undefined]) {
    assert.deepEqual(sourcesOf('get_competitor_reviews', {}, { ...result, app }), [], String(app));
  }
});

test('sources: John\'s own review feed names the app only when this turn listed it', () => {
  const result = {
    appId: 6801322941, country: 'us', sort: 'mostRecent', page: 1, count: 2,
    reviews: [ownReview(5, '1.2', '2026-11-20T18:38:35-07:00'), ownReview(4, '1.10', '2026-11-02T08:00:00-07:00')],
  };
  const named = sourcesOf('get_app_reviews', { appId: 6801322941 }, result, { appNames: new Map([[6801322941, 'Toehold: Sudoku Explained']]) });
  assert.deepEqual(named, [{
    kind: 'feed', app: 'Toehold: Sudoku Explained', appId: 6801322941, sort: 'mostRecent', page: 1,
    count: 2, byStars: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
    // 1.10 is newer than 1.2; Pacific 18:38 on the 20th is the 21st in UTC.
    versions: ['1.2', '1.10'], dates: ['2026-11-02', '2026-11-21'],
  }]);
  assert.doesNotMatch(JSON.stringify(named), /SECRET/);
  assert.equal(sourcesOf('get_app_reviews', { appId: 6801322941 }, result)[0].app, null, 'unknown this turn: no name');
  assert.deepEqual(sourcesOf('get_app_reviews', {}, { ...result, appId: '6801322941' }), []);
  // The name map gets the same bound as the app card, and nothing but strings.
  const nameFrom = (name) => sourcesOf('get_app_reviews', {}, result, { appNames: new Map([[6801322941, name]]) })[0].app;
  assert.equal(nameFrom('y'.repeat(500)), `${'y'.repeat(99)}…`);
  assert.equal(nameFrom({ toString: () => 'SECRET' }), null);
});

test('sources: errors, skipped calls and tools with nothing to cite give none', () => {
  for (const tool of ['list_my_apps', 'get_app_details', 'get_app_reviews', 'get_market_overview', 'get_version_ratings',
    'get_rating_trend', 'get_competitor_reviews', 'check_guess', 'give_up']) {
    assert.deepEqual(sourcesOf(tool, {}, { error: 'tool budget for this turn is used up' }), [], tool);
    assert.deepEqual(sourcesOf(tool, {}, undefined), [], tool);
  }
  assert.deepEqual(sourcesOf('get_developer_profile', {}, getDeveloperProfile()), []);
  assert.deepEqual(sourcesOf('not_a_tool', {}, appDetails()), []);
  // A snapshot result without its provenance is not cited as one.
  assert.deepEqual(sourcesOf('get_rating_trend', {}, { app: 'HabitKit' }), []);
});

test('sources: a guess cites nothing until a tool has ended the round', () => {
  const tally = { questionsUsed: 7, questionsLeft: 13 };
  for (const result of [
    { correct: false, guessed: 'Toehold', ...tally },
    { correct: false, guessed: 'Moon Muffins', recognized: false, note: 'not an app', ...tally },
    { error: 'Name one app at a time' },
    { error: 'One guess per question - ask the player which single app they mean' },
  ]) {
    assert.deepEqual(sourcesOf('check_guess', { name: 'Toehold' }, result), [], JSON.stringify(result));
  }
  const right = { correct: true, appId: 6801322941, appName: 'Toehold: Sudoku Explained', appUrl: `${STORE}?uo=4`, questionsUsed: 7 };
  assert.deepEqual(sourcesOf('check_guess', { name: 'Toehold' }, right), [{
    kind: 'reveal', appId: 6801322941, name: 'Toehold: Sudoku Explained', url: STORE, questionsUsed: 7, outcome: 'guessed',
  }]);
  const gaveUp = { revealed: true, appId: 6801322941, appName: 'Toehold: Sudoku Explained', appUrl: 'javascript:alert(1)', questionsUsed: 20 };
  assert.deepEqual(sourcesOf('give_up', {}, gaveUp), [{
    kind: 'reveal', appId: 6801322941, name: 'Toehold: Sudoku Explained', url: null, questionsUsed: 20, outcome: 'gave_up',
  }]);
});

// ------------------------------------------------------ history caps and H3

const pairs = (n, len) =>
  Array.from({ length: n }, (_, i) => [
    { role: 'user', text: `q${i} `.padEnd(len, 'u') },
    { role: 'model', text: `a${i} `.padEnd(len, 'm') },
  ]).flat();

const alternates = (turns) => turns.every((t, i) => t.role === (i % 2 === 0 ? 'user' : 'model'));

test('sanitizeHistory: the total cap drops the oldest pairs and keeps alternation', () => {
  const input = pairs(10, 1500);   // 20 turns, 30k chars
  const out = sanitizeHistory(input);
  const total = out.reduce((n, t) => n + t.text.length, 0);
  assert.ok(total <= 16_000, `total ${total} is within the cap`);
  assert.equal(out.length, 10, 'five newest pairs survive');
  assert.equal(out[0].role, 'user');
  assert.ok(alternates(out));
  assert.deepEqual(out, input.slice(-10), 'newest turns kept, untouched');
});

test('sanitizeHistory: never opens on a model turn after the count cap', () => {
  // 21 turns ending on a user turn: the last-20 slice starts on a reply.
  const input = [...pairs(10, 10), { role: 'user', text: 'dangling' }];
  assert.equal(input.slice(-20)[0].role, 'model', 'precondition');
  const out = sanitizeHistory(input);
  assert.equal(out[0].role, 'user');
  assert.ok(alternates(out));
  assert.equal(out.length, 19);
});

test('sanitizeHistory: per-turn cap and filtering still apply', () => {
  const out = sanitizeHistory([
    { role: 'user', text: 'u'.repeat(5000) },
    { role: 'system', text: 'nope' },
    { role: 'model', text: '   ' },
    { role: 'model', text: 'fine' },
  ]);
  assert.deepEqual(out.map((t) => [t.role, t.text.length]), [['user', 2000], ['model', 4]]);
});

test('historyForTurn: a freshly dealt Guess round sees no earlier turns', () => {
  const history = [
    { role: 'user', text: 'I give up' },
    { role: 'model', text: 'It was Toehold!' },
  ];
  assert.deepEqual(historyForTurn(history, { fresh: true, state: {} }), []);
});

test('historyForTurn: a round in progress sees only its own turns', () => {
  const history = [
    { role: 'user', text: 'I give up' },
    { role: 'model', text: 'It was Toehold!' },
    { role: 'user', text: 'Is it a game?' },
    { role: 'model', text: 'Yes!' },
  ];
  const out = historyForTurn(history, { fresh: false, state: { historyStart: 2 } });
  assert.deepEqual(out.map((t) => t.text), ['Is it a game?', 'Yes!']);
});

// The state above is hand-built; this one goes through the real token. From
// question 2 on, historyStart only exists if unseal() keeps it — it once
// dropped the field, and the old round's reveal rode along again.
test('historyForTurn: historyStart survives a real seal/unseal round trip', () => {
  const resealed = unseal(seal({ appId: 1, name: 'Toehold', url: '', asked: 2, over: false, historyStart: 2 }));
  const history = [
    { role: 'user', text: 'I give up' },
    { role: 'model', text: 'It was Toehold!' },
    { role: 'user', text: 'Is it a game?' },
    { role: 'model', text: 'Yes!' },
  ];
  const out = historyForTurn(history, { fresh: false, state: resealed });
  assert.deepEqual(out.map((t) => t.text), ['Is it a game?', 'Yes!']);
});

test('historyForTurn: other agents get the full sanitized history', () => {
  const history = pairs(2, 5);
  assert.deepEqual(historyForTurn(history, undefined), sanitizeHistory(history));
});

// ------------------------------------------- Concierge grounding (tools.mjs)
//
// What the Concierge repeats to visitors as fact. In November 2026 the
// profile still called Stderr a Mac app, named two September apps as the
// newest releases, and had no note for three new apps.

test('profile: one well-formed note per app, Stderr on iPhone, iPad and Mac, Salon Turns iPad-only', () => {
  const { appNotes } = getDeveloperProfile();
  const ids = appNotes.map((n) => n.appId);
  assert.equal(new Set(ids).size, ids.length, 'no app has two notes');
  for (const n of appNotes) {
    assert.ok(typeof n.name === 'string' && n.name, JSON.stringify(n));
    assert.ok(Number.isSafeInteger(n.appId), n.name);
    assert.ok(typeof n.note === 'string' && n.note.length > 80, n.name);
  }
  for (const id of [6826496795, 6818628510, 6836062485]) assert.ok(ids.includes(id), `note for ${id}`);
  assert.match(appNotes.find((n) => n.appId === 6812832108).note, /on iPhone, iPad and Mac/);
  assert.doesNotMatch(JSON.stringify(appNotes), /listing is a Mac app/);
  assert.match(appNotes.find((n) => n.appId === 6818628510).note, /iPad-only/);
});

test('profile: no line dates itself, counts the catalog or names the newest apps', () => {
  const text = JSON.stringify(getDeveloperProfile());
  assert.doesNotMatch(text, /newest releases/i, 'list_my_apps answers that, newest first');
  assert.doesNotMatch(text, /\b(?:January|February|March|April|May|June|July|August|September|October|November|December) 20\d\d\b/,
    'no "written against the apps of <month>"');
  assert.doesNotMatch(text, /\b\d+ apps\b/);
  assert.doesNotMatch(text, /\b13 sentence patterns\b/, 'VietFix 1.4 added one');
  assert.match(text, /daily while the free Databricks workspace is awake/);
});

test('isIPadOnly: iPad devices and no iPhone; watch-only, Mac-only and missing lists are not', () => {
  assert.equal(isIPadOnly(['iPadAir-iPadAir', 'iPadMiniA20Pro-iPadMiniA20Pro']), true);
  assert.equal(isIPadOnly(['iPhone5s-iPhone5s', 'iPadAir-iPadAir']), false);
  // Streak Rings is watch-only by its description but lists iPhone and iPad.
  assert.equal(isIPadOnly(['Watch4-Watch4', 'iPhone5s-iPhone5s', 'iPadAir-iPadAir']), false);
  assert.equal(isIPadOnly(['MacDesktop-MacDesktop']), false);
  assert.equal(isIPadOnly([]), false);
  assert.equal(isIPadOnly(undefined), false);
});

// Keep these last: they leave the fake catalog below in tools.mjs's 10-minute
// cache (and game.mjs's 5-minute one), and no test above reads the real one.
// Every test from here on stubs the same catalog, so each passes alone too.
const listing = (trackId, trackName, releaseDate, supportedDevices, extra = {}) => ({
  wrapperType: 'software', kind: 'software', trackId, trackName, releaseDate, supportedDevices,
  description: 'An app.', version: '1.0', trackViewUrl: `https://apps.apple.com/us/app/id${trackId}?uo=4`, ...extra,
});
const FAKE_APPS = [
  listing(11, 'Older', '2026-06-01T07:00:00Z', ['iPhone5s-iPhone5s', 'iPadAir-iPadAir']),
  listing(12, 'Newest', '2026-11-20T08:00:00Z', ['iPhone5s-iPhone5s', 'iPadAir-iPadAir']),
  listing(13, 'Tablet', '2026-11-17T08:00:00Z', ['iPadAir-iPadAir'], { averageUserRating: 4.666667, userRatingCount: 3 }),
];
// Newest's review feed: words that must never reach a source.
const feedEntry = (stars, version, updated) => ({
  'im:rating': { label: String(stars) }, 'im:version': { label: version }, updated: { label: updated },
  title: { label: 'SECRET TITLE' }, content: { label: 'SECRET TEXT' }, author: { name: { label: 'Some Person' } },
});
const NEWEST_FEED = { feed: { entry: [
  feedEntry(5, '1.2', '2026-11-20T18:38:35-07:00'),
  feedEntry(1, '1.10', '2026-11-02T08:00:00-07:00'),
  feedEntry(1, '1.9', '2026-11-10T08:00:00-07:00'),
] } };

/** Stub the App Store: the developer lookup, per-app lookups and review
 *  feeds, from FAKE_APPS. Returns every URL asked for. */
function stubStore(t) {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    const u = new URL(String(url));
    let body;
    if (u.pathname.includes('/rss/customerreviews/')) {
      body = /\/id=12\//.test(u.pathname) ? NEWEST_FEED : { feed: {} };
    } else {
      const q = u.searchParams;
      const results = q.get('entity') === 'software'
        ? [{ wrapperType: 'artist', artistId: 6771974020 }, ...FAKE_APPS]
        : FAKE_APPS.filter((a) => a.trackId === Number(q.get('id')));
      body = { resultCount: results.length, results };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return urls;
}

test('tools: list_my_apps puts the newest release first; get_app_details flags an iPad-only app', async (t) => {
  const urls = stubStore(t);
  const { apps: listed } = await listMyApps();
  assert.deepEqual(listed.map((a) => a.name), ['Newest', 'Tablet', 'Older']);
  assert.equal((await getAppDetails({ appId: 13 })).iPadOnly, true);
  assert.equal((await getAppDetails({ appId: 11 })).iPadOnly, false);
  assert.ok(urls.every((u) => u.startsWith('https://itunes.apple.com/lookup?')), 'only the stub was asked');
});

test('useFreshLookups adds a throwaway parameter to App Store lookups only, and is off by default', async (t) => {
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response('{"results":[]}', { headers: { 'content-type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = real; useFreshLookups(false); });
  const lookup = 'https://itunes.apple.com/lookup?id=1&country=us';
  const other = 'https://raw.githubusercontent.com/jdoan5/Angular/main/review-radar/public/gold_snapshot.json';
  await getJSON(lookup);
  await getJSON(other);
  useFreshLookups();
  await getJSON(lookup);
  await getJSON(lookup);
  await getJSON(other);
  assert.equal(seen[0], lookup, "off by default: the site keeps Apple's edge cache");
  assert.equal(seen[1], other);
  assert.match(seen[2], /^https:\/\/itunes\.apple\.com\/lookup\?id=1&country=us&_=\d+\.\d+$/);
  assert.notEqual(seen[2], seen[3], 'every fresh lookup is a new URL');
  assert.equal(seen[4], other, 'only App Store lookups');
});

test('sources: tool-end carries them beside the trace line; a review feed carries counts, never words', async (t) => {
  stubStore(t);
  const ai = fakeAI([
    [chunk([fnCall('list_my_apps', 'a'), fnCall('get_app_details', 'b', { appId: 13 }), fnCall('get_app_reviews', 'c', { appId: 12 })])],
    [chunk([text('Newest has three reviews.')], 'STOP')],
  ]);
  const { error, of } = await runTurn({ agent: 'reviews', ai });
  assert.equal(error, null);
  const ends = of('tool-end');
  assert.deepEqual(ends.map((e) => e.summary), ['3 apps found', 'Tablet — 4.666667★ (3 ratings), v1.0, iPad only', '3 reviews fetched (mostRecent, us)']);
  assert.deepEqual(ends.map((e) => e.sources), [
    [{ kind: 'catalog', count: 3 }],
    [{ kind: 'app', appId: 13, name: 'Tablet', version: '1.0', rating: 4.67, ratingCount: 3, url: 'https://apps.apple.com/us/app/id13' }],
    // Named from the list_my_apps result earlier in the same turn.
    [{
      kind: 'feed', app: 'Newest', appId: 12, sort: 'mostRecent', page: 1, count: 3,
      byStars: { 1: 2, 2: 0, 3: 0, 4: 0, 5: 1 }, versions: ['1.2', '1.10'], dates: ['2026-11-02', '2026-11-21'],
    }],
  ]);
  const sources = ends.map((e) => e.sources);
  assert.doesNotMatch(JSON.stringify(sources), /SECRET|Some Person/);
  assert.deepEqual(keysDeep(sources).filter((k) => WORD_KEYS.test(k)), []);
  // The model still read the reviews themselves; only the drawer goes without.
  const read = ai.requests[1].contents.at(-1).parts[2].functionResponse.response.result.reviews;
  assert.equal(read[0].text, 'SECRET TEXT');
});

test('sources: a Guess round cites nothing, and hints nothing, until it ends; then the app card', async (t) => {
  stubStore(t);
  const state = { appId: 12, name: 'Newest', url: FAKE_APPS[1].trackViewUrl, asked: 0, over: false };
  // One visitor message: api/agent.mjs charges the question before the turn.
  const ask = (rounds) => {
    state.asked++;
    const context = { state, systemSuffix: '\n(test)', onFinish: (send) => send({ type: 'game', token: 'sealed', over: state.over }) };
    return runTurn({ agent: 'guess', ai: fakeAI(rounds), context });
  };
  const answer = (t2) => [chunk([text(t2)], 'STOP')];
  const turns = [
    await ask([answer('Yes, it runs on iPhone.')]),
    await ask([[chunk([fnCall('check_guess', 'g', { name: 'Older' })])], answer('Not that one!')]),
    // Not an app, then two at once: neither is judged.
    await ask([[chunk([fnCall('check_guess', 'g1', { name: 'Moon Muffins' }), fnCall('check_guess', 'g2', { name: 'Older or Tablet' })])], answer('Which one?')]),
    await ask([[chunk([fnCall('check_guess', 'g', { name: 'Tablet' })])], answer('No.')]),
  ];
  for (const [i, { error, events }] of turns.entries()) {
    assert.equal(error, null, `question ${i + 1}`);
    assert.ok(events.every((e) => !('sources' in e)), `question ${i + 1}: no sources`);
    // Nothing on screen names, links or numbers the secret app.
    assert.doesNotMatch(JSON.stringify(events), /Newest|id12|apps\.apple\.com|appId|appUrl|appName/, `question ${i + 1}`);
  }
  assert.equal(state.over, false);

  const won = await ask([[chunk([fnCall('check_guess', 'g', { name: 'Newest' })])], answer('Yes! It was Newest.')]);
  assert.equal(won.error, null);
  assert.equal(state.over, true);
  const [end] = won.of('tool-end');
  assert.equal(end.summary, 'correct — Newest');
  assert.deepEqual(end.sources, [{
    kind: 'reveal', appId: 12, name: 'Newest', url: 'https://apps.apple.com/us/app/id12', questionsUsed: 5, outcome: 'guessed',
  }]);
  assert.deepEqual(won.of('game').map((e) => e.over), [true], 'sealed as over in the same stream');
});

test('sources: a wrong guess hands the model nothing about the secret either', async (t) => {
  stubStore(t);
  const state = { appId: 12, name: 'Newest', url: FAKE_APPS[1].trackViewUrl, asked: 3, over: false };
  const ai = fakeAI([[chunk([fnCall('check_guess', 'g', { name: 'Tablet' })])], [chunk([text('No.')], 'STOP')]]);
  const { of } = await runTurn({ agent: 'guess', ai, context: { state, systemSuffix: '\n(test)', onFinish: () => {} } });
  const result = ai.requests[1].contents.at(-1).parts[0].functionResponse.response.result;
  assert.deepEqual(result, { correct: false, guessed: 'Tablet', questionsUsed: 3, questionsLeft: 17 });
  assert.ok(!('sources' in of('tool-end')[0]));
});

test('sources: give_up reveals the app card with the questions used', async () => {
  const state = { appId: 13, name: 'Tablet', url: FAKE_APPS[2].trackViewUrl, asked: 20, over: false };
  const ai = fakeAI([[chunk([fnCall('give_up', 'u')])], [chunk([text('It was Tablet.')], 'STOP')]]);
  const { error, of } = await runTurn({ agent: 'guess', ai, context: { state, systemSuffix: '\n(test)', onFinish: () => {} } });
  assert.equal(error, null);
  assert.deepEqual(of('tool-end'), [{
    type: 'tool-end', tool: 'give_up', summary: 'revealed — Tablet',
    sources: [{ kind: 'reveal', appId: 13, name: 'Tablet', url: 'https://apps.apple.com/us/app/id13', questionsUsed: 20, outcome: 'gave_up' }],
  }]);
});
