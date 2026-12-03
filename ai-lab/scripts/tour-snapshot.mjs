// Keep the Screenshot Tour snapshot current: agent-core/tours.snapshot.json
// holds the reviewed tour every visitor is served for free, until the app's
// next release changes its tourKey.
//
//   node scripts/tour-snapshot.mjs --check        which apps lack a reviewed tour
//   node scripts/tour-snapshot.mjs --carry        move reviewed tours onto new
//                                                 keys when a release left their
//                                                 screenshots and quotes unchanged
//   node scripts/tour-snapshot.mjs                carry what it can, then a live
//                                                 tour for every app still without
//                                                 a reviewed one
//   node scripts/tour-snapshot.mjs --only=6801322941[,6836062485]
//                                                 the same, for those apps only
//   node scripts/tour-snapshot.mjs --only=6801322941 --regenerate
//                                                 replace a tour that is reviewed
//                                                 and current
//
// No run touches a reviewed, current tour unless --regenerate names it with
// --only: a new tour throws the review away (John removed 14 callouts that
// had passed the automatic check, across 9 of the first 15 tours).
//
// --check and --carry are key-free: neither reads .env.local nor builds a
// model client. --check reads the catalog and the committed file and exits 1
// while any visible app lacks a reviewed tour for its current screenshots.
// --carry also fetches screenshots from mzstatic (GET) to compare image data
// (carryForward in tours.mjs), and writes only tours it could carry.
//
// Live tours are LOCAL ONLY. They spend real Gemini quota (about 5K prompt
// tokens per app, twice when a tour needs its retry; each call stops after
// MODEL_TIMEOUT_MS) on the key in .env.local, so they refuse to run in CI.
//
// Every mode stops first if the committed file does not parse or is not an
// object (a merge-conflict marker, a trailing comma): --carry and live runs
// rewrite the whole file from what they read, so starting from "empty"
// would delete every reviewed tour. A missing file is just a first run.

import { writeFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  generateTour, listTourApps, tourApp, carryForward, fetchShot, imageDigest, readSnapshotFile, SNAPSHOT_FILE,
} from '../agent-core/tours.mjs';
import { hasCredentials } from '../agent-core/client.mjs';
import { useFreshLookups } from '../agent-core/tools.mjs';

// Key tours to the listing Apple has now: a stale edge copy would file a new
// tour under the version before, which the site and Catalog Watch reject.
useFreshLookups();

// Between live tours, so several image calls are spread out instead of
// landing in one burst on a free-tier per-minute quota. Sequential for the
// same reason. This process has the instance ceiling too
// (LIVE_TOURS_PER_HOUR): live tours past it fail with LIVE_CEILING, and a
// rerun an hour later picks up where it stopped.
const PAUSE_MS = 20_000;

const USAGE = 'usage: node scripts/tour-snapshot.mjs [--check | --carry | --only=<id>[,<id>] [--regenerate]]';

/** The committed file ({} when there is none yet), or null after printing
 *  why it can't be used. Read before anything else, so a broken file stops
 *  the run before any fetch or model call. */
function readSnapshot() {
  const { data, error } = readSnapshotFile();
  if (!error) return data;
  console.error(`${error}.\nNothing done: fix the file first (git diff shows what changed). Carrying or regenerating from`
    + ' an unreadable file would rewrite it without the reviewed tours.');
  return null;
}

/** Write the file atomically, entries in catalog order so it diffs cleanly
 *  against the last one. Entries for apps that left the strip are kept. */
function save(apps, out) {
  const ordered = {};
  for (const a of apps) if (Object.hasOwn(out, String(a.appId))) ordered[a.appId] = out[a.appId];
  for (const [id, entry] of Object.entries(out)) if (!Object.hasOwn(ordered, id)) ordered[id] = entry;
  const tmp = fileURLToPath(new URL('./tours.snapshot.json.tmp', SNAPSHOT_FILE));
  writeFileSync(tmp, `${JSON.stringify(ordered, null, 2)}\n`);
  renameSync(tmp, SNAPSHOT_FILE);
}

const entryOf = (data, appId) => (Object.hasOwn(data, String(appId)) ? data[appId] : null);

/** The apps --only names, or every visible app; null after printing why
 *  when --only is malformed or names an app the tour doesn't show. */
function pick(apps, only) {
  if (only === null) return apps;
  const targets = apps.filter((a) => only.includes(a.appId));
  const unknown = only.filter((id) => !targets.some((a) => a.appId === id));
  if (unknown.length) {
    console.error(`not in the tour (hidden, not John's, or too few screenshots): ${unknown.join(', ')}`);
    return null;
  }
  return targets;
}

/** --only=<id>[,<id>] as App Store ids; null without it, false (after
 *  printing why) when it is malformed. */
function parseOnly(args) {
  const arg = args.find((a) => a.startsWith('--only='));
  if (!arg) return null;
  const ids = arg.slice('--only='.length).split(',').map((s) => (/^\d{1,16}$/.test(s.trim()) ? Number(s.trim()) : NaN));
  if (!ids.length || !ids.every(Number.isSafeInteger)) {
    console.error(`--only needs numeric App Store ids, comma-separated, got "${arg.slice('--only='.length)}"`);
    return false;
  }
  return [...new Set(ids)];
}

/** Key-free report: one line per visible app, exit code 1 unless all pass. */
async function check() {
  const data = readSnapshot();
  if (!data) return 1;
  const apps = await listTourApps();
  let short = 0;
  for (const a of apps) {
    const entry = entryOf(data, a.appId);
    const drawnOn = entry?.tour?.tourKey;
    // listTourApps already applies the server's own test (right app, current
    // key, tour shape), so "ok" here means visitors really get this tour.
    const status = a.hasSnapshot ? 'ok     ' : !entry ? 'MISSING' : drawnOn !== a.tourKey ? 'STALE  ' : 'INVALID';
    if (!a.hasSnapshot) short++;
    const note = status === 'STALE  ' ? ` (drawn on ${drawnOn ?? 'no key'})` : '';
    console.log(`${status} ${a.name} · ${a.tourKey}${note}`);
  }
  const visible = new Set(apps.map((a) => String(a.appId)));
  const extra = Object.keys(data).filter((id) => !visible.has(id));
  if (extra.length) console.log(`unused entries (hidden or gone; delete them by hand if they are not coming back): ${extra.join(', ')}`);
  console.log(short
    ? `\n${short} of ${apps.length} visible apps have no reviewed tour: they offer only "Watch it live".`
      + '\nRun node scripts/tour-snapshot.mjs --carry (key-free) for STALE ones, then, locally,'
      + '\nnode scripts/tour-snapshot.mjs --only=<id> for what is left. Review every callout, then commit'
      + '\nagent-core/tours.snapshot.json.'
    : `\nAll ${apps.length} visible apps have a reviewed tour for their current screenshots.`);
  return short ? 1 : 0;
}

/** Key-free: carry every target app's reviewed tour onto its current key
 *  when carryForward allows it, and record shotDigests on current entries
 *  written before they existed (so the next release is checked without the
 *  old URLs). Never builds a model client. Exit code 1 while any target
 *  still lacks a reviewed tour for its current screenshots. */
async function carry(only) {
  const out = readSnapshot();
  if (!out) return 1;
  const apps = await listTourApps();
  const targets = pick(apps, only);
  if (!targets) return 1;
  let carried = 0;
  let digested = 0;
  const left = [];
  for (const a of targets) {
    const app = await tourApp(a.appId);
    const entry = entryOf(out, a.appId);
    try {
      if (a.hasSnapshot) {
        const digests = entry.tour.shotDigests;
        if (Array.isArray(digests) && digests.length === app.shots.length) {
          console.log(`current   ${a.name} v${a.version}`);
          continue;
        }
        // The same URLs the reviewed tour was drawn on: mzstatic gives each
        // upload its own URL, so these are the bytes the model saw.
        const shotDigests = (await Promise.all(app.shots.map((url) => fetchShot(url)))).map(imageDigest);
        const { callouts, dropped, ...head } = entry.tour;
        out[a.appId] = { ...entry, tour: { ...head, shotDigests, callouts, dropped } };
        digested++;
        console.log(`current   ${a.name} v${a.version} · shotDigests recorded`);
        continue;
      }
      const { entry: next, reason } = await carryForward(app);
      if (!next) {
        left.push(a.name);
        console.log(`live only ${a.name} v${a.version} · ${reason}`);
        continue;
      }
      out[a.appId] = next;
      carried++;
      console.log(`carried   ${a.name} v${next.receipt.carriedFrom.version} -> v${a.version}`
        + ` · ${next.tour.callouts.length} reviewed callouts · ${next.tour.tourKey}`);
    } catch (err) {
      left.push(a.name);
      console.log(`FAILED    ${a.name} · ${err?.message ?? err}`);
    }
  }
  if (carried || digested) save(apps, out);
  console.log(`\n${carried} reviewed tour(s) carried to their current keys, ${digested} current one(s) given shotDigests.`
    + (carried || digested ? ' git diff should show only keys, versions, shot URLs, shotDigests and receipt.carriedFrom.' : ''));
  if (left.length) console.log(`Still without a reviewed tour: ${left.join(', ')}. Each needs a live run (--only=<id>) and a review.`);
  return left.length ? 1 : 0;
}

/** Every target app without a reviewed, current tour: carried when it can
 *  be (no model call), else a live tour, saved after each app. A reviewed,
 *  current tour is kept unless `regenerate` (which needs --only). Exit code 1
 *  when any app failed (its previous entry, if any, is kept). */
async function generate(only, regenerate) {
  if (process.env.CI) {
    console.error('tour-snapshot is local only: it spends Gemini quota. Not running in CI (--check and --carry are key-free).');
    return 1;
  }
  const out = readSnapshot();
  if (!out) return 1;
  try {
    process.loadEnvFile(fileURLToPath(new URL('../.env.local', import.meta.url)));
  } catch {
    /* no .env.local: the credential check below says what is missing */
  }
  if (!hasCredentials()) {
    console.error('No Gemini credentials: set GEMINI_API_KEY (or GEMINI_AUTH=adc) in .env.local.');
    return 1;
  }

  const apps = await listTourApps();
  const targets = pick(apps, only);
  if (!targets) return 1;
  const failed = [];
  let written = 0;
  let live = 0;

  for (const [i, a] of targets.entries()) {
    const app = await tourApp(a.appId);
    // An iPad-only app is toured on its iPad screenshots (tourShots).
    console.log(`\n[${i + 1}/${targets.length}] ${app.name} (${app.appId}) v${app.version} · ${app.tourKey}`
      + (app.device === 'ipad' ? ' · iPad screenshots' : ''));
    if (a.hasSnapshot && !regenerate) {
      console.log(`  kept: reviewed for these screenshots (--only=${app.appId} --regenerate replaces it and its review)`);
      continue;
    }
    if (!a.hasSnapshot) {
      try {
        const { entry, reason } = await carryForward(app);
        if (entry) {
          out[app.appId] = entry;
          save(apps, out);
          written++;
          console.log(`  carried from v${entry.receipt.carriedFrom.version}: ${entry.tour.callouts.length} reviewed callouts, no model call`);
          continue;
        }
        console.log(`  no carry: ${reason}`);
      } catch (err) {
        // The live run would fetch the same screenshots, so don't spend a
        // ceiling slot finding that out.
        failed.push(app.name);
        console.log(`  FAILED: carry check: ${err?.message ?? err}`);
        continue;
      }
    }

    if (live++ > 0) await new Promise((r) => setTimeout(r, PAUSE_MS));
    try {
      const { tour, receipt } = await generateTour({ appId: app.appId, fresh: true }, undefined, (e) => {
        if (e.type === 'tool-end') console.log(`  ${e.tool.padEnd(17)} ${e.summary}`);
      });
      out[app.appId] = { tour, receipt };
      save(apps, out);   // after every app, so a failure later keeps this one
      written++;
      const reasons = Object.entries(tour.dropped.reasons).map(([r, c]) => `${c} ${r}`).join(', ');
      console.log(`  kept ${tour.callouts.length} · dropped ${tour.dropped.count}${reasons ? ` (${reasons})` : ''}`
        + ` · ${receipt.attempts} attempt${receipt.attempts === 1 ? '' : 's'} · ${(receipt.ms / 1000).toFixed(1)} s`
        + ` · ${receipt.promptTokenCount.toLocaleString('en-US')} prompt tokens`);
      // Everything a reviewer needs to judge the tour before committing it.
      for (const c of tour.callouts) {
        console.log(`    shot ${c.shot + 1} [${c.box_2d.join(',')}] ${c.label} — "${c.quote}"`);
      }
    } catch (err) {
      failed.push(app.name);
      console.log(`  FAILED: ${err?.code ?? ''} ${err?.message ?? err}`);
    }
  }

  console.log(`\n${written} of ${targets.length} written to ${fileURLToPath(SNAPSHOT_FILE)} (${live} live).`);
  if (failed.length) console.log(`Failed (previous entry kept, if any): ${failed.join(', ')}`);
  if (live) {
    console.log('Review every live callout above. Delete a wrong one from tour.callouts and count it in'
      + ' tour.dropped (count, and reasons["removed in review"]), then commit agent-core/tours.snapshot.json.');
  }
  return failed.length ? 1 : 0;
}

/** The mode the arguments ask for. Anything unrecognised stops here: a
 *  mistyped --carry must not fall through to a live run. */
async function main(args) {
  const known = /^--(?:check|carry|regenerate|only=.*)$/;
  const unknown = args.filter((a) => !known.test(a));
  if (unknown.length) {
    console.error(`unknown argument(s): ${unknown.join(' ')}\n${USAGE}`);
    return 1;
  }
  if (args.includes('--check')) {
    if (args.length > 1) {
      console.error(`--check takes no other options\n${USAGE}`);
      return 1;
    }
    return check();
  }
  const only = parseOnly(args);
  if (only === false) return 1;
  const regenerate = args.includes('--regenerate');
  if (regenerate && (only === null || args.includes('--carry'))) {
    console.error(`--regenerate replaces reviewed tours one by one: it needs --only=<id>, and no --carry\n${USAGE}`);
    return 1;
  }
  return args.includes('--carry') ? carry(only) : generate(only, regenerate);
}

// exitCode, not process.exit(): stdout to a pipe is asynchronous on macOS,
// and exit() can cut the report short.
process.exitCode = await main(process.argv.slice(2));
