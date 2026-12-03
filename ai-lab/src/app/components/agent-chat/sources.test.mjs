// Answer receipts: no network, no Angular. Node strips the .ts types.
//   node --test src/app/components/agent-chat/sources.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

// The server half of the contract: what each tool-end event carries.
import { sourcesOf } from '../../../../agent-core/agent.mjs';
import { linkHref } from './links.ts';
import { ageText, radarChip, receiptsOf, receiptsSpoken, shortDate, spokenText } from './sources.ts';

const NOW = new Date('2026-12-02T18:00:00Z');
const step = (tool, ...sources) => ({ tool, args: {}, summary: '', sources });
const receipts = (...trace) => receiptsOf(trace, linkHref, NOW);
const shown = (r) => JSON.stringify(r);

const RADAR = { kind: 'radar', as_of: '2026-11-06', age_days: 26, stale: true };
const FEED = {
  kind: 'feed', app: 'Finch: Self-Care Pet', sort: 'mostRecent', count: 10,
  byStars: { 1: 4, 2: 3, 3: 0, 4: 1, 5: 2 }, versions: ['3.12', '3.14'], dates: ['2026-11-02T08:00:00Z', '2026-12-01T21:00:00Z'],
};
const APP = {
  kind: 'app', appId: 6782706983, name: 'Cosmic Cadets', version: '1.4', rating: 4.8333, ratingCount: 12,
  url: 'https://apps.apple.com/us/app/cosmic-cadets/id6782706983',
};

test('dates read as calendar days, with the year only when it is not this one', () => {
  assert.equal(shortDate('2026-11-06', NOW), 'Nov 6');
  assert.equal(shortDate('2026-12-01T23:59:59Z', NOW), 'Dec 1');
  assert.equal(shortDate('2025-12-30', NOW), 'Dec 30, 2025');
  assert.equal(shortDate('2026-11-06', NOW, true), 'Nov 6, 2026', 'with the year asked for');
  for (const bad of ['', 'yesterday', '2026-13-01', 20261106, null]) assert.equal(shortDate(bad, NOW), '', String(bad));
  assert.equal(ageText(0), 'today');
  assert.equal(ageText(1), '1 day old');
  assert.equal(ageText(25), '25 days old');
});

test('the Analyst chip says the snapshot date and its age, and flags a stale one', () => {
  assert.deepEqual(radarChip({ as_of: '2026-12-02', age_days: 0, stale: false }, NOW), {
    text: 'Review Radar data as of Dec 2 · today', stale: false,
  });
  assert.deepEqual(radarChip({ as_of: '2026-11-07', age_days: 25, stale: true }, NOW), {
    text: 'Review Radar data as of Nov 7 · 25 days old', stale: true,
  });
  assert.equal(radarChip(null, NOW), null);
  assert.equal(radarChip({ as_of: 'soon', age_days: 1, stale: false }, NOW), null);
});

test('each kind of source becomes one line, in trace order', () => {
  const r = receipts(
    step('get_market_overview', RADAR),
    step('get_competitor_reviews', FEED),
    step('list_my_apps', { kind: 'catalog', count: 20 }),
    step('get_app_details', APP),
  );
  assert.equal(r.reveal, null);
  assert.deepEqual(r.lines.map((l) => [l.kind, l.label, l.title, l.href, l.detail, l.stale]), [
    ['radar', 'Review Radar gold snapshot', '', null, 'as of Nov 6 · 26 days old', true],
    ['feed', 'Live App Store reviews', 'Finch: Self-Care Pet', null,
      '10 reviews read · 1★ 4 · 2★ 3 · 4★ 1 · 5★ 2 · v3.12–3.14 · Nov 2 – Dec 1 · most recent', false],
    ['catalog', "John's App Store catalog", '', null, '20 apps, read live', false],
    ['app', 'App Store listing', 'Cosmic Cadets', 'https://apps.apple.com/us/app/cosmic-cadets/id6782706983',
      'v1.4 · 4.8★ from 12 ratings', false],
  ]);
});

test('three snapshot tools on one export, or one app fetched twice, are one line each', () => {
  const r = receipts(
    step('get_market_overview', RADAR),
    step('get_version_ratings', { ...RADAR }),
    step('get_rating_trend', { ...RADAR }),
    step('get_app_details', APP),
    step('get_app_details', { ...APP }),
  );
  assert.deepEqual(r.lines.map((l) => l.kind), ['radar', 'app']);
  // Two different pages of one feed are two reads, so both stay.
  const pages = receipts(step('get_competitor_reviews', FEED), step('get_competitor_reviews', { ...FEED, page: 2, count: 8 }));
  assert.equal(pages.lines.length, 2);
  assert.match(pages.lines[1].detail, /^8 reviews read .* · page 2$/);
});

test('a fresh snapshot is not flagged, and a last good copy says so', () => {
  const [fresh] = receipts(step('get_market_overview', { kind: 'radar', as_of: '2026-12-02', age_days: 0, stale: false })).lines;
  assert.equal(fresh.detail, 'as of Dec 2 · today');
  assert.equal(fresh.stale, false);
  const [kept] = receipts(step('get_market_overview', { ...RADAR, fetch_error: true })).lines;
  assert.equal(kept.detail, 'as of Nov 6 · 26 days old · last good copy');
});

test('an app with no ratings, a one-version feed and an empty feed read plainly', () => {
  const r = receipts(
    step('get_app_details', { ...APP, rating: null, ratingCount: 0 }),
    step('get_competitor_reviews', { kind: 'feed', app: 'Streaks', count: 1, byStars: { 5: 1 }, versions: ['v9.1', 'v9.1'] }),
    step('get_app_reviews', { kind: 'feed', app: 'Cosmic Cadets', count: 0, byStars: {} }),
  );
  assert.deepEqual(r.lines.map((l) => l.detail), ['v1.4 · no ratings yet', '1 review read · 5★ 1 · v9.1', 'no reviews came back']);
});

test('a feed of John\'s own reviews is named by this answer\'s app card, else by its store id', () => {
  const own = { kind: 'feed', app: null, appId: 6782706983, count: 2, byStars: { 5: 2 } };
  assert.deepEqual(receipts(step('get_app_details', APP), step('get_app_reviews', own)).lines.map((l) => l.title),
    ['Cosmic Cadets', 'Cosmic Cadets']);
  assert.equal(receipts(step('get_app_reviews', own)).lines[0].title, 'App Store id 6782706983');
  assert.equal(receipts(step('get_app_reviews', { ...own, appId: null })), null);
});

test('a review date range that leaves this year gives the year at both ends', () => {
  const dates = (pair) => receipts(step('get_competitor_reviews', { ...FEED, dates: pair })).lines[0].detail.split(' · ').at(-2);
  // Was "Oct 1, 2025 – Dec 1": fourteen months that read as two.
  assert.equal(dates(['2025-10-01', '2026-12-01']), 'Oct 1, 2025 – Dec 1, 2026');
  assert.equal(dates(['2025-10-01', '2025-12-01']), 'Oct 1, 2025 – Dec 1, 2025');
  assert.equal(dates(['2025-10-01T08:00:00Z', '2025-10-01T21:00:00Z']), 'Oct 1, 2025');
  assert.equal(dates(['2026-11-02', '2026-12-01']), 'Nov 2 – Dec 1', 'this year alone stays short');
});

test('large counts are grouped in thousands', () => {
  const r = receipts(
    step('get_app_details', { ...APP, rating: 4.91, ratingCount: 512345 }),
    step('get_competitor_reviews', { kind: 'feed', app: 'Duolingo', count: 1234, byStars: { 1: 1200, 5: 34 } }),
  );
  assert.deepEqual(r.lines.map((l) => l.detail), ['v1.4 · 4.9★ from 512,345 ratings', '1,234 reviews read · 1★ 1,200 · 5★ 34']);
});

test('a feed filtered by stars says so', () => {
  const [line] = receipts(step('get_competitor_reviews', { ...FEED, max_rating: 2, byStars: { 1: 6, 2: 4 } })).lines;
  assert.match(line.detail, /^10 reviews read · 2★ and under only · 1★ 6 · 2★ 4 · /);
});

test('no review text, title or author ever reaches a line, whatever a source carries', () => {
  const r = receipts(step('get_competitor_reviews', {
    ...FEED, text: 'SECRET body', title: 'SECRET title', author: 'SECRET author', reviews: [{ content: 'SECRET' }],
  }));
  assert.equal(r.lines.length, 1);
  assert.doesNotMatch(shown(r), /SECRET/);
});

test('only allowlisted App Store links become hrefs; markup stays text', () => {
  const lines = receipts(
    step('get_app_details', { ...APP, appId: 1, url: 'https://evil.com/us/app/x/id1' }),
    step('get_app_details', { ...APP, appId: 2, url: 'javascript:alert(1)' }),
    step('get_app_details', { ...APP, appId: 3, url: 'https://apps.apple.com/us/story/id3' }),
    step('get_app_details', { ...APP, appId: 4, url: null, name: '<img src=x onerror=alert(1)>' }),
  ).lines;
  assert.deepEqual(lines.map((l) => l.href), [null, null, null, null]);
  assert.equal(lines[3].title, '<img src=x onerror=alert(1)>');
});

test('unknown kinds, malformed sources and steps without sources are skipped', () => {
  assert.equal(receipts({ tool: 'get_developer_profile', args: {}, summary: 'profile loaded' }), null);
  assert.equal(receiptsOf(undefined, linkHref, NOW), null);
  assert.equal(receipts(step('x', null, 'radar', { kind: 'mystery' }, { kind: 'radar', as_of: 'soon' }, { kind: 'app' })), null);
  assert.equal(receipts(step('list_my_apps', { kind: 'catalog', count: -1 })), null);
});

test('a reveal is a card, not a line: guessed in N questions, or revealed after N', () => {
  const won = receipts(step('check_guess', {
    kind: 'reveal', appId: 6782706983, name: 'Cosmic Cadets', url: APP.url, questionsUsed: 7, outcome: 'guessed',
  }));
  assert.deepEqual(won, {
    lines: [],
    reveal: { name: 'Cosmic Cadets', href: APP.url, outcome: 'guessed', text: 'Guessed in 7 questions' },
  });
  const lost = receipts(step('give_up', {
    kind: 'reveal', appId: 1, name: 'Toehold', url: 'https://evil.com/', questionsUsed: 1, outcome: 'gave_up',
  }));
  assert.deepEqual(lost.reveal, { name: 'Toehold', href: null, outcome: 'gave_up', text: 'Revealed after 1 question' });
  // A wrong guess sends no sources, so there is nothing to show at all.
  assert.equal(receipts({ tool: 'check_guess', args: { name: 'Toehold' }, summary: '"Toehold" is not it · 12 questions left' }), null);
  assert.equal(receipts(step('check_guess', { kind: 'reveal', name: 'X', questionsUsed: 3, outcome: 'maybe' })), null);
  // No count from the server: the card still names the app.
  const quick = receipts(step('check_guess', { kind: 'reveal', appId: null, name: 'Toehold', url: null, questionsUsed: null, outcome: 'guessed' }));
  assert.equal(quick.reveal.text, 'Guessed it');
});

test('the status region hears the receipts once, in one sentence', () => {
  assert.equal(receiptsSpoken(null), '');
  assert.equal(receiptsSpoken(receipts(step('get_market_overview', RADAR), step('get_competitor_reviews', FEED))),
    '2 sources listed under the answer.');
  assert.equal(receiptsSpoken(receipts(step('give_up', {
    kind: 'reveal', appId: 1, name: 'Toehold', url: null, questionsUsed: 20, outcome: 'gave_up',
  }))), 'The app was Toehold. Revealed after 20 questions.');
});

test('the answer and the receipts sentence are spoken as separate sentences', () => {
  // An answer ending in a link ran on into "4 sources…" and was read as part of it.
  assert.equal(spokenText('Answer: see https://johnvdoan.com/', '4 sources listed under the answer.'),
    'Answer: see https://johnvdoan.com/. 4 sources listed under the answer.');
  assert.equal(spokenText('Answer: It was Toehold!', 'The app was Toehold.'), 'Answer: It was Toehold! The app was Toehold.');
  assert.equal(spokenText('Answer: He said "no."', 'x.'), 'Answer: He said "no." x.');
  assert.equal(spokenText('Answer: no sources', ''), 'Answer: no sources', 'nothing added when nothing follows');
  assert.equal(spokenText('  Something went wrong: boom.  ', receiptsSpoken(null)), 'Something went wrong: boom.');
});

test('contract: what the server sends for each tool renders as the line it should', () => {
  const store = 'https://apps.apple.com/us/app/toehold-sudoku-explained/id6801322941';
  const review = (rating, appVersion, date) => ({ rating, title: 'SECRET', text: 'SECRET', appVersion, date });
  const names = new Map([[6801322941, 'Toehold: Sudoku Explained']]);
  const trace = [
    ['list_my_apps', { developerId: '6771974020', count: 20, apps: [] }],
    ['get_app_details', {
      appId: 6801322941, name: 'Toehold: Sudoku Explained', version: '1.2', averageRating: 4.666667, ratingCount: 3,
      url: `${store}?uo=4`, description: 'SECRET',
    }],
    ['get_app_reviews', { appId: 6801322941, sort: 'mostRecent', page: 1, count: 2, reviews: [review(5, '1.2', '2026-11-20'), review(4, '1.10', '2026-11-02')] }],
    ['get_market_overview', { apps: [], as_of: '2026-11-06', age_days: 26, stale: true, old: true, source_note: 'SECRET' }],
    ['get_rating_trend', { app: 'Finch', as_of: '2026-11-06', age_days: 26, stale: true, old: true }],
  ].map(([tool, result]) => step(tool, ...sourcesOf(tool, {}, result, { appNames: names })));
  const r = receipts(...trace);
  assert.doesNotMatch(shown(r), /SECRET/);
  assert.deepEqual(r.lines.map((l) => [l.kind, l.title, l.href, l.detail, l.stale]), [
    ['catalog', '', null, '20 apps, read live', false],
    ['app', 'Toehold: Sudoku Explained', store, 'v1.2 · 4.7★ from 3 ratings', false],
    ['feed', 'Toehold: Sudoku Explained', null, '2 reviews read · 4★ 1 · 5★ 1 · v1.2–1.10 · Nov 2 – Nov 20 · most recent', false],
    ['radar', '', null, 'as of Nov 6 · 26 days old', true],
  ]);

  const won = sourcesOf('check_guess', { name: 'Toehold' }, {
    correct: true, appId: 6801322941, appName: 'Toehold: Sudoku Explained', appUrl: `${store}?uo=4`, questionsUsed: 7,
  });
  assert.deepEqual(receipts(step('check_guess', ...won)).reveal,
    { name: 'Toehold: Sudoku Explained', href: store, outcome: 'guessed', text: 'Guessed in 7 questions' });
  const wrong = sourcesOf('check_guess', { name: 'Toehold' }, { correct: false, guessed: 'Toehold', questionsUsed: 7, questionsLeft: 13 });
  assert.equal(receipts(step('check_guess', ...wrong)), null);
});
