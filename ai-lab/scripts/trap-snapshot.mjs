// Capture the Ran and Lied snapshot: for each authored trap in
// agent-core/traps.source.json, Gemini's prediction (no tools) and Gemini's
// code-execution run, written to agent-core/traps.snapshot.json for John to
// review and commit. Visitors are then served that file for free. The traps
// were written for this lab, in the format of Stderr; they are not Stderr's
// entries.
//
//   node scripts/trap-snapshot.mjs --freeze      0 calls. John's approval of the
//                                                wording: lints the set, records
//                                                its content hash, approves it
//   node scripts/trap-snapshot.mjs               capture every MISSING or STALE trap
//   node scripts/trap-snapshot.mjs --only=a,b    capture just these (MISSING or STALE)
//   node scripts/trap-snapshot.mjs --redo=<id>   capture one trap again; the log
//                                                keeps the verdict it replaced
//   node scripts/trap-snapshot.mjs --review      0 calls: print every entry
//   node scripts/trap-snapshot.mjs --reviewed    0 calls: stamp this exact
//                                                snapshot as reviewed by John
//   node scripts/trap-snapshot.mjs --check       0 calls: exit 0 only when
//                                                visitors see the stage
//
// The stage appears on its own once the committed files pass --check: an
// approved set that still matches its frozen hash, a current entry for every
// trap, and John's review stamp on that exact snapshot and wording.
//
// Every mode that writes (--freeze, --reviewed, a capture) refuses while
// either file does not parse or the snapshot has the wrong shape: starting
// from an "empty" snapshot would replace every reviewed entry and the
// capture log. A missing snapshot is just a first run.
//
// Capturing is LOCAL ONLY and spends Gemini quota: one sandbox version probe
// per run, then two text-only calls per trap (25 calls for the 12, at most
// about 60K tokens). It refuses to run in CI. Nothing is retried, and a
// current entry is never replaced without --redo, so a prediction is not
// quietly re-rolled until Gemini gets it right. Freeze the set before the
// capture and publish whatever Gemini scores.

import { fileURLToPath } from 'node:url';
import { SNAPSHOT_FILE, SOURCE_FILE, evaluate, sourceProblems } from '../agent-core/traps.mjs';
import {
  MODEL, budgeted, captureTrap, probeSandbox, preflight, readCaptureFiles, startRun, recordResult, ordered,
  freezeSource, markReviewed, reviewBlock, reviewText, parseArgs, writeJson,
} from '../agent-core/trapcapture.mjs';
import { hasCredentials, makeGenAI } from '../agent-core/client.mjs';

// Between traps, so 24 calls do not land in one burst on a free-tier
// per-minute quota.
const PAUSE_MS = 5_000;

/** Both files, or null after printing why a mode that writes must not run. */
function readForWrite() {
  const files = readCaptureFiles();
  if (!files.problems.length) return files;
  console.error(`Nothing written: ${files.problems.join('; ')}.\nFix the file first (git diff shows what changed).`);
  return null;
}

/** Key-free gate report: exit code 0 only when visitors see the stage. */
function check() {
  const { source, snapshot, problems } = readCaptureFiles();
  for (const p of problems) console.log(`UNREADABLE ${p}`);
  const ev = evaluate(source, snapshot);
  const src = sourceProblems(source);
  console.log(`source   ${src.length ? 'NOT READY' : 'ok'} · ${source?.traps?.length ?? 0} traps · frozen ${source?.frozen ?? 'never'}`);
  for (const p of src) console.log(`         ${p}`);
  for (const r of ev.rows) console.log(`${r.status.padEnd(8)} ${r.trap?.id ?? '?'}${r.reason ? ` · ${r.reason}` : ''}`);
  if (ev.extra.length) console.log(`unused entries (no longer authored): ${ev.extra.join(', ')}`);
  console.log(`review   ${ev.review ?? 'ok'}`);
  console.log(ev.available
    ? `\nVisitors see the stage: all ${ev.rows.length} traps are captured, current and reviewed.`
    : `\nThe stage is hidden from visitors (${ev.problems.length} problem${ev.problems.length === 1 ? '' : 's'} above).`);
  return ev.available && !problems.length ? 0 : 1;
}

function review() {
  const { source, snapshot, problems } = readCaptureFiles();
  for (const p of problems) console.log(`UNREADABLE ${p}\n`);
  console.log(reviewText(source, snapshot).join('\n'));
  return problems.length ? 1 : 0;
}

/** John's approval of the wording. 0 calls. */
function freeze() {
  const files = readForWrite();
  if (!files) return 1;
  const { source, snapshot } = files;
  let frozen;
  try {
    frozen = freezeSource(source);
  } catch (err) {
    console.error(`Not frozen:\n${err.message}`);
    return 1;
  }
  writeJson(SOURCE_FILE, frozen);
  for (const [i, t] of frozen.traps.entries()) console.log(`${String(i + 1).padStart(2)}. ${t.id} · ${JSON.stringify(t.title)} · ${t.beliefs.length} belief${t.beliefs.length === 1 ? '' : 's'}`);
  console.log(`\nFrozen and approved ${frozen.traps.length} traps: ${frozen.frozen}`);
  console.log(`Provenance shown to visitors: ${JSON.stringify(frozen.provenance)}`);
  const stale = evaluate(frozen, snapshot).rows.filter((r) => r.status !== 'ok' && r.entry !== undefined);
  if (stale.length) console.log(`Entries that no longer fit the set: ${stale.map((r) => `${r.trap.id} (${r.status})`).join(', ')}`);
  const stamp = snapshot?.meta?.reviewed;
  if (stamp && stamp.frozen !== frozen.frozen) {
    console.log('The review stamp was for other wording: read --review again, then run --reviewed (0 calls).');
  }
  return 0;
}

/** John's review stamp on the snapshot. 0 calls. */
function reviewed() {
  const files = readForWrite();
  if (!files) return 1;
  const { source, snapshot } = files;
  let stamped;
  try {
    stamped = markReviewed(source, snapshot);
  } catch (err) {
    console.error(`Not stamped: the snapshot is not complete and servable yet:\n${err.message}`);
    return 1;
  }
  writeJson(SNAPSHOT_FILE, stamped);
  console.log(`Stamped as reviewed: ${stamped.meta.reviewed.digest}`);
  console.log('Commit agent-core/traps.source.json and agent-core/traps.snapshot.json; the stage appears with that deploy.');
  return 0;
}

/** Capture the planned traps, saving after each one so a failure later
 *  keeps the ones before it, and logging every attempt. */
async function capture({ only, redo }) {
  if (process.env.CI) {
    console.error('trap-snapshot is local only: it spends Gemini quota. Not running in CI.');
    return 1;
  }
  // Before the key is read or a client exists: a refusal costs no call.
  const files = readCaptureFiles();
  const { plan, error } = preflight(files, { only, redo });
  if (error) {
    console.error(error);
    return 1;
  }
  const { source, snapshot } = files;
  if (!plan.targets.length) {
    console.log('Nothing to capture: every trap has a current entry. (--redo=<id> captures one again; the log records it.)');
    return 0;
  }
  // The same key the tour script reads: .env.local next to package.json.
  try {
    process.loadEnvFile(fileURLToPath(new URL('../.env.local', import.meta.url)));
  } catch {
    /* no .env.local: the credential check below says what is missing */
  }
  if (!hasCredentials()) {
    console.error('No Gemini credentials: set GEMINI_API_KEY (or GEMINI_AUTH=adc) in .env.local.');
    return 1;
  }

  const n = plan.targets.length;
  const max = 1 + 2 * n;
  console.log(`${plan.mode}: ${n} trap${n === 1 ? '' : 's'} with ${MODEL}, at most ${max} calls (1 version probe + 2 per trap), no retries.`);
  const client = budgeted(makeGenAI(), max);
  let probe;
  try {
    probe = await probeSandbox(client);
  } catch (err) {
    // No prediction was made, so there is nothing to log; the files stay as they were.
    console.error(`The sandbox version probe failed, nothing captured: ${err?.reason ?? err?.message ?? err}`);
    return 1;
  }
  console.log(`sandbox: Python ${probe.python} · ${probe.receipt.modelVersion ?? `${MODEL} (version not reported)`}`);

  const { out, record } = startRun(snapshot, { mode: plan.mode, targets: plan.targets, source, at: new Date().toISOString() });
  record.python = probe.python;
  record.modelVersion = probe.receipt.modelVersion;
  Object.assign(out.meta, { modelVersion: probe.receipt.modelVersion, sandbox: { python: probe.python }, capturedAt: record.at });
  const save = () => writeJson(SNAPSHOT_FILE, ordered(out, source));

  const failed = [];
  for (const [i, t] of plan.targets.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, PAUSE_MS));
    try {
      const entry = await captureTrap(client, t, { sandbox: probe.python });
      recordResult(out, record, t, { entry });
      save();
      console.log(`\n${reviewBlock(t, out.traps[t.id], i + 1, n).join('\n')}`);
    } catch (err) {
      recordResult(out, record, t, { err });
      save();
      failed.push(t.id);
      console.log(`\n[${i + 1}/${n}] ${t.id}: FAILED at ${err?.stage ?? '?'}: ${err?.reason ?? err?.message ?? err}`);
      if (err?.prediction) console.log(`  discarded prediction (kept in the log): ${JSON.stringify(err.prediction.stdout)}`);
      else if (err?.raw) console.log(`  discarded answer (kept in the log): ${JSON.stringify(err.raw)}`);
      if (err?.code === 'BUDGET') break;
    }
  }

  const ev = evaluate(source, ordered(out, source));
  const done = ev.rows.filter((r) => r.status === 'ok');
  const right = done.filter((r) => r.entry.prediction.matches).length;
  const mine = record.results.filter((x) => x.ok).map((x) => out.traps[x.id]);
  const tokens = (k) => mine.reduce((sum, e) => sum + (e.prediction.receipt[k] ?? 0) + (e.run.receipt[k] ?? 0), probe.receipt[k] ?? 0);
  console.log(`\n${'-'.repeat(72)}`);
  console.log(`This run: ${mine.length} of ${n} captured · ${client.used} of ${max} calls · tokens: ${tokens('promptTokenCount')} prompt,`
    + ` ${tokens('thoughtsTokenCount')} thinking, ${tokens('candidatesTokenCount')} output, ${tokens('toolUsePromptTokenCount')} tool`);
  if (failed.length) console.log(`Failed (previous entry kept, if any; every attempt is in the log): ${failed.join(', ')}`);
  console.log(`Gemini predicted ${right} of ${done.length} captured traps by reading alone (${ev.rows.length} authored).`);
  console.log([
    '',
    'Next, before anything is committed:',
    '  1. Read every entry: node scripts/trap-snapshot.mjs --review (every "why", every explanation against the real output).',
    '  2. With Python 3.11 installed: TRAP_PYTHON=python3.11 node --test agent-core/traps.test.mjs (re-runs each program).',
    '  3. Do not --redo a trap because of what Gemini predicted: the stage publishes whatever it scored.',
    '  4. node scripts/trap-snapshot.mjs --reviewed, then node scripts/trap-snapshot.mjs --check (exit 0),',
    '     then commit agent-core/traps.source.json and agent-core/traps.snapshot.json.',
  ].join('\n'));
  return failed.length ? 1 : 0;
}

const opts = parseArgs(process.argv.slice(2));
const run = { check, review, freeze, reviewed, capture };
if (opts.error) {
  console.error(`${opts.error}\nUsage: node scripts/trap-snapshot.mjs [--check | --review | --freeze | --reviewed | --only=<id,...> | --redo=<id>]`);
}
// exitCode, not process.exit(): stdout to a pipe is asynchronous on macOS,
// and exit() can cut the report short.
process.exitCode = opts.error ? 1 : await run[opts.mode](opts);
