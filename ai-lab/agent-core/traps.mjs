// Ran and Lied: short Python programs that run, exit 0 and print something
// the reader did not expect. The traps were written for this lab, in the
// format of John's Stderr app (a program, the output it really printed, and
// the belief that makes the wrong answer look right). They are not Stderr's
// entries. Every visitor is served a reviewed snapshot: Gemini's prediction
// (it only read the program, with no tools) and Gemini's code-execution run
// of the same program, both captured once, offline, by
// scripts/trap-snapshot.mjs.
//
// This module never builds a model client and never runs code: it reads two
// committed JSON files. The capture code lives in trapcapture.mjs, which
// nothing under api/ imports.
//
// The stage is all or nothing. It is available only when
//   1. traps.source.json is approved and still matches its frozen hash,
//   2. every authored trap has a captured entry for its current program
//      that passes entryProblem() (verdict recomputed, no belief equal to
//      the real output),
//   3. the snapshot has no entry for a trap that is no longer authored,
//   4. John has stamped that exact snapshot as reviewed, against the
//      wording frozen now (a re-frozen explanation needs a new review), and
//   5. nothing in it comes from scripts/trap-preview.mjs's fixture.
// Anything less and listTraps() answers { available: false }, so the stage
// stays hidden until a complete, reviewed capture is committed.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

export const SOURCE_FILE = new URL('./traps.source.json', import.meta.url);
export const SNAPSHOT_FILE = new URL('./traps.snapshot.json', import.meta.url);
export const SOURCE_FORMAT = 1;
// Keys an authored trap may have. There is no field for a real output: it
// can only come from a recorded run.
export const SOURCE_KEYS = ['id', 'title', 'program', 'beliefs', 'explanation'];
// A letter first: an all-digit key would be reordered by JSON.parse (integer
// keys sort before string keys), and the snapshot keeps the authored order.
export const TRAP_ID = /^[a-z][a-z0-9-]{0,39}$/;
// The id visitors see. Authored ids name the trick ('half-to-even',
// 'one-key'), so the list would give answers away; the API carries an opaque
// id derived from the authored one instead.
export const PUBLIC_ID = /^t[0-9a-f]{12}$/;
export const MAX_TRAPS = 40;
export const MIN_CHOICES = 2;
export const MAX_CHOICES = 4;
// Longest program or output line: 34 monospace characters fit a 320 px phone
// at the stage's smallest font size without sideways scrolling, and a soft
// wrap would look like a line break in a game about exact output.
export const MAX_LINE = 34;
export const MAX_WHY_CHARS = 240;
// The model name scripts/trap-preview.mjs gives its in-memory fixture.
// evaluate() refuses it unless told it is serving that preview, so a fixture
// written to traps.snapshot.json by mistake could never pass the gate.
export const PREVIEW_MODEL = 'preview fixture';

export const longestLine = (s) => Math.max(0, ...String(s ?? '').split('\n').map((l) => l.length));

/** Printed output as compared: CRLF folded and trailing newlines dropped,
 *  nothing else. "Character for character" otherwise: a prediction with
 *  double quotes where Python prints single quotes is a miss. */
export const normOut = (s) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const own = (o, k) => (isObject(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** JSON with object keys sorted at every level, so a hash does not depend on
 *  how a file was formatted or the order its keys were written in. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

/** What a capture depends on: the program, and only the program (the
 *  model never sees titles, beliefs or explanations). */
export const sourceHash = (program) => `sha256:${sha256(String(program))}`;

/** The authored set's content hash, frozen into traps.source.json by
 *  `trap-snapshot.mjs --freeze`. Any edit to any trap, or to the provenance
 *  line, changes it, and the stage hides until the set is frozen again. */
export const setHash = (source) => `sha256:${sha256(canonical({
  format: own(source, 'format') ?? null,
  provenance: own(source, 'provenance') ?? null,
  traps: own(source, 'traps') ?? null,
}))}`;

/** What John's review stamp covers: the whole snapshot except the stamp
 *  itself, so any later capture, redo or hand edit voids it. The stamp also
 *  records source.frozen, so re-frozen wording voids it as well. */
export function reviewDigest(snapshot) {
  const { reviewed: _stamp, ...meta } = isObject(own(snapshot, 'meta')) ? snapshot.meta : {};
  return `sha256:${sha256(canonical({ meta, traps: own(snapshot, 'traps') ?? null }))}`;
}

export const publicId = (id) => `t${sha256(`trap:${id}`).slice(0, 12)}`;

/** The choices a visitor picks from: the real output and every belief's
 *  output, sorted so the right answer's position carries no hint. */
export const choicesFor = (trap, real) => [...new Set([real, ...trap.beliefs.map((b) => normOut(b.believed))])].sort();

// ---------------------------------------------------------------- checks

/** Why one authored trap cannot be served, or null. The shape serving
 *  relies on; trapcapture.mjs lintSource() adds the authoring rules. */
export function trapShapeProblem(t) {
  if (!isObject(t)) return 'not an object';
  const keys = Object.keys(t);
  if (keys.length !== SOURCE_KEYS.length || !SOURCE_KEYS.every((k) => keys.includes(k))) {
    return `fields must be exactly ${SOURCE_KEYS.join(', ')} (outputs come from runs, never from the source)`;
  }
  if (typeof t.id !== 'string' || !TRAP_ID.test(t.id)) return 'id must match TRAP_ID';
  if (!isText(t.title, 80) || !isText(t.program, 600) || !isText(t.explanation, 600)) return 'title, program or explanation missing or too long';
  if (longestLine(t.program) > MAX_LINE) return `a program line over ${MAX_LINE} characters`;
  if (!Array.isArray(t.beliefs) || t.beliefs.length < 1 || t.beliefs.length > MAX_CHOICES - 1) return `1-${MAX_CHOICES - 1} beliefs`;
  if (!t.beliefs.every((b) => isObject(b) && isText(b.belief, 200) && typeof b.believed === 'string' && normOut(b.believed) !== '')) return 'every belief needs belief and believed text';
  if (t.beliefs.some((b) => longestLine(normOut(b.believed)) > MAX_LINE)) return `a believed line over ${MAX_LINE} characters`;
  if (new Set(t.beliefs.map((b) => normOut(b.believed))).size !== t.beliefs.length) return 'two beliefs predict the same output';
  return null;
}

/** Problems with traps.source.json as a whole, [] when it may be served
 *  (and captured). approval:false skips the approved/frozen checks, for
 *  linting a set before John freezes it. */
export function sourceProblems(source, { approval = true } = {}) {
  if (!isObject(source)) return ['unreadable'];
  const problems = [];
  if (source.format !== SOURCE_FORMAT) problems.push(`format must be ${SOURCE_FORMAT}`);
  if (!isText(source.provenance, 200)) problems.push('no provenance line');
  const traps = source.traps;
  if (!Array.isArray(traps) || traps.length < 1 || traps.length > MAX_TRAPS) return [...problems, `1-${MAX_TRAPS} traps`];
  traps.forEach((t, i) => {
    const why = trapShapeProblem(t);
    if (why) problems.push(`trap ${i + 1} (${typeof t?.id === 'string' ? t.id.slice(0, 40) : '?'}): ${why}`);
  });
  const ids = traps.map((t) => String(t?.id));
  if (new Set(ids).size !== ids.length) problems.push('two traps share an id');
  else if (new Set(ids.map(publicId)).size !== ids.length) problems.push('two traps share a public id: rename one');
  if (!approval) return problems;
  if (source.approved !== true) problems.push('not approved: John reads every trap, then runs node scripts/trap-snapshot.mjs --freeze');
  else if (typeof source.frozen !== 'string') problems.push('approved by hand, never frozen: only node scripts/trap-snapshot.mjs --freeze approves');
  else if (source.frozen !== setHash(source)) problems.push('edited since it was frozen: review it, then run node scripts/trap-snapshot.mjs --freeze');
  return problems;
}

const isReceipt = (r) => isObject(r) && isText(r.model, 80) && Number.isFinite(r.ms)
  && (r.modelVersion === null || typeof r.modelVersion === 'string');

/** True when anything in a snapshot names the preview fixture's model. */
function fromPreview(snapshot) {
  const meta = own(snapshot, 'meta');
  const entries = own(snapshot, 'traps');
  const names = [own(meta, 'model'), own(meta, 'modelVersion')];
  for (const e of isObject(entries) ? Object.values(entries) : []) {
    for (const r of [own(own(e, 'prediction'), 'receipt'), own(own(e, 'run'), 'receipt')]) names.push(own(r, 'model'), own(r, 'modelVersion'));
  }
  return names.some((n) => typeof n === 'string' && n.trim().toLowerCase() === PREVIEW_MODEL);
}

/**
 * One captured entry against its authored trap: { status, reason }, status
 * 'ok', 'MISSING', 'STALE' (captured from another program), 'BROKEN' (the
 * trap itself is wrong, e.g. a belief predicts the real output) or
 * 'INVALID' (the entry is malformed or hand-edited). The verdict is
 * recomputed here, so a hand edit to "matches" cannot flip a miss into a hit.
 */
export function entryStatus(e, trap) {
  if (e === undefined) return { status: 'MISSING', reason: 'not captured yet' };
  const invalid = (reason) => ({ status: 'INVALID', reason });
  if (!isObject(e) || e.id !== trap.id) return invalid('id');
  if (e.program !== trap.program || e.sourceHash !== sourceHash(trap.program)) {
    return { status: 'STALE', reason: 'captured from another version of the program' };
  }
  const run = e.run;
  if (!isObject(run) || typeof run.stdout !== 'string' || run.outcome !== 'OUTCOME_OK' || run.verbatim !== true) return invalid('run');
  const real = normOut(run.stdout);
  if (!real) return invalid('the run printed nothing');
  const p = e.prediction;
  if (!isObject(p) || typeof p.stdout !== 'string' || !isText(p.why, MAX_WHY_CHARS)) return invalid('prediction');
  if (p.matches !== (normOut(p.stdout) === real)) return invalid('verdict does not match the outputs');
  if (!isReceipt(p.receipt) || !isReceipt(run.receipt) || !isText(e.capturedAt, 40)) return invalid('receipt');
  if (longestLine(real) > MAX_LINE) return { status: 'BROKEN', reason: `an output line over ${MAX_LINE} characters` };
  if (trap.beliefs.some((b) => normOut(b.believed) === real)) return { status: 'BROKEN', reason: 'a belief predicts the real output: not a trap' };
  const n = choicesFor(trap, real).length;
  if (n < MIN_CHOICES || n > MAX_CHOICES) return { status: 'BROKEN', reason: 'choices' };
  return { status: 'ok', reason: '' };
}

/**
 * The whole verdict for a source and a snapshot (both raw parsed JSON):
 * { available, problems, rows: [{ trap, entry, status, reason }], extra,
 * review }. Pure, so the server, --check and the tests agree exactly.
 * allowPreview lets scripts/trap-preview.mjs serve its in-memory fixture;
 * nothing that reads the committed files passes it.
 */
export function evaluate(source, snapshot, { allowPreview = false } = {}) {
  const problems = sourceProblems(source).map((p) => `source: ${p}`);
  const entries = isObject(own(snapshot, 'traps')) ? snapshot.traps : {};
  const traps = Array.isArray(own(source, 'traps')) ? source.traps.slice(0, MAX_TRAPS) : [];
  const rows = traps.map((trap) => {
    const shape = trapShapeProblem(trap);
    if (shape) return { trap, entry: undefined, status: 'SOURCE', reason: shape };
    const entry = own(entries, trap.id);
    return { trap, entry, ...entryStatus(entry, trap) };
  });
  for (const r of rows) if (r.status !== 'ok' && r.status !== 'SOURCE') problems.push(`${r.trap.id}: ${r.status} ${r.reason}`);
  const ids = new Set(traps.map((t) => own(t, 'id')));
  const extra = Object.keys(entries).filter((id) => !ids.has(id));
  if (extra.length) problems.push(`snapshot: entries for traps no longer authored: ${extra.map((id) => id.slice(0, 40)).join(', ')}`);
  const meta = isObject(own(snapshot, 'meta')) ? snapshot.meta : {};
  if (!isText(meta.model, 80)) problems.push('snapshot: no model recorded');
  if (!allowPreview && fromPreview(snapshot)) problems.push(`snapshot: "${PREVIEW_MODEL}" data from scripts/trap-preview.mjs, not a capture`);
  const stamp = meta.reviewed;
  const review = !isObject(stamp) ? 'not reviewed yet: read node scripts/trap-snapshot.mjs --review, then run --reviewed'
    : stamp.digest !== reviewDigest(snapshot) ? 'changed since it was reviewed: read --review again, then run --reviewed'
    : stamp.frozen !== own(source, 'frozen') ? 'the traps were re-frozen since the review: read --review again, then run --reviewed'
    : null;
  if (review) problems.push(`snapshot: ${review}`);
  return { available: problems.length === 0, problems, rows, extra, review };
}

// ---------------------------------------------------------------- serving

let files = null;   // { source, snapshot } as parsed, read once per instance
let state = null;   // evaluate(files) plus the served traps by public id

function readJson(url, name) {
  try {
    return JSON.parse(readFileSync(url, 'utf8'));
  } catch (err) {
    // A missing or broken file hides this stage, not the lab.
    console.warn(`traps: ${name} unreadable, stage hidden: ${err?.message ?? err}`);
    return null;
  }
}

function current() {
  if (state) return state;
  files ??= { source: readJson(SOURCE_FILE, 'source'), snapshot: readJson(SNAPSHOT_FILE, 'snapshot'), preview: false };
  let ev;
  try {
    ev = evaluate(files.source, files.snapshot, { allowPreview: files.preview });
  } catch (err) {
    ev = { available: false, problems: [`unexpected: ${err?.message ?? err}`], rows: [] };
  }
  // Silent while nothing is captured (the normal state before John's
  // capture); loud when a committed capture fails the gate.
  const captured = Object.keys(own(files.snapshot, 'traps') ?? {}).length;
  if (!ev.available && captured) console.warn(`traps: stage hidden: ${ev.problems.slice(0, 5).join('; ')}`);
  // A Map keyed by public id, built only from validated rows: '__proto__',
  // 'constructor' and the like are simply absent.
  const byPublicId = new Map(ev.available ? ev.rows.map((r) => [publicId(r.trap.id), r]) : []);
  state = { ...ev, source: files.source, meta: own(files.snapshot, 'meta') ?? {}, byPublicId };
  return state;
}

const pickReceipt = (r) => ({
  model: r.model,
  modelVersion: r.modelVersion ?? null,
  ms: r.ms,
  promptTokenCount: r.promptTokenCount ?? 0,
  candidatesTokenCount: r.candidatesTokenCount ?? 0,
  thoughtsTokenCount: r.thoughtsTokenCount ?? 0,
  toolUsePromptTokenCount: r.toolUsePromptTokenCount ?? 0,
  thinkingLevel: r.thinkingLevel ?? null,
  tools: r.tools ?? null,
  samples: r.samples ?? null,
  temperature: r.temperature ?? null,
});

/** Is the stage live, and if not, why (for logs, --check and tests). */
export function trapStatus() {
  const s = current();
  return { available: s.available, problems: [...s.problems] };
}

/**
 * The stage, or { available: false } until a complete, reviewed capture is
 * committed. Each trap carries an opaque id, its program and its choices:
 * no title (it says what happened), no beliefs (they mark the wrong
 * choices), no run, no prediction and no explanation. The real output is
 * one of the sorted choices, unmarked; the reveal says which.
 */
export function listTraps() {
  const s = current();
  if (!s.available) return { available: false };
  const pythons = new Set(s.rows.map((r) => (typeof r.entry.run.python === 'string' ? r.entry.run.python : null)));
  return {
    available: true,
    provenance: s.source.provenance,
    model: s.meta.model,
    modelVersion: typeof s.meta.modelVersion === 'string' ? s.meta.modelVersion : null,
    // One version when every run agrees; each reveal names its own anyway.
    sandbox: { python: pythons.size === 1 ? [...pythons][0] : null },
    capturedAt: typeof s.meta.capturedAt === 'string' ? s.meta.capturedAt : null,
    traps: s.rows.map((r) => ({
      id: publicId(r.trap.id),
      program: r.trap.program,
      choices: choicesFor(r.trap, normOut(r.entry.run.stdout)),
    })),
  };
}

/** One trap's reveal by public id, or null for anything else (including
 *  every id while the stage is hidden). Prose comes from the frozen source,
 *  the outputs from the reviewed snapshot. */
export function revealTrap(id) {
  if (typeof id !== 'string' || !PUBLIC_ID.test(id)) return null;
  const s = current();
  const r = s.byPublicId.get(id);
  if (!r) return null;
  const { trap, entry } = r;
  const real = normOut(entry.run.stdout);
  const choices = choicesFor(trap, real);
  return structuredClone({
    id,
    title: trap.title,
    // The choices the answer indexes, as the list serves them: a page holding
    // a list from an earlier deploy can see that they differ and reload.
    choices,
    answer: choices.indexOf(real),
    prediction: {
      stdout: entry.prediction.stdout,
      why: entry.prediction.why,
      matches: entry.prediction.matches,
      receipt: pickReceipt(entry.prediction.receipt),
    },
    run: {
      stdout: entry.run.stdout,
      outcome: entry.run.outcome,
      verbatim: true,
      python: typeof entry.run.python === 'string' ? entry.run.python : null,
      receipt: pickReceipt(entry.run.receipt),
    },
    beliefs: trap.beliefs.map(({ belief, believed }) => ({ belief, believed: normOut(believed) })),
    explanation: trap.explanation,
    capturedAt: entry.capturedAt,
    attempts: Number.isInteger(entry.attempts) && entry.attempts > 0 ? entry.attempts : 1,
  });
}

/** Test hook: serve these parsed files instead of the committed ones
 *  (null goes back to the files). preview: true is for
 *  scripts/trap-preview.mjs's in-memory fixture only. */
export function _setDataForTests(data) {
  files = data ? { source: data.source ?? null, snapshot: data.snapshot ?? null, preview: data.preview === true } : null;
  state = null;
}
