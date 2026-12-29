// Tools the Review Analyst agent can call. All hit Apple's public iTunes
// endpoints — no auth, no scraping — so the agent works with live App Store
// data while the only secret in the system stays the Gemini API key.

export const DEVELOPER_ID = '6771974020'; // John Doan's App Store developer id

// Storefronts and sort orders the review tools will fetch. Checked here, not
// only in the schema enum: the model can send anything, and a public endpoint
// must not turn into a free proxy onto arbitrary iTunes URLs.
const COUNTRIES = ['us', 'gb', 'ca', 'au', 'vn'];
const SORTS = ['mostRecent', 'mostHelpful'];
// The review feed ends at page 10: page=11 answered HTTP 400 when checked on
// 2026-09-24 and 2026-09-25. Apps with fewer reviews run out sooner (HabitKit
// after page 5), and past that a page is simply empty.
export const MAX_REVIEW_PAGE = 10;
const notMine = () => ({ error: "Not one of John's apps" });

const CATALOG_TTL_MS = 10 * 60_000;
// Without a deadline a stalled iTunes response hangs the whole agent turn
// until the platform kills the function.
const FETCH_TIMEOUT_MS = 8000;

// Apple's lookup API sits behind an edge cache that can serve a release's old
// listing for hours after it ships, and edges disagree: on 2026-12-02 GitHub's
// runner saw VietFix 1.5 while a Mac still got 1.4. Pages are fine with that.
// The maintenance scripts (Catalog Watch and its --stamp, the tour snapshot)
// must see what Apple has now, so they turn this on and every lookup carries
// a throwaway query parameter that no edge has cached.
let freshLookups = false;
export function useFreshLookups(on = true) {
  freshLookups = on;
}
const LOOKUP = 'https://itunes.apple.com/lookup?';
let lookupNonce = 0;
const lookupURL = (url) => (freshLookups && url.startsWith(LOOKUP) ? `${url}&_=${Date.now()}.${++lookupNonce}` : url);

// Exported for radar.mjs, which reads the Review Radar snapshot under the same
// deadline. The import runs one way only: tools.mjs must never import
// radar.mjs, for the same module-cycle reason agent.mjs gives for game.mjs.
export async function getJSON(url) {
  try {
    const res = await fetch(lookupURL(url), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
    // Awaited inside the try: the same signal aborts a body that stalls after
    // the headers arrive, and that should read as a timeout with its URL too.
    return await res.json();
  } catch (err) {
    // Not "iTunes API": radar.mjs fetches GitHub through this too, and tool
    // errors reach the visitor's trace verbatim. The URL names the host.
    if (err?.name === 'TimeoutError') throw new Error(`Request timed out after ${FETCH_TIMEOUT_MS / 1000}s for ${url}`);
    throw err;
  }
}

// ------------------------------------------------------------------ review feed

const reviewEntries = (data) => {
  let entries = data?.feed?.entry ?? [];
  if (!Array.isArray(entries)) entries = [entries];
  // The first entry of this feed is sometimes the app itself, not a review.
  return entries.filter((e) => e?.['im:rating']);
};

/** One page of an App Store review feed, as review entries (shared with
 *  radar.mjs). Apple's CDN caches each exact URL, and it has served a cached
 *  empty feed for one URL while every other URL for the same page was full:
 *  HabitKit's page=1 mostHelpful for about 15 minutes on 2026-09-25 (x-cache
 *  TCP_MEM_HIT), Duolingo's page-less form on 2026-09-24. An empty body looks
 *  exactly like an app with no reviews, so an empty page is fetched once more
 *  under a cache key the CDN has never seen, which returned the same review
 *  ids when checked. The key is unique per request: a per-minute key once
 *  cached an empty answer of its own and served it to every retry that minute
 *  (random keys came back empty 2 times in 40). A feed that really is empty
 *  (all of John's apps today) costs one extra request. */
export async function getReviewFeed({ country, id, sort, page }, fetchJSON = getJSON) {
  const url = `https://itunes.apple.com/${country}/rss/customerreviews/page=${page}/id=${id}/sortBy=${sort}/json`;
  const entries = reviewEntries(await fetchJSON(url));
  if (entries.length) return entries;
  try {
    const key = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return reviewEntries(await fetchJSON(`${url}?cb=${key}`));
  } catch {
    return entries; // the first answer stands; a failed retry is not a new error
  }
}

// ------------------------------------------------------------------ catalog
//
// One developer lookup backs both listMyApps and the "is this John's app?"
// gate. It runs on most Review/Concierge turns and backs the Guess My App
// catalog, so it is cached, and concurrent callers share one in-flight fetch
// rather than each spending quota on the same request. Failures are not
// cached: the next call simply retries.

let catalogCache = null;    // { at, results, ids }
let catalogInFlight = null;

// How long an expired catalog may stand in for a failed refetch. Membership
// only changes when John ships an app, but listMyApps also reports ratings
// and versions, so a long outage should surface rather than serve old numbers.
const CATALOG_STALE_MAX_MS = 60 * 60_000;

async function catalogLookup() {
  if (catalogCache && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache;
  catalogInFlight ??= getJSON(
    `https://itunes.apple.com/lookup?id=${DEVELOPER_ID}&entity=software&country=us&limit=200`
  )
    .then((data) => {
      const results = (data.results ?? []).filter((r) => r.wrapperType === 'software');
      // An empty lookup is an iTunes hiccup, not a real catalog. Handing it on
      // made the gate answer "Not one of John's apps" for John's own apps, and
      // the agents repeated that to visitors as fact.
      if (!results.length) throw new Error('App Store catalog lookup came back empty');
      catalogCache = { at: Date.now(), results, ids: new Set(results.map((r) => r.trackId)) };
      return catalogCache;
    })
    .catch((err) => {
      // A 503 or timeout right after the TTL lapses shouldn't break details
      // and reviews for apps we listed minutes ago. `at` is left alone, so the
      // next call tries the refetch again.
      if (catalogCache && Date.now() - catalogCache.at < CATALOG_STALE_MAX_MS) return catalogCache;
      throw err;
    })
    .finally(() => { catalogInFlight = null; });
  return catalogInFlight;
}

/** The appId as a number if it is one of John's apps, else null. Number()
 *  because the model sends ids as numbers or strings interchangeably. */
async function ownAppId(appId) {
  const id = Number(appId);
  if (!Number.isSafeInteger(id)) return null;
  const { ids } = await catalogLookup();
  return ids.has(id) ? id : null;
}

const deepFreeze = (v) => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
};
let frozenFor = null;   // the catalogCache object frozenApps was copied from
let frozenApps = null;

/** The cached lookup results themselves, for the Screenshot Tour
 *  (tours.mjs), which needs the fields listMyApps drops: screenshotUrls,
 *  description, artworkUrl512. Deep-frozen copies, so no caller can corrupt
 *  the catalog every other stage reads; copied once per refresh, not per
 *  call, because the tour strip reads it on every request. */
export async function catalogApps() {
  const cache = await catalogLookup();
  if (frozenFor !== cache) {
    frozenApps = deepFreeze(cache.results.map((r) => structuredClone(r)));
    frozenFor = cache;
  }
  return frozenApps;
}

// Newest release first, ties in store order (sort is stable). "What did John
// ship lately?" is read off the top of the list, and the profile no longer
// names the newest apps: its hard-coded line still named Stderr and Clean
// Sheet PDF after three newer apps had shipped.
const newestFirst = (a, b) => String(b.released ?? '').localeCompare(String(a.released ?? ''));

/** All published apps for the developer account, newest release first. */
export async function listMyApps() {
  const { results } = await catalogLookup();
  // Mapped fresh per call so a caller mutating its copy can't corrupt the cache.
  const apps = results.map((r) => ({
    appId: r.trackId,
    name: r.trackName,
    genre: r.primaryGenreName,
    averageRating: r.averageUserRating ?? null,
    ratingCount: r.userRatingCount ?? 0,
    version: r.version,
    released: r.releaseDate,
    lastUpdated: r.currentVersionReleaseDate,
    url: r.trackViewUrl,
  })).sort(newestFirst);
  return { developerId: DEVELOPER_ID, count: apps.length, apps };
}

/** True when a listing names iPad devices and no iPhone: the app does not
 *  run on iPhone at all (Salon Turns). Only this one fact is derived from
 *  supportedDevices. It is no guide to what an app is made for: watch-only
 *  Streak Rings lists iPhone and iPad devices too. */
export function isIPadOnly(supportedDevices) {
  if (!Array.isArray(supportedDevices)) return false;
  const has = (prefix) => supportedDevices.some((d) => typeof d === 'string' && d.startsWith(prefix));
  return has('iPad') && !has('iPhone');
}

/** Store metadata for one app. */
export async function getAppDetails({ appId }) {
  const id = await ownAppId(appId);
  if (id === null) return notMine();
  const data = await getJSON(`https://itunes.apple.com/lookup?id=${id}&country=us`);
  const r = (data.results ?? [])[0];
  if (!r) return { error: `No app found for id ${id}` };
  return {
    appId: r.trackId,
    name: r.trackName,
    description: (r.description ?? '').slice(0, 1200),
    genre: r.primaryGenreName,
    genres: Array.isArray(r.genres) ? r.genres : [],
    price: r.price ?? null,
    formattedPrice: r.formattedPrice ?? null,
    contentRating: r.trackContentRating,
    averageRating: r.averageUserRating ?? null,
    ratingCount: r.userRatingCount ?? 0,
    currentVersionRating: r.averageUserRatingForCurrentVersion ?? null,
    currentVersionRatingCount: r.userRatingCountForCurrentVersion ?? 0,
    version: r.version,
    releaseNotes: (r.releaseNotes ?? '').slice(0, 600),
    released: r.releaseDate,
    lastUpdated: r.currentVersionReleaseDate,
    sizeMB: r.fileSizeBytes ? +(r.fileSizeBytes / 1e6).toFixed(1) : null,
    minimumOsVersion: r.minimumOsVersion,
    // Salon Turns says "Requires an iPad" only in its last line, past the
    // 1200 characters above, so without this the Concierge and the Guess
    // host both read it as an iPhone app.
    iPadOnly: isIPadOnly(r.supportedDevices),
    url: r.trackViewUrl,
  };
}

/** Recent customer reviews for one app (public RSS feed). */
export async function getAppReviews({ appId, country, sort, page }) {
  // Lower-cased because models often send "US"; anything else outside the
  // list is refused before a request is made.
  country = typeof country === 'string' ? country.toLowerCase() : (country ?? 'us');
  sort ??= 'mostRecent';
  // Number() because the model sends numbers as strings too, like appId. The
  // integer check is also what keeps anything but a page number out of the URL.
  page = page == null ? 1 : Number(page);
  if (!COUNTRIES.includes(country)) return { error: `country must be one of: ${COUNTRIES.join(', ')}` };
  if (!SORTS.includes(sort)) return { error: `sort must be one of: ${SORTS.join(', ')}` };
  if (!Number.isInteger(page) || page < 1 || page > MAX_REVIEW_PAGE) {
    return { error: `page must be a whole number from 1 to ${MAX_REVIEW_PAGE}` };
  }
  const id = await ownAppId(appId);
  if (id === null) return notMine();
  const entries = await getReviewFeed({ country, id, sort, page });
  // A feed page holds 50; 30 bounds what every later round re-sends (a full
  // page of mostHelpful reviews measured 46K chars against agent.mjs's 150K
  // turn budget), at the cost of entries 31-50 of each page.
  // No author field: a reviewer's name is their personal data, the Review
  // Radar snapshot carries none by design, and the Analyst attributes quotes
  // by rating.
  const reviews = entries
    .slice(0, 30)
    .map((e) => ({
      rating: Number(e['im:rating']?.label ?? 0),
      title: e.title?.label ?? '',
      text: (e.content?.label ?? '').slice(0, 800),
      appVersion: e['im:version']?.label ?? '',
      date: e.updated?.label ?? '',
    }));
  return { appId: id, country, sort, page, count: reviews.length, reviews };
}

/** Curated, static facts about John and the portfolio — the Concierge's
 *  grounding for everything the App Store lookup can't tell it. */
export function getDeveloperProfile() {
  return {
    name: 'John Doan',
    role: 'Independent app developer',
    // jdoan5.github.io answers 301 to this since the portfolio moved
    // (checked 2026-12-02); the Concierge should hand out the real address.
    portfolio: 'https://johnvdoan.com',
    appStoreDeveloperPage: 'https://apps.apple.com/us/developer/john-doan/id6771974020',
    supportEmail: 'john@johnvdoan.com',
    iosStack: 'SwiftUI, SwiftData (some apps add CloudKit sync, Swift Charts, WatchKit)',
    webStack: 'Angular 22 with signals, SCSS, deployed on Vercel',
    alsoLearning: 'Java Spring Boot (REST APIs, OAuth2), Terraform',
    webApps: [
      { name: 'Personal Budget Planner', kind: 'Angular web app', note: 'income and expense tracking with per-category monthly budgets and a donut-chart dashboard, runs fully in the browser (localStorage)' },
      { name: 'Hangman Encyclopedia', kind: 'Angular web app', note: 'hangman plus a collectible encyclopedia of fact-checked entries, and a daily entry that is the same for everyone' },
      { name: 'Review Radar', kind: 'Angular web app over a Databricks lakehouse', note: 'dashboard of App Store review aggregates, fed by a bronze/silver/gold medallion pipeline in Databricks; a GitHub Action refreshes the committed gold snapshot daily while the free Databricks workspace is awake, and the dashboard shows the snapshot date. Aggregates only by design — no review text, no author names. Charts are hand-rolled SVG, no chart library' },
      { name: "John's AI Lab", kind: 'Angular + Gemini agents', note: 'this very app — agents with live App Store tools on Google Gemini. The deployed lab runs on Vertex AI with an express key; the same code also supports a plain AI Studio key, or keyless Vertex through Application Default Credentials (Workload Identity when it runs on GKE), selected by environment variable with no code change' },
    ],
    iosAppsNote: 'The authoritative list of published iOS apps (names, ratings, versions) comes from the list_my_apps tool — always prefer it over memory. appNotes below adds the "what it is and who it is for" that store metadata does not carry. It is written by hand and can trail the store, so an app list_my_apps shows without a note is newer than the notes: fall back to get_app_details for it. list_my_apps lists the newest release first, with its released date.',
    // Every claim below is checked against the app's live store description.
    // The Concierge repeats these to visitors as fact, and an unchecked note
    // once told them Streak Rings had an iPhone app and iCloud sync while its
    // store copy said watch-only and "No cloud" (2.0 has both). Re-check a note whenever its app ships
    // an update. The description is the source, not the release notes: on
    // 2026-09-24 seven apps' release notes announced features (reminders, iPad
    // layouts, resume attachments, iCloud sync) that their descriptions did not
    // mention yet. First checked 2026-09-24; Clean Sheet PDF and Stderr added
    // 2026-10-23; every note re-checked against its US listing 2026-12-01, when
    // Stand Study, Salon Turns and Moonshield were added, and every note whose
    // description had changed on 2026-12-28, when Everyone In, Web Tables and
    // Dịch Giùm were added; Stderr's again for 2.0 on 2026-12-29. Release notes keep
    // adding content their descriptions leave out (VietFix 1.4 added a
    // sentence pattern to the "13" its note used to quote), so no note gives
    // a count that changes between versions.
    appNotes: [
      { name: 'VietFix English', appId: 6796511772, note: 'English for Vietnamese speakers, explained in Vietnamese and built around the common mistakes Vietnamese speakers really make, each showing the wrong sentence, the right one, and the Vietnamese habit that produced it. Also core sentence patterns compared directly with Vietnamese, grammar topics from beginner to intermediate, and vocabulary with IPA and American-English audio, grouped into practical topics from greetings and groceries to renting a home, the DMV, the pharmacy, taxes and a child\'s school; it only makes sense to someone who speaks Vietnamese' },
      { name: 'Homefolio: Home Inventory', appId: 6806631158, note: 'Private home inventory for insurance claims: photograph belongings room by room, let it read a receipt (store, date, price) or a label (brand, model, serial number) on the device for you to check, and track warranty dates. Export a claim-ready Personal Property Inventory PDF for an adjuster, or one with only the items on a loss list of what was stolen, destroyed or damaged, with no page cap and no watermark; also a spreadsheet CSV and a full backup. No account; it syncs only through your own iCloud across iPhone, iPad and Mac. It does not give insurance advice or say what a claim is worth' },
      { name: 'Toehold: Sudoku Explained', appId: 6801322941, note: 'Sudoku whose help explains a technique instead of filling in a square: a live panel lists the techniques available on the board right now (what to look for, not where), and tapping one shows the cells that make it true with a one-sentence reason. A step-by-step lesson and practice puzzles for each of its eleven named techniques, and a daily puzzle that is the same for everyone. Difficulty is graded by the hardest technique a puzzle requires rather than by clue count, and every puzzle is checked to have exactly one solution reachable by logic alone, never a guess. On iPhone, iPad and Mac, fully offline' },
      { name: 'Price Trail: Drop Alerts', appId: 6792765641, note: 'Paste any product link (Amazon, Walmart, Best Buy, Target and most other stores) and it checks the price for you, in the background on iPhone and iPad and while the app is open on a Mac, notifying you on any drop or when a target price is crossed. Compares the same product across stores side by side, charts price history, marks products at their lowest price yet, and gives an on-device "should you wait?" estimate with a confidence meter. No account; the list syncs through your own iCloud' },
      { name: 'Learn English: Pronunciation', appId: 6775637573, note: 'English for adult learners, in two parts: the sounds, and what people mean by the words. Sounds are drilled as minimal pairs (sheep/ship, think/sink, best/vest), where you hear a word and pick which one you heard. American idioms and slang each come with a plain-English meaning, an example, and who says it, so you know what to avoid in a job interview. Every card has IPA plus a sound-it-out hint, there are grammar topics with practice, and you can record yourself and play it back next to the speech voice (the recording stays on the device and is not kept). Lessons are spoken by the built-in Apple speech voice rather than recordings, which is why it works offline' },
      { name: 'Cosmic Cadets', appId: 6782706983, note: 'Space math adventure for kids 5-8: counting, adding and subtracting, first multiplication, shapes, patterns, place value, telling time, US coins and story problems, with questions read aloud. Difficulty adapts to each child one skill at a time, Show Me works through a problem in pictures when a child is stuck, and a math-gated Parent Zone shows how each skill is going. No ads, no in-app purchases, no accounts, and nothing leaves the device' },
      { name: 'Streak Rings', appId: 6784836738, note: 'Habit tracker for iPhone, iPad, Mac and Apple Watch: tap to complete a habit, watch its ring fill, and see current and best streaks, a 30-day completion rate and a 12-week history for each (4 weeks on the watch). Optional reminders ring only on the days a habit is for and stay quiet once it is done. The watch app works without the iPhone nearby. No accounts, ads or tracking; habits sync through your own private iCloud, or stay on each device if you are not signed in to iCloud. It is not the Habit Tracker app by Inner Grow' },
      { name: 'US Citizenship Questions Prep', appId: 6778971932, note: 'Practice for the 2025 version of the U.S. citizenship civics test, with all 128 official USCIS questions; that version is for people who filed Form N-400 on or after October 20, 2025, and anyone who filed earlier takes the 2008 version, which this app does not cover. Study cards, a list of the questions you missed, a 20-question multiple-choice practice test that ends early once the result is decided (12 correct passes), fill-in-the-blank with forgiving grading for answers typed the way you would say them, flags on every answer that changes with elections or depends on your state, and one switch for the official 65/20 list (applicants 65 or older with 20+ years as permanent residents; 10 asked, 6 to pass). Works offline with no account; its description calls it Civics Test 2025, an independent study tool not affiliated with USCIS' },
      { name: 'Job Trail Applications', appId: 6776927520, note: 'A private job-application tracker for iPhone, iPad and Mac: log each application with company, role, location, date applied, posting link, notes and the resume you sent, and mark it Applied, Interviewing, Offer, Rejected or Withdrawn. Interviews get a date, a meeting link and a reminder, Up Next shows what is coming and asks about following up when an application goes quiet, and a report of the search saves as a PDF or a spreadsheet. No account and no server; it syncs through your own iCloud and works offline' },
      // The same listing (and app id) was "Soccer 2026: Live Scores", a World
      // Cup companion, until version 2.0 replaced it on 2026-12-28.
      { name: 'Offside Eye', appId: 6776318136, note: 'Trains your eye for offside in soccer, on iPhone and iPad: a short play runs as seen from the touchline, you call offside or onside (or drag the runner to the right spot), then it freezes at the moment of the kick, draws the line and shows how far off it really was. Ten plays a day are the same for everyone, and My Eye shows which way you lean and what fools you. It also explains the offside rule in plain words with situations to test yourself, and those also work with VoiceOver. Every play is computed with invented teams: it has no live scores or real matches and is not an official tool. Works offline, with no account, ads or purchases' },
      { name: 'Tabwise: Bills & Invoices', appId: 6782749406, note: 'A private ledger for the money going in and out of your life or small business, on iPhone, iPad and Mac: bills paid and invoices sent, how each was paid (online, check, card, cash or bank transfer) with check numbers, Pending, Partially Paid, Paid or Overdue status with optional due-date reminders, repeating entries, attached receipts, tax-deductible flags and CSV export. A year-end report gives an accountant a PDF summary, that year\'s records as a spreadsheet and a ZIP of the receipts. No account; records sync through your own private iCloud and it works offline. It never connects to a bank or moves money' },
      { name: '503020: Budget Coach', appId: 6780275076, note: 'A monthly budget for iPhone, iPad and Mac: plan income, categories and savings, log spending as you go, and see what is left in each category and about how much you can spend per day until the month ends, with the plan compared to the 50/30/20 guideline (needs, wants, savings). A Coach me button gives a few tips from your own numbers, generated on the device by Apple Intelligence or rule-based where that is unavailable, and saved months show your savings rate over time. No account and no network connection, so the budget never leaves the device and does not sync between devices; the tips are general education, not financial advice' },
      { name: 'Family Medical Refill', appId: 6772649719, note: 'A caregiver organizer for a whole family\'s medications and appointments: refill dates sorted by urgency (overdue, refill now, this week, planned), refills left on each prescription, doctor visits, lab work and insurance calls in one view or a calendar, and a medicine card for each person (medicines, doses, allergies, conditions, doctors, emergency contact) to print, share or save as a PDF. Apple Intelligence drafts refill requests and reschedule notes to doctors, pharmacies and insurers on the device, with templates when it is not enabled. No account, no cloud and no syncing between devices, and it works offline; it is an organizer, not medical advice' },
      { name: 'Three in a Row Duel', appId: 6772803398, note: 'Tic-tac-toe and three games that grow out of it: Vanishing (only three marks each, so no draws), Four in a Row on a 6 by 6 board, and Nine Boards, where the square you pick decides where the other player goes next. Pass one device back and forth or play the computer at Easy (random moves, suited to younger kids), Medium (blocks, and takes a win when it sees one) or Hard (never makes a mistake in Classic or Vanishing: in Classic you can draw but cannot win). Finished games replay move by move with a coach\'s comment, and there is a history, head-to-head records and a leaderboard. No ads or accounts; players and games stay on the device' },
      { name: 'LCD Classic Snake', appId: 6773937059, note: 'Classic Snake with a green-on-black retro LCD look: swipe to steer, or use a keyboard on iPad. Three modes (Classic walls, No Walls, where you come back on the other side, and Maze), three speeds worth 10, 20 or 40 points per food, and a top 10 for every mode and speed with named players. Pauses when you leave the app or lock the device; no ads and no account' },
      { name: 'Clean Sheet PDF', appId: 6811386431, note: 'A private PDF tool whose redaction removes text rather than covering it: marking an area rebuilds the page as an image with that area painted out, the original words are never written into the new file, and the app re-reads its own output and refuses to save a document it cannot prove came out clean. It also reads PDFs, merges them, reorders and deletes pages, and exports pages as images or plain text; a redacted page becomes an image, so its text is no longer searchable. There is no networking code at all (no account, analytics, ads or cloud conversion), and no Word, Excel or PowerPoint conversion, by design' },
      { name: 'Stderr', appId: 6812832108, note: 'A developer tool that reads the errors Python, Java and JavaScript print, on iPhone, iPad and Mac: paste an error, or scan it from a photo of the screen or a screenshot, and it says which error it is and what it means in plain English, the file and line, the calls that led there, what usually causes it and how to fix it. It also explains 115 common errors and has 180 short programs with what they really printed, 20 that refused to run and 160 that ran and exited zero, many with an output that surprises people; every output comes from a real run, never typed by hand. Free, with no account, ads, analytics, tracking or networking code, and what you paste or scan is read on the device and never sent' },
      { name: 'Stand Study', appId: 6826496795, note: 'A pose timer for drawing figures from reference on paper, on iPhone and iPad: choose reference images and a plan, from quick gestures to long poses, untimed or custom, and it shows one figure at a time, counts down, chimes and moves on by itself. There is no canvas or brush; the drawing happens in your sketchbook. View aids (grayscale, notan, a grid, mirror), a compare mode that lays a photo of your drawing over the reference, and a session log. Includes a sample set of public-domain artworks from The Metropolitan Museum of Art (not endorsed by the museum), or use your own photos. Free, with no account, no ads and nothing collected, and it never goes online' },
      // iPad-only: its listing names no iPhone devices and no iPhone
      // screenshots, so it is also left out of the Screenshot Tour.
      { name: 'Salon Turns', appId: 6818628510, note: "An iPad-only front-desk tool for salons that share walk-in clients among technicians by turn: it names who gets the next walk-in and why (fewest turns today, or the lowest service total; ties go to whoever has been free longest), counts a half service as half a turn, keeps requested clients separate, and needs a reason, plus the owner PIN once set, to give a walk-in out of turn. Corrections stay in the day's log crossed out, and a closing Tally per technician shares as CSV or PDF. Free, with no login, no internet connections and no client names or contact details; it is not payroll and moves no money. It does not run on iPhone" },
      { name: 'Moonshield', appId: 6836062485, note: 'An original retro arcade game of quick taps and chain reactions, on iPhone and iPad: tap the sky and the nearest charged tower sends a shield pulse that blooms into a bubble, every meteor it shatters leaves an echo bubble that can catch the next, and you keep meteors off the colony domes. Tower charges refill over time, and between waves you pick an upgrade for the rest of the run. Six ways to play: Classic is endless waves, Daily is one meteor shower a day that is the same for every player, with no streak to keep, Missions are short goals with stars, Boss brings a giant every third wave, Rush is 90 seconds, and Calm has no game over. An Assist mode slows meteors and keeps its own scores. Free, with no ads, in-app purchases, accounts or tracking, and it never goes online' },
      { name: 'Everyone In: Group Photo', appId: 6845745516, note: 'Gets the photographer into the group photo, from two shots on iPhone: you photograph the group, hand the phone to someone in it and take the marked spot, a see-through ghost of the first shot helps them line up the second, and the app blends you in. It uses only what the camera captured; nothing is generated or filled in. You can compare, check the seam, touch up with a finger and retake the second shot, and it saves the combined photo with both originals. It works best in good, even light when everyone else holds still. Free, with no account, ads or tracking, and photos are never uploaded; its description calls it Pass & Pose' },
      { name: 'Web Tables', appId: 6846530737, note: 'A Safari extension for iPhone, iPad and Mac that copies a table from a web page into Numbers, Excel or Google Sheets as real rows and columns, or saves it as a CSV file. It lists every table on the page and tidies as it copies: merged cells repeat in each row, footnote marks are dropped, and numbers stay numbers. You turn it on once in Safari\'s extension settings. It reads tables built with HTML table markup, which is most but not all tables on the web. It reads a page only when you open it and makes no network connections; no account, ads or tracking' },
      { name: 'Dịch Giùm Translator', appId: 6850832438, note: 'Translates spoken English into Vietnamese on iPhone, for a Vietnamese speaker listening to someone who speaks English: large Vietnamese text, read aloud sentence by sentence. It asks who is speaking (a grandchild, a nurse, a stranger) so it can use the right Vietnamese words for "you" and "I", in Southern or Northern wording. English to Vietnamese only, not the other way. Listening and translation happen on the iPhone and nothing is recorded or saved; the first use downloads language packs from Apple, and after that it works offline. Translations can be wrong, so its page says to use a professional interpreter for medical care, legal papers or emergencies' },
    ],
    highlights: [
      'Every app is free, with no ads, no tracking and no account; most also work fully offline, and some features need a connection, such as the store-price checks in Price Trail',
      // "includes", not "spans": a list that stays true when the next app
      // opens a new category. No "newest releases" line: list_my_apps puts
      // the newest first, so the answer cannot go out of date.
      "The catalog includes language learning, US citizenship test prep, kids' math, personal finance, home inventory, health, productivity, PDF privacy, developer tools, figure drawing, a salon front-desk tool, shopping, sports, group photos, English-to-Vietnamese translation and games",
    ],
  };
}

/** Registry the agent loop dispatches on. NOTE: zero-arg tools must omit
 *  `parameters` entirely — Vertex rejects an OBJECT schema with no properties. */
export const toolRegistry = {
  get_developer_profile: {
    fn: getDeveloperProfile,
    description: "Static profile of John Doan: tech stacks, web apps, portfolio and support links, notes on what each iOS app is for, and highlights. Use for questions about John, his skills, or non-App-Store projects.",
  },
  list_my_apps: { fn: listMyApps, description: 'List all of John Doan\'s published App Store apps with ids, ratings, versions and release dates, newest release first.' },
  get_app_details: {
    fn: getAppDetails,
    description: "Get full App Store metadata for one of John's apps: description, ratings (lifetime and current version), version, release notes, size, and iPadOnly (true when it does not run on iPhone).",
    parameters: {
      type: 'OBJECT',
      properties: { appId: { type: 'NUMBER', description: 'The numeric App Store track id, from list_my_apps' } },
      required: ['appId'],
    },
  },
  get_app_reviews: {
    fn: getAppReviews,
    description: "Fetch recent public customer reviews for one of John's apps. Returns up to 30 reviews from one page of the feed, with rating, title, text, app version and date.",
    parameters: {
      type: 'OBJECT',
      properties: {
        appId: { type: 'NUMBER', description: 'The numeric App Store track id, from list_my_apps' },
        country: { type: 'STRING', description: 'Storefront: us, gb, ca, au or vn (default us)', enum: [...COUNTRIES] },
        sort: { type: 'STRING', description: 'mostRecent or mostHelpful', enum: ['mostRecent', 'mostHelpful'] },
        // The range lives in the description, not minimum/maximum: those are
        // untested against Vertex, a rejected schema would fail every Analyst
        // turn, and getAppReviews refuses out-of-range pages either way.
        page: { type: 'INTEGER', description: 'Feed page, 1 to 10 (default 1). Ask for the next page only after a page that returned 30 reviews' },
      },
      required: ['appId'],
    },
  },
};
