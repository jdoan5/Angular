# John's AI Lab

Agent demos on **Google Gemini**, built in **Angular 22**, using **live App
Store data**, by John Doan, indie iOS & web developer
([live](https://ai-lab-psi-drab.vercel.app)). The landing stage is **Guess My
App**: twenty questions played against my real App Store catalog, where the
model is handed a name-redacted fact sheet and genuinely cannot leak the
answer.

## The stages

Six stages are live.

- **Guess My App** · *hidden state* · twenty questions over the live catalog;
  hidden state in a sealed token, and a prompt the model cannot betray because
  the answer was never in it
- **App Review Analyst** · *streamed tool-calling loop* · agentic tool calling
  with a live, streamed trace (NDJSON events: tool-start / tool-end / delta /
  done). My own apps are too new to have reviews worth analyzing, so it
  studies the habit-app market from the Review Radar lakehouse and live
  reviews; the tools do all the arithmetic and the model cites counts and the
  snapshot's date and age, which the stage also shows before the first
  question
- **Portfolio Concierge** · *grounded answers* · grounded Q&A over live store
  data plus a curated profile tool; per-agent tool scoping. Here and in the
  Analyst, a Sources list under each answer shows what the tools read (see
  [Sources](#sources-what-an-answer-stands-on))
- **Math Mission Maker** · *schema-validated output* · schema-constrained
  generation (`responseSchema` → server-validated JSON) rendered as a playable
  mission, in the style of
  [Cosmic Cadets](https://apps.apple.com/us/app/cosmic-cadets/id6782706983)
- **Screenshot Tour** · *image input* · multimodal image understanding with
  grounded pins: one call reads up to four real App Store screenshots with the
  store description, and every pin is kept only if its box is on the screen
  and its quote is verbatim in the listing
- **Ran and Lied** · *code execution* · short Python
  programs that run without an error and print something unexpected. The
  visitor picks what one prints, then sees what Gemini predicted by only
  reading it and what Gemini's code-execution sandbox printed when it ran it

Six stages, six distinct Gemini patterns: hidden-state hosting, tool loops,
grounding, structured output, multimodal image understanding, and code
execution.

## Architecture

```
Angular 22 UI (chat + tool-call trace + sources, missions, tour, traps)
        │  POST /api/agent            ← key never reaches the browser
        ▼
Serverless agent  (api/agent.mjs on Vercel · dev-server.mjs locally)
        │  function-calling loop      agent-core/agent.mjs
        ▼
Google Gemini (@google/genai — AI Studio key by default; GEMINI_VERTEX=1 switches to Vertex express mode)
        │  tool calls
        ▼
Apple iTunes Search & RSS APIs (public, no auth)
  · list_my_apps           all my published apps + ratings, newest release first
  · get_app_details        store metadata for one app (says when it is iPad-only)
  · get_app_reviews        recent public customer reviews
  · get_competitor_reviews live reviews for the apps Review Radar tracks
Review Radar gold snapshot (review-radar/public/gold_snapshot.json on GitHub)
  · get_market_overview    per-app volume, written-review average, store rating
  · get_version_ratings    rating by app version, with deltas computed server-side
  · get_rating_trend       the weeks up to the snapshot's as_of date vs the weeks
                           before, with enough_data flags
```

Four serverless functions, one per file in `api/`: `agent.mjs` and
`mission.mjs` (POST calls Gemini behind a per-IP rate limit; GET /api/agent is
the key-free health check, which also says the commit it runs, see Deploy, and
GET /api/agent?radar=1 says how old the Review Radar snapshot is, see below),
`tour.mjs` (GET serves the strip and reviewed tours with no model call; POST
streams a live tour) and `trap.mjs` (GET only, never a model call).

### Review Radar, and saying how old it is

Review Radar is my Databricks lakehouse (bronze → silver → gold) of App Store
reviews for five habit apps that my habit tracker Streak Rings
competes with, plus Duolingo as a high-volume control. A GitHub Action exports
its gold aggregates as JSON daily while the free Databricks workspace is
awake; the Analyst reads that file, so the lakehouse never has to be awake to
answer. When the workspace goes dormant the export stops and the snapshot
ages, and the lab says so instead of passing old numbers off as current
(`agent-core/radar.mjs`):

- Every snapshot result carries `as_of` and `age_days`. At 2 days it is
  `stale`, and the result's `source_note` tells the model, with the numbers
  filled in, how old the snapshot is and that every number ends at `as_of`:
  give the as-of date and a trend's from and to dates, never "recent",
  "current" or "the last N weeks".
- At 7 days it is also `old`: the model must state the age before any number,
  and must not present live reviews dated after `as_of` as the same period.
- The trace shows it too: a snapshot source reads `as of YYYY-MM-DD, N days
  old` once it is stale, and a trend reads `YYYY-MM-DD to YYYY-MM-DD avg X
  (n=…) vs prior Y (n=…)` rather than "last 4 wk".
- The Analyst says it before a question is spent: its empty state shows
  "Review Radar data as of Nov 6 · 26 days old" (in the warm colour once
  stale, the age always spelled out), from `GET /api/agent?radar=1` →
  `{ as_of, age_days, stale }`. No key and no model call; edge-cached for 15
  minutes, or 1 minute when it is the last good copy after a failed refresh
  (`fetch_error: true`). With no snapshot at all it answers 503 and the chip
  stays off; any `radar` value other than `1` is a 400.

The fix for an old snapshot is to wake the workspace: sign in to Databricks
and re-run the `gold-snapshot` workflow. The copy only makes the age honest.

Aggregates only, by design: the published snapshot carries no review text and
no author names, and the live feed tools drop author names too. The Sources
list under an answer keeps to counts and ranges as well.

### Keeping a secret in a stateless app

Guess My App has to hide one fact from a browser that holds the entire
conversation. Three rules do it (`agent-core/game.mjs`):

1. **The model never learns the answer.** It gets a fact sheet with the app's
   name scrubbed out — every colon-separated part and every word inside them,
   matched loosely enough to catch `50/30/20` for "503020: Budget Coach". It
   cannot leak what it does not have.
2. **The secret rides in a sealed token.** AES-256-GCM, opaque to the browser,
   echoed back each turn and reopened server-side. No session store, so it
   survives serverless cold starts. Set `GAME_SECRET` in the deploy
   environment to keep tokens valid across instances; without it each process
   derives its own key and a token from another instance simply starts a new
   round.
3. **Only `check_guess` and `give_up` can reveal it**, server-side, against
   the unsealed state — so the tool trace can show a guess being checked
   without showing what it was checked against. Only a correct guess or a
   give-up returns the app's id, so the round's result card (see Sources
   below) can only appear once the round is over; a wrong guess, a name that
   is not an app, or two names at once send nothing that points at it.

Genre words that are also in app names (pdf, study, stand, clean, sheet …)
are treated as genre questions, not guesses, so "Is it a PDF app?" never burns
a guess. The fact sheet says when an app runs on iPad only. The Guess My App
leak audit (`npm run test:game`) deals every app in the live catalog and fails
if any fact sheet still carries a piece of the name.

The UI shows the agent's **tool-call trace** for every answer — you can watch
it decide to list apps, pick an id, and fetch reviews before it writes a word.

### Sources: what an answer stands on

Each `tool-end` event can carry `sources`, built by `sourcesOf()` in
`agent-core/agent.mjs` from the tool's result, field by field and never as a
copy of it: no extra calls, and the model's arguments are never echoed. Once
an answer is complete, a collapsed **Sources (n)** list under it shows them,
deduplicated:

- `app`: an App Store listing (`get_app_details`): name, version, rating and
  count, and a store link;
- `catalog`: how many apps `list_my_apps` read live;
- `radar`: the snapshot's as-of date and age (the three snapshot tools),
  highlighted when stale;
- `feed`: live reviews read (`get_competitor_reviews`, `get_app_reviews`):
  count, stars, version and date ranges, sort and page. Never review text,
  titles or author names;
- `reveal`: Guess My App's answer, sent only by a correct `check_guess` or by
  `give_up`. It shows as a card ("Guessed in 7 questions" or "Revealed after
  20 questions") with a "Get it on the App Store" link and **New round**, which
  sends the finished round's token back so the next deal is a different app.

A link survives only as an `https://apps.apple.com` app or developer page (no
look-alike host, login or port; query and fragment dropped), and the browser
checks it again with `links.ts` before binding it through `[href]`. An error,
a call over the turn's budget, or a tool with nothing to cite sends no
`sources` key. The formatting is in
`src/app/components/agent-chat/sources.ts`, free of Angular, and its test runs
the server's real `sourcesOf()` output through it, so a field renamed on
either side fails `npm run test:offline`.

### Screenshot Tour: pins that have to quote the listing

```
Angular 22 UI (app strip + screenshots with numbered pins)
        │  GET  /api/tour                  the strip: catalog only, no model, edge-cached
        │  GET  /api/tour?app=<id>&key=…   a ready tour: reviewed (or carried) snapshot,
        │                                  or the instance cache; no model
        │  POST /api/tour  (NDJSON)        "Watch it live": a fresh tour, streamed as a trace
        ▼
agent-core/tours.mjs
  · fetch_screenshots   up to 4 screenshots in App Store order, mzstatic only: iPhone at 600x1300,
                        or iPad at 600x800 for an iPad-only app
  · read_listing        the store description
  · gemini              ONE generateContent call: images inline at HIGH resolution + description,
                        responseSchema → callouts {shot, box_2d, label, quote}
  · grounding_check     every box on the screen, every quote verbatim in the description
```

Gemini gets an app's real store screenshots and its store description, and
returns callouts: a box on one screenshot, a short label, and a quote. The
server keeps a callout only if its box is on the screen (not a sliver, not the
status bar) and its quote is really in the description, matched after
normalizing dashes, bullets, whitespace and case. The pin then shows the
description's own words, not the model's copy of them, and the footer counts
what was dropped and why. A tour that does not ground enough pins gets one
corrective retry with the drop reasons, then fails rather than showing
ungrounded pins. Each model call stops after 45 seconds ("Gemini took too long
to answer").

**Reviewed tours, and carrying them over a release.** Every visitor is served
a reviewed tour from `agent-core/tours.snapshot.json` for free. I generate
those locally, read every callout, delete the wrong ones (counted in
`tour.dropped` under "removed in review"), and commit the file. Tours are keyed
by app id, version and a hash of the exact screenshot URLs, and an App Store
release changes the URLs even when the pictures are the same. So a reviewed
tour **carries** to the new key, with no model call, only when all three hold:

1. the release has the same number of screenshots;
2. every screenshot's image data is identical, in order (a hash of the JPEG
   with only its IPTC metadata and the Exif that cannot turn the picture left
   out; an Exif orientation, an XMP packet or Exif that does not parse is
   hashed with the image, so a rotated re-upload never carries, and a file
   that does not parse is hashed whole, so it can only fail to match);
3. every reviewed callout still passes the grounding check against today's
   description.

Anything else is not a carry, and the app offers only a live tour until I
review a new one. A carried tour keeps its reviewed pins and drop counts, and
its receipt says where it came from (`carriedFrom`); the footer reads
"reviewed snapshot · carried from vX, same screenshots". `node
scripts/tour-snapshot.mjs --carry` does this for the committed file, and the
server does it at request time too, so a release never strands a reviewed tour
(the first visitor's request fetches the screenshots to compare; a failed
fetch is retried at most once a minute). A reviewed or carried tour always
wins over a cached live run.

In the strip, apps without a reviewed tour carry a "live" mark, and the
starter chips only point at reviewed tours. Reviewed tours are edge-cached for
24 hours; an unreviewed live tour from an instance's cache for 10 minutes, and
its footer says "not reviewed". Live tours sit behind the per-IP rate limit
plus a ceiling of 20 per hour per instance; a slot is spent only when a tour
reaches its first model call, so a failed screenshot fetch or a visitor
switching apps costs nothing against it.

**iPad-only apps** (Salon Turns today) are toured on their iPad screenshots
when the listing names no iPhone, has fewer than 3 usable iPhone screenshots
and at least 3 iPad ones (`tourShots` in `tours.mjs`). They are fetched at
600x800 and shown in a 3:4 frame; the strip entry and the tour say
`device: 'ipad'` (iPhone tours carry no device field, so their keys and the
reviewed entries are unchanged), the status-bar cutoff is 30 on the 0-1000
grid instead of 60, and a tour never carries across a change of device.

Left out on purpose: Offside Eye, which replaced Soccer 2026 on the same
listing while Apple's lookup still returns the World Cup app's iPhone
screenshots (hidden until it returns the new ones), and Mac-only listings.

The snapshot workflow (from `ai-lab/`):

```bash
npm run tour:check                         # no key: lists apps whose reviewed tour is missing or stale, exit 1 if any
node scripts/tour-snapshot.mjs --carry     # no key, no model call: carries reviewed tours over releases
node scripts/tour-snapshot.mjs --only=<id>[,<id>]   # LOCAL, uses the key in .env.local: live tours for those apps only
# read every printed callout; delete wrong ones and count them in tour.dropped.reasons['removed in review']
npm run tour:check                         # must exit 0, then commit agent-core/tours.snapshot.json
```

A bare `node scripts/tour-snapshot.mjs` carries what it can and then makes
live tours for every app still without a reviewed one. No run replaces a
reviewed, current tour unless `--only=<id> --regenerate` names it, because a
new tour throws the review away. An unknown argument stops the script before
any network call, and so does a `tours.snapshot.json` that does not parse (a
merge-conflict marker, a trailing comma): every mode writes back what it
read, so it never starts from "empty" over the reviewed tours. Live runs
refuse to start in CI.

### Ran and Lied: reading code vs running it

```
Angular 22 UI (program, 2-4 choices, then three panels)
        │  GET /api/trap           { available: false } until a complete, reviewed capture is
        │                          committed; then opaque ids, programs and sorted choices
        │                          (no titles, no answers)
        │  GET /api/trap?id=<id>   one trap's reveal: the answer, Gemini's prediction and
        │                          reason, the sandbox's output, the explanation
        │                          (both edge-cached for a day; browsers revalidate every time)
        ▼
agent-core/traps.mjs   reads two committed files; never builds a model client
  · traps.source.json    the authored traps: program, title, beliefs, explanation
  · traps.snapshot.json  the recorded capture, stamped as reviewed
```

Each trap is a short Python program (at most 15 lines of 34 characters, no
imports) that runs without an error and prints something a reader might not
expect, plus the beliefs that make the wrong answers look right. The visitor
sees the program and two to four outputs, the real one among them in sorted
order, and picks one. Then three panels: what Gemini predicted from reading
the program alone, with its one-sentence reason and right or wrong; what
Gemini's code-execution sandbox printed when it ran the same program, shown
verbatim; and why it lies. A round is five traps, scored against Gemini's
predictions for the same five.

**Where the traps come from.** They were written for this lab, in the format
of [Stderr](https://apps.apple.com/us/app/stderr/id6812832108) (a program, the
output it really printed, and the belief behind the wrong answer). They are
not entries from the Stderr app, and the stage's footer says so. An agent
drafted them; I read and approve every program, belief and explanation before
anything is captured. There is no field for a real output in the source: it
only ever comes from a recorded run.

**How the capture works** (`scripts/trap-snapshot.mjs`, with the Gemini code
in `agent-core/trapcapture.mjs`, which nothing under `api/` imports). It runs
once, on my machine, with my key. One version probe asks the sandbox for its
Python version number (the "Python 3.11.x" label), then two separate calls
per trap:

1. **Predict**, with no tools: Gemini reads the program and returns the
   output it expects and why (`responseSchema` {stdout, why}, thinking LOW).
   It is one sample at the model's default temperature, and the receipt says
   so. It runs first, in its own request, so nothing about the run can reach it.
2. **Run**, with the code execution tool only. The code the sandbox ran must
   equal the authored program (only line endings and trailing whitespace at
   the end are folded); a model that fixes the bug, wraps the program or runs
   a second one is a failed capture. The outcome must be OK, and stdout is
   recorded exactly.

A trap is refused if its run printed nothing or printed one of the believed
wrong answers. Every call has a 60-second timeout, nothing is retried, and the
client is capped at the calls the run announced: 25 for the 12 traps (1 probe
+ 2 per trap), at most about 60K tokens. Every attempt, including failures and
the predictions they discarded, goes into the snapshot's capture log: a
prediction refused for its own shape (no JSON, a reason over 240 characters,
cut off) is logged with whatever Gemini answered. A capture refuses to run in
CI; the key-free modes (`--check`, `--review`, `--freeze`, `--reviewed`) run
anywhere. Every mode that writes (`--freeze`, `--reviewed`, a capture) stops
if either file does not parse or the snapshot has the wrong shape: starting
from an "empty" snapshot would replace the reviewed entries and the log.

**The gate.** The stage is all or nothing. `GET /api/trap` answers
`{ available: false }`, and the stage card does not exist on the page at all
(not even "Launching soon"), until every one of these holds:

1. `traps.source.json` is approved and still matches the content hash frozen
   into it (any edit to any trap, or to the provenance line, hides the stage
   until it is frozen again). Only `--freeze` writes that hash, so a
   hand-set `approved: true` is not an approval;
2. every trap has a captured entry for its current program, the right/wrong
   verdict holds when recomputed, and no belief equals the real output;
3. the snapshot holds no entries for traps that are no longer authored;
4. my review stamp matches a digest of the whole snapshot (any later capture,
   redo or hand edit voids it) and names the frozen wording I reviewed it
   against (a re-frozen title, belief or explanation voids it too: run
   `--review`, then `--reviewed`, 0 calls);
5. nothing in the snapshot names the preview fixture's model.

Once the committed files pass, the stage appears with that deploy, with no
code change. Titles stay out of the list because they give the answer away,
and trap ids are opaque for the same reason.

**Honesty rules.** Freeze the set before capturing. Publish whatever Gemini
scores: these are classic gotchas, so it may well predict most of them, and
the stage is about reading versus running, not about Gemini failing. Never
`--redo` a trap because of what Gemini predicted; `--redo=<id>` exists for a
broken capture, takes one trap at a time, and the log keeps the verdict it
replaced. CI re-runs every trap on Python 3.11 (the sandbox's version) and
compares each recorded sandbox output with that local run, but it checks
outputs only: the explanations are mine to check. Gemini writing and running
its own experiments is not part of this stage.

**Approving and capturing** (from `ai-lab/`; only the capture spends quota):

```bash
# 1. Read and edit agent-core/traps.source.json: every program, belief and explanation.
node scripts/trap-snapshot.mjs --freeze      # 0 calls: my approval. Lints the set, writes its hash to frozen, sets approved:true
node scripts/trap-snapshot.mjs               # LOCAL, key from .env.local: the capture, 25 calls, no retries
node scripts/trap-snapshot.mjs --review      # 0 calls: every prediction, run, choice and explanation, plus the log
TRAP_PYTHON=python3.11 npm run test:traps    # if Python 3.11 is installed (CI runs it either way)
node scripts/trap-snapshot.mjs --reviewed    # 0 calls: stamps this exact snapshot as reviewed
npm run trap:check                           # 0 calls: must exit 0
# 2. Commit agent-core/traps.source.json and agent-core/traps.snapshot.json together.
```

`--only=<id>[,<id>]` captures just those traps when they are missing or
stale. While `approved` is false the set can be edited and committed freely
(`frozen` stays null, and CI checks that it does). To change an approved set,
set `approved` back to false and `frozen` back to null, or run `--freeze`
again when the edit is final; either way the review stamp has to be renewed.
CI runs `npm run trap:check` as a required step, so an edit that would hide
the stage fails the run.

**Previewing the UI before any capture exists:** `npm run trap:preview` starts
the usual dev server with `/api/trap` answering from a fixture built in that
process's memory; run `npm start` alongside it and open
`http://localhost:4200/?stage=traps`. The fixture is never written anywhere,
so it cannot be committed or deployed: its run outputs come from your local
Python (`TRAP_PYTHON`, else `python3`), its "predictions" are placeholders,
and every receipt names the model "preview fixture". The gate refuses that
model name in anything read from disk, so even a fixture written to
`traps.snapshot.json` by mistake could not go live. It refuses to start in
CI, on Vercel or with `NODE_ENV=production`, and makes no model call.

## The front door

- **Who built it.** The header says "by John Doan · indie iOS & web
  developer", and the footer links my portfolio (johnvdoan.com), this source
  and my App Store developer page.
- **Receipts.** The Analyst shows its data date before the first question,
  the Analyst and the Concierge list their sources under each answer, and a
  finished Guess My App round ends on the app's card with New round (see
  Sources above).
- **What each stage shows.** Every stage card carries a small tag naming the
  Gemini technique on show. At 900 px and wider the cards sit in one row
  whatever their number; narrower, they show title and tag only; on a phone
  they scroll sideways in one row.
- **Share links.** The address bar always links to the open stage:
  `?stage=reviews`, `?stage=tour&app=<id>`, `?stage=traps` and so on (the
  default stage needs none). A stage can be gated with `ready()` in `app.ts`,
  which keeps its card off the page until the gate says yes; Ran and Lied uses
  it, and a `?stage=traps` link opens the stage as soon as it appears.
- **Errors.** The "add GEMINI_API_KEY to .env.local" banner shows only on
  localhost, 127.0.0.1 or [::1]. Anywhere else a visitor sees "The agents
  can't be reached right now." with a Retry button, and a failed answer gets
  its own Retry. Platform errors and lost connections get plain sentences,
  never raw JSON. Without credentials, `POST /api/agent`, `/api/mission` and
  `/api/tour` answer 503 with "The lab's agents are offline right now — try
  again later." and `code: "NO_KEY"`; which variable is missing goes to the
  server log, never to the page.
- **Links in answers** are tappable only for `https://apps.apple.com` app and
  developer pages, `johnvdoan.com` (and `www.`), the old `jdoan5.github.io`
  and `github.com/jdoan5`; each is parsed with `new URL()` and bound through
  `[href]`, never inserted as HTML.
- **Accessibility.** Stage cards, Mission chips and Ran and Lied's choices
  are real buttons with `aria-pressed`; each finished answer or result is
  announced once (one status region in the chats, with one sentence for its
  sources or the round's result; focus on the result heading in Ran and
  Lied); Sources is a native `<details>`; right and wrong are spelled out in
  Mission Maker and Ran and Lied, and a stale date in words, not shown by
  colour alone; Ran and Lied's buttons and the Sources and result-card
  controls are at least 44 px tall; the page declares `color-scheme: dark`;
  and `prefers-reduced-motion` stops the animations.

## Run locally

```bash
npm install
cp .env.example .env.local     # paste your Gemini API key (aistudio.google.com/apikey)
npm run dev                    # agent API on :8787 + Angular on :4200 (proxied)
```

No key yet? The UI still runs, and
`curl -H 'content-type: application/json' -d '{"selftest":true}' localhost:8787/api/agent`
exercises the live iTunes tools and the Review Radar snapshot without Gemini.
`curl 'localhost:8787/api/agent?radar=1'` gives the snapshot's date and age,
`curl localhost:8787/api/tour` lists the Screenshot Tour strip without Gemini
too, and `curl localhost:8787/api/trap` answers `{"available":false}` until the
Ran and Lied capture is committed (`npm run trap:preview` shows the stage with
a fixture, as described above).

## Tests and CI

None of the suites call Gemini or need a key: they drive scripted stand-ins
for the model, and the live checks only GET public URLs (iTunes, App Store
feeds, mzstatic screenshots, the Review Radar snapshot on GitHub).

```bash
npm run test:offline   # no network: API guards, agent loop and sources, missions, radar, tour, trap and Catalog Watch logic, receipts, New round
npm run test:game      # the Guess My App leak audit over the live catalog
npm run test:live      # live checks (GET only): catalog, review feeds, snapshot, screenshots
npm run test:server    # all three; each runs even if an earlier one failed, and it fails if any did
npm run test:traps     # Ran and Lied alone; with TRAP_PYTHON=<python> it also runs every trap
npx tsc --noEmit -p tsconfig.app.json
npx ng build --configuration production
```

`.github/workflows/ai-lab-tests.yml` runs on every push and pull request that
touches `ai-lab/`, and every Monday, because half of what can break the lab
(the catalog, Apple's feeds, the snapshot) never shows up in a diff. One step
per kind of check, and every step runs even when an earlier one failed
(except after a failed install), so a red run names every failing step: the
offline suites (with Python 3.11 from `actions/setup-python` as
`TRAP_PYTHON`), the leak audit, the live checks, the typecheck, the production
build, `npm run trap:check` (the Ran and Lied gate), and a report-only
`npm run tour:check`. The tour check reads the live catalog, so each new
release turns it red until that app's tour is reviewed: a to-do rather than a
code failure, which is why it doesn't fail the run.

## Catalog Watch

I ship a new iOS app every week or two, and in November 2026 the lab fell five
weeks behind the catalog with nothing saying so. `npm run catalog:watch`
compares the live catalog with everything written by hand about it, with no
key and GET requests only (`agent-core/catalog-watch.mjs`):

- **Notes:** every listed app has an appNote in `agent-core/tools.mjs`, and
  every appNote's app is still listed.
- **Description stamps:** `agent-core/catalog-watch.json` records, per app,
  the version and a hash of the description its appNote was checked against.
  A new hash means "re-read this note against the new description".
- **Platform claims** the listing can settle: an iPad-only app whose note
  doesn't say so, a note calling an iOS app a Mac app, or a Mac-only app
  whose note puts it on iPhone or iPad.
- **Screenshot Tour:** every app left out has a known reason (hidden, or not
  an iOS app); every toured app (iPad-only ones included) and every starter
  chip has a reviewed tour for its current screenshots, and each one that
  doesn't says whether `--carry` fixes it (no model call) or it needs a live
  `--only=<id>` run.
- **Guess My App:** every title word the game reads as a name is in
  `GENERIC_WORDS` or `NAME_WORDS` (`agent-core/game.mjs`), so a new app's
  title gets a decision.
- **Review Radar:** a published snapshot 3 or more days old means the
  Databricks workspace is asleep: sign in, run review-radar-daily, then the
  gold-snapshot workflow. A fresh snapshot whose newest review is 4 or more
  days older than the export means only the job stopped: the refresh goes on
  exporting the same reviews under a new date, as it did on Dec 29, 2026.
- **Deploys:** each backend's `GET /api/agent` says which commit it runs (see
  Deploy), and GitHub's compare API says which files changed on main since.
  Only files that backend serves count (`agent-core/catalog-deploys.mjs`).
  For Vercel that is anything under `ai-lab/`: it deploys every push, so a lag
  is a failed or skipped build (a lag only on commits under 30 minutes old is
  a build in progress, listed as expected). For Cloud Run it is the image:
  `server.mjs`, `package.json`, `package-lock.json`, `Dockerfile`,
  `.dockerignore`, and `agent-core/` and `api/` less the tests and the
  modules `server.mjs` never loads (Catalog Watch itself and the Ran and Lied
  capture, `NOT_SERVED` there, which a test checks against the import graph).
  A Review Radar snapshot, a Hangman fix or, for Cloud Run, the front end is
  not drift. A backend that reports no commit (built before this check, or
  from a plain directory upload) or a commit GitHub does not know is drift,
  and the fix is the redeploy below; one that does not answer (15 seconds,
  then once more, for a Cloud Run cold start) is a check that could not run.

It exits 0 when clean, 1 with drift, and 2 when a check could not run (an
outage is never read as drift or as clean); `--json` prints the same report
as JSON. After re-reading an app's note against its listing, record that:

```bash
npm run catalog:watch -- --stamp 6818628510[,<id>]   # those apps (only the catalog lookup)
npm run catalog:watch -- --stamp-all                 # every app with an appNote
```

A stamp is all or nothing: an id not in the catalog, or an app without an
appNote yet, writes nothing and exits 2.

`.github/workflows/catalog-watch.yml` runs it daily at 15:00 UTC (after the
gold snapshot) with `--sync-issue`, keeping one issue labelled `catalog-watch`
in step: opened on drift, its checklist rewritten only when it changes (no
comments), closed with one comment once clean, and left alone when a check
could not run. The checklist names each app (or deploy), its id (or commit)
and the command or file that fixes it, and never quotes listing text. The
run is green whenever the issue was synced, drift or not.
`--sync-issue --dry-run` makes GET calls only and prints the writes it would
make. GitHub turns off scheduled workflows in a public repo after 60 days
without a commit, so a quiet stretch needs a commit or a re-enable from the
Actions tab.

## Deploy

**Vercel:** a standard Angular deploy plus one env var: set `GEMINI_API_KEY`
in the project settings (and `GAME_SECRET`, see above). Each file in `api/`
becomes a serverless function. A live tour can take two 45-second model calls
plus the screenshot fetches, and `vercel.json` sets no `maxDuration`, so check
that the function duration limit allows about 100 seconds. Before a deploy that
changes a stage's data, `npm run tour:check` and, once Ran and Lied is meant
to be live, `npm run trap:check` should pass. Its commit comes from
`VERCEL_GIT_COMMIT_SHA`, which Vercel sets while "Automatically expose System
Environment Variables" is on in the project settings (the default).

**Cloud Run:** the `Dockerfile` packages the same `agent-core/` and `api/`
behind `server.mjs`. It picks up these changes, `/api/trap` included, only
when the image is rebuilt, and no push rebuilds it. Build it from a clean
`git archive` export of main, never from a working tree. Once main is pushed,
paste the block below whole, with `vN` replaced by the next image tag. `$B` is
the build (committed files only); `$T` is a second export for the tests, so
nothing they leave behind is uploaded. `$R` is the image path the service runs
now, minus its tag, read with `gcloud` so the project id stays out of this
public repo. Every line but the last ends in `&&`,
so a step that fails, a failing `npm run test:server` above all, stops it
before anything is built or deployed. The block has no comments, since zsh, the macOS shell,
runs a pasted `#` line as a command unless `interactivecomments` is set. The
last line should show main's commit and `"commitSource": "image"`.

```bash
cd "$(git rev-parse --show-toplevel)" && git fetch origin &&
B=$(mktemp -d) && T=$(mktemp -d) &&
git archive origin/main ai-lab | tar -x -C "$B" &&
git archive origin/main ai-lab | tar -x -C "$T" &&
(cd "$T/ai-lab" && npm ci && npm run test:server) &&
R=$(gcloud run services describe ai-lab-agent --region us-central1 --format='value(spec.template.spec.containers[0].image)') && R=${R%:*} &&
gcloud builds submit "$B/ai-lab" --tag "$R:vN" &&
gcloud run deploy ai-lab-agent --image "$R:vN" --region us-central1 &&
curl -s https://ai-lab-agent-ihnb3flw5a-uc.a.run.app/api/agent
```

**Which commit is live.** `GET /api/agent` answers `{ ok, hasKey, auth,
commit, commitSource }`, where `commit` is the full commit id or `null` when
unknown (`agent-core/version.mjs`). On Vercel it is `VERCEL_GIT_COMMIT_SHA`
(`"vercel"`). The image has no git, so it reads `agent-core/build-info.json`
(`"image"`), which is committed as
`{"commit": "$Format:%H$", "committedAt": "$Format:%cI$"}`. The repo-root
`.gitattributes` marks that file `export-subst`, so `git archive` writes the
archived commit and its date into the export, while a checkout keeps the
placeholders, which read as unknown. That is why the Cloud Run build must
keep using `git archive`: an image built from a plain directory upload
(`gcloud builds submit ai-lab` in a checkout) reports no commit, and Catalog
Watch lists it until the next proper redeploy. It would also ship uncommitted
edits. `gcloud meta list-files-for-upload "$B/ai-lab"` lists what goes up,
`agent-core/build-info.json` included. Catalog Watch compares both backends'
commits with main every day (see Catalog Watch).
