// Ran and Lied suite: no network, no Gemini, fixtures only.
//   node --test agent-core/traps.test.mjs
//
// Capture is driven with a scripted stand-in for the GenAI client, and the
// serving gate with fixture snapshots built by that same capture code. The
// two python: tests are optional: they run only when TRAP_PYTHON names an
// interpreter (CI pins the sandbox's 3.11), running every authored program
// under python -I and comparing every recorded sandbox run with a local one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import trapHandler from '../api/trap.mjs';
import {
  listTraps, revealTrap, trapStatus, evaluate, entryStatus, sourceProblems, setHash, sourceHash, reviewDigest,
  publicId, normOut, canonical, TRAP_ID, PUBLIC_ID, SOURCE_KEYS, SOURCE_FILE, SNAPSHOT_FILE, PREVIEW_MODEL,
  _setDataForTests,
} from './traps.mjs';
import {
  captureTrap, probeSandbox, lintSource, lintSet, predictRequest, runRequest, readRun, budgeted, planCapture,
  startRun, recordResult, ordered, freezeSource, markReviewed, reviewText, parseArgs, writeJson,
  readCaptureFiles, preflight, snapshotShapeProblem, CALL_TIMEOUT_MS, VERSION_PROBE,
} from './trapcapture.mjs';

// Read lazily by client.mjs: with these unset, any path that reached the real
// client would throw NO_KEY instead of calling Gemini.
for (const k of ['GEMINI_API_KEY', 'GEMINI_AUTH', 'GEMINI_VERTEX', 'GOOGLE_CLOUD_PROJECT']) delete process.env[k];

const SOURCE = JSON.parse(readFileSync(SOURCE_FILE, 'utf8'));
const SNAPSHOT = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8'));
const sticky = SOURCE.traps.find((t) => t.id === 'sticky-default');
const STICKY_OUT = "['urgent']\n['urgent', 'later']\n";

// ------------------------------------------------------------------ helpers

const ok = (parts, extra = {}) => ({
  candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }],
  usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 40, thoughtsTokenCount: 90 },
  modelVersion: 'gemini-3.5-flash-test',
  ...extra,
});
const predicted = (stdout, why = 'The default list is created once and shared.') => ok([{ text: JSON.stringify({ stdout, why }) }]);
const ran = (code, output, outcome = 'OUTCOME_OK') => ok([
  { executableCode: { code, language: 'PYTHON' } },
  { codeExecutionResult: { outcome, output } },
  { text: 'done' },
]);

/** A scripted client: answers in order, and records every request. */
function scripted(...responses) {
  const calls = [];
  return {
    calls,
    models: {
      async generateContent(req) {
        calls.push(structuredClone(req));
        if (!responses.length) throw new Error('unexpected extra model call');
        return responses.shift();
      },
    },
  };
}

const capture = (trap, prediction, output) =>
  captureTrap(scripted(predicted(prediction), ran(trap.program, output)), trap, { sandbox: '3.11.9 (test)', now: () => '2026-12-01T00:00:00Z' });

// Fixture outputs: sticky-default's real one, a placeholder for the rest.
// They exist only here; the committed snapshot holds recorded runs alone.
const fakeOut = (t) => (t.id === 'sticky-default' ? STICKY_OUT : `ran: ${t.id}\n`);

/** A complete, approved, frozen and reviewed pair, built by the capture
 *  code itself. Gemini "gets" every other trap right. */
async function fixture() {
  const source = freezeSource({ ...structuredClone(SOURCE), approved: false });
  const traps = {};
  for (const [i, t] of source.traps.entries()) {
    traps[t.id] = { ...(await capture(t, i % 2 ? 'nope' : fakeOut(t), fakeOut(t))), attempts: 1 };
  }
  const meta = { model: 'gemini-3.5-flash', modelVersion: 'gemini-3.5-flash-test', sandbox: { python: '3.11.9 (test)' }, capturedAt: 'T', captures: [] };
  return { source, snapshot: markReviewed(source, { meta, traps }) };
}
const FIXTURE = await fixture();
const fx = () => structuredClone(FIXTURE);
const refreeze = (source) => freezeSource({ ...source, approved: false });

function mockRes() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 200, body: undefined, headers: {} });
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => { res.body = obj; return res; };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  return res;
}
async function get(url, method = 'GET') {
  const res = mockRes();
  await trapHandler({ method, url, headers: {}, socket: {} }, res);
  return res;
}

/** Serve these files for the length of fn. The "stage hidden" server log
 *  is the point of most cases here, so it is collected, not printed. */
const warnings = [];
async function serving(data, fn) {
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  _setDataForTests(data);
  try {
    return await fn();
  } finally {
    _setDataForTests(null);
    console.warn = warn;
  }
}

// ------------------------------------------------------------------ source

test('source: 12 traps written for this lab, unique ids, only authored fields, lint-clean', () => {
  assert.equal(SOURCE.traps.length, 12);
  assert.equal(new Set(SOURCE.traps.map((t) => t.id)).size, 12);
  for (const t of SOURCE.traps) assert.deepEqual(Object.keys(t).sort(), [...SOURCE_KEYS].sort(), t.id);
  assert.deepEqual(lintSet(SOURCE), []);
  assert.equal(SOURCE.provenance, 'Written for this lab, in the format of Stderr.');
  assert.doesNotMatch(SOURCE.provenance, /Stderr's|from Stderr|Stderr entr/i, 'never called Stderr\'s entries');
});

test('source: frozen is written by --freeze alone: null while unapproved, the content hash once approved', () => {
  // Shipped unapproved with frozen null, so a hash in the file is evidence
  // that John ran --freeze, and editing a draft never needs one.
  if (SOURCE.approved) {
    assert.equal(SOURCE.frozen, setHash(SOURCE), 'approved and edited since: run --freeze again');
    assert.match(SOURCE.frozen, /^sha256:[0-9a-f]{64}$/);
  } else {
    assert.equal(SOURCE.frozen, null, 'unapproved: frozen stays null until --freeze');
  }
});

test('freeze approves the set and records its hash; any edit voids it, formatting does not', () => {
  const f = refreeze(SOURCE);
  assert.equal(f.approved, true);
  assert.equal(f.frozen, setHash(f));
  assert.deepEqual(sourceProblems(f), []);
  const edited = structuredClone(f);
  edited.traps[3].explanation += ' Also.';
  assert.match(sourceProblems(edited).join(), /edited since it was frozen/);
  const provenance = { ...f, provenance: 'Taken from Stderr.' };
  assert.match(sourceProblems(provenance).join(), /edited since it was frozen/, 'the provenance line is frozen too');
  // Key order and the free-text note are not content.
  const reordered = { ...f, note: 'changed', traps: f.traps.map((t) => Object.fromEntries(Object.entries(t).reverse())) };
  assert.equal(setHash(reordered), f.frozen);
  assert.equal(canonical({ b: [1, { d: 2, c: 3 }], a: 'x' }), '{"a":"x","b":[1,{"c":3,"d":2}]}');
});

test('freeze refuses a set that fails lint, and the shipped set is not approved', () => {
  const bad = structuredClone(SOURCE);
  bad.traps[0].program = 'import random\nprint(random.random())\n';
  assert.throws(() => refreeze(bad), (err) => err.code === 'LINT' && /banned name/.test(err.message));
  assert.match(sourceProblems({ ...SOURCE, approved: false }).join(), /not approved/);
});

test('approval by hand is not an approval: approved:true without --freeze keeps the stage hidden', () => {
  const draft = { ...structuredClone(SOURCE), approved: false, frozen: null };
  assert.match(sourceProblems({ ...draft, approved: true }).join(), /approved by hand, never frozen/);
  // Nor is a copied hash from another wording.
  const other = refreeze(SOURCE);
  const edited = { ...structuredClone(other), traps: other.traps.map((t, i) => (i ? t : { ...t, title: 'Changed' })) };
  assert.match(sourceProblems(edited).join(), /edited since it was frozen/);
});

const LINT_CASES = [
  ['a hand-written output field', { stdout: 'x' }, /fields must be exactly/],
  ['an import', { program: 'import random\nprint(random.random())\n' }, /banned name/],
  ['id()', { program: 'x = []\nprint(id(x))\n' }, /banned name/],
  ['non-ASCII', { program: 'print("café")\n' }, /ASCII/],
  ['16 lines', { program: 'print(1)\n'.repeat(16) }, /15 lines/],
  ['an all-digit id', { id: '123' }, /TRAP_ID/],
  ['a 35-character line', { program: `print(${'1'.repeat(28)})\n` }, /program line over 34/],
  ['two beliefs with one output', { beliefs: [{ belief: 'a', believed: 'x' }, { belief: 'b', believed: 'x\n' }] }, /same output/],
  ['an empty believed output', { beliefs: [{ belief: 'a', believed: '\n' }] }, /belief and believed/],
  ['a belief with an output field', { beliefs: [{ belief: 'a', believed: 'x', real: 'y' }] }, /other than belief and believed/],
];
for (const [why, over, re] of LINT_CASES) {
  test(`lintSource refuses ${why}`, () => {
    assert.match(lintSource({ ...sticky, ...over }).join('; '), re);
  });
}

test('lintSource ignores banned words inside string literals', () => {
  assert.deepEqual(lintSource({ ...sticky, program: 'print("import this, id please")\n' }), []);
});

// ------------------------------------------------------------------ the gate

test('gate: an approved, frozen set with every trap captured and reviewed is live', async () => {
  const { source, snapshot } = fx();
  assert.deepEqual(evaluate(source, snapshot).problems, []);
  await serving({ source, snapshot }, () => {
    assert.equal(trapStatus().available, true);
    const list = listTraps();
    assert.equal(list.available, true);
    assert.equal(list.traps.length, 12);
    assert.equal(list.provenance, 'Written for this lab, in the format of Stderr.');
    assert.equal(list.sandbox.python, '3.11.9 (test)');
    assert.equal(list.modelVersion, 'gemini-3.5-flash-test');
  });
});

/** Each case takes the live fixture and breaks one thing. */
const HIDDEN_CASES = [
  ['the set is not approved', (d) => { d.source.approved = false; }, /source: not approved/],
  ['the set was edited after it was frozen', (d) => { d.source.traps[5].title = 'Changed'; }, /edited since it was frozen/],
  ['one trap has no capture', (d) => { delete d.snapshot.traps['generator-twice']; }, /generator-twice: MISSING/],
  ['the snapshot was never reviewed', (d) => { delete d.snapshot.meta.reviewed; }, /not reviewed yet/],
  ['the snapshot changed after review', (d) => { d.snapshot.traps['one-key'].prediction.why = 'Edited later.'; }, /changed since it was reviewed/],
  ['a capture run was logged after review', (d) => { d.snapshot.meta.captures.push({ at: 'later', mode: 'redo', results: [] }); }, /changed since it was reviewed/],
  ['an entry is left for a trap no longer authored', (d) => { d.snapshot.traps['dropped-trap'] = d.snapshot.traps['one-key']; }, /no longer authored: dropped-trap/],
  ['the snapshot is empty, as shipped', (d) => { d.snapshot = { meta: null, traps: {} }; }, /MISSING/],
  // The review reads outputs and explanations together: new wording, even
  // properly re-frozen, needs John's review again.
  ['an explanation was re-frozen after the review', (d) => {
    d.source.traps[4].explanation = 'A different explanation, frozen after the review.';
    d.source = refreeze(d.source);
  }, /re-frozen since the review/],
  ['the review stamp names no frozen wording', (d) => { delete d.snapshot.meta.reviewed.frozen; }, /re-frozen since the review/],
  ['the snapshot file is unreadable', (d) => { d.snapshot = null; }, /MISSING/],
  ['the source file is unreadable', (d) => { d.source = null; }, /source: unreadable/],
];
for (const [why, breakIt, re] of HIDDEN_CASES) {
  test(`gate: hidden when ${why}`, async () => {
    const d = fx();
    breakIt(d);
    await serving(d, () => {
      assert.deepEqual(listTraps(), { available: false });
      assert.match(trapStatus().problems.join('\n'), re);
      for (const t of SOURCE.traps) assert.equal(revealTrap(publicId(t.id)), null, `${t.id} is revealed while hidden`);
    });
  });
}

test('review stamp: re-frozen wording hides the stage until --reviewed, which restores it with 0 calls', async () => {
  const d = fx();
  assert.equal(d.snapshot.meta.reviewed.frozen, d.source.frozen, 'the stamp names the wording it was read against');
  d.source.traps[0].explanation += ' Reworded.';
  d.source = refreeze(d.source);
  const ev = evaluate(d.source, d.snapshot);
  assert.deepEqual(ev.problems, ['snapshot: the traps were re-frozen since the review: read --review again, then run --reviewed']);
  assert.deepEqual(planCapture(d.source, d.snapshot), { mode: 'capture', targets: [] }, 'outputs still hold: nothing to capture');
  const restamped = markReviewed(d.source, d.snapshot);
  assert.equal(restamped.meta.reviewed.frozen, d.source.frozen);
  await serving({ source: d.source, snapshot: restamped }, () => assert.equal(listTraps().available, true));
});

test('gate: preview fixture data never passes from disk; only the preview process may serve it', async () => {
  const d = fx();
  const meta = { ...d.snapshot.meta, model: PREVIEW_MODEL, modelVersion: PREVIEW_MODEL };
  assert.throws(() => markReviewed(d.source, { meta, traps: d.snapshot.traps }), /preview fixture/);
  const preview = markReviewed(d.source, { meta, traps: d.snapshot.traps }, { allowPreview: true });
  assert.match(evaluate(d.source, preview).problems.join('\n'), /"preview fixture" data from scripts\/trap-preview\.mjs/);
  assert.equal(evaluate(d.source, preview, { allowPreview: true }).available, true);
  // One receipt is enough, in any case.
  const one = fx();
  one.snapshot.traps['one-key'].run.receipt.model = 'Preview Fixture';
  const oneStamped = markReviewed(one.source, one.snapshot, { allowPreview: true });
  assert.match(evaluate(one.source, oneStamped).problems.join('\n'), /preview fixture/);
  await serving({ source: d.source, snapshot: preview }, () => assert.deepEqual(listTraps(), { available: false }));
  await serving({ source: d.source, snapshot: preview, preview: true }, () => assert.equal(listTraps().available, true));
});

test('source hash: an entry captured from another program is STALE and hides the stage', async () => {
  const d = fx();
  d.source.traps[0].program = d.source.traps[0].program.replace('"later"', '"soon"');
  d.source = refreeze(d.source);   // even an approved, re-frozen edit
  assert.equal(entryStatus(d.snapshot.traps['sticky-default'], d.source.traps[0]).status, 'STALE');
  const forged = fx();
  forged.snapshot.traps['sticky-default'].sourceHash = sourceHash('print(1)\n');
  assert.equal(entryStatus(forged.snapshot.traps['sticky-default'], forged.source.traps[0]).status, 'STALE');
  for (const data of [d, forged]) {
    await serving(data, () => assert.deepEqual(listTraps(), { available: false }));
  }
});

test('broken trap: a belief edited to equal the real output is BROKEN and hides the stage', async () => {
  const d = fx();
  d.source.traps[0].beliefs[0].believed = STICKY_OUT;
  d.source = refreeze(d.source);
  assert.deepEqual(entryStatus(d.snapshot.traps['sticky-default'], d.source.traps[0]),
    { status: 'BROKEN', reason: 'a belief predicts the real output: not a trap' });
  await serving(d, () => assert.deepEqual(listTraps(), { available: false }));
});

test('entryStatus: a hand-flipped verdict, an unverified or failed run, or no output is INVALID', () => {
  const { source, snapshot } = fx();
  const t = source.traps[0];
  const e = snapshot.traps[t.id];
  assert.deepEqual(entryStatus(e, t), { status: 'ok', reason: '' });
  const bad = [
    { ...e, prediction: { ...e.prediction, matches: !e.prediction.matches } },
    { ...e, run: { ...e.run, verbatim: false } },
    { ...e, run: { ...e.run, outcome: 'OUTCOME_FAILED' } },
    { ...e, run: { ...e.run, stdout: '\n' } },
    { ...e, prediction: { ...e.prediction, why: '' } },
    { ...e, run: { ...e.run, receipt: null } },
    { ...e, id: 'late-lambdas' },
  ];
  for (const b of bad) assert.equal(entryStatus(b, t).status, 'INVALID', JSON.stringify(b).slice(0, 120));
  assert.equal(entryStatus(undefined, t).status, 'MISSING');
});

test('committed files: every captured entry is current, and the API agrees with the gate', async () => {
  const ev = evaluate(SOURCE, SNAPSHOT);
  const byId = new Map(SOURCE.traps.map((t) => [t.id, t]));
  for (const [id, e] of Object.entries(SNAPSHOT.traps ?? {})) {
    assert.ok(byId.has(id), `${id} is not in traps.source.json`);
    assert.deepEqual(entryStatus(e, byId.get(id)), { status: 'ok', reason: '' }, id);
  }
  await serving(null, () => {
    assert.equal(trapStatus().available, ev.available);
    if (!ev.available) assert.deepEqual(listTraps(), { available: false });
  });
});

// ------------------------------------------------------------------ the list and the reveal

test('list: opaque ids, programs and sorted choices, and nothing that gives an answer away', async () => {
  const { source, snapshot } = fx();
  await serving({ source, snapshot }, () => {
    const list = listTraps();
    assert.deepEqual(Object.keys(list).sort(), ['available', 'capturedAt', 'model', 'modelVersion', 'provenance', 'sandbox', 'traps']);
    const json = JSON.stringify(list);
    for (const [i, t] of list.traps.entries()) {
      const src = source.traps[i];
      assert.deepEqual(Object.keys(t).sort(), ['choices', 'id', 'program']);
      assert.match(t.id, PUBLIC_ID);
      assert.equal(t.id, publicId(src.id));
      assert.equal(t.program, src.program);
      assert.deepEqual(t.choices, [...t.choices].sort(), 'sorted, so position is no hint');
      assert.equal(t.choices.length, src.beliefs.length + 1);
      // Authored ids name the trick ('half-to-even'), titles say what happened.
      assert.ok(!json.includes(`"${src.id}"`), `authored id ${src.id} leaks`);
      assert.ok(!json.includes(src.title), `title of ${src.id} leaks`);
      assert.ok(!json.includes(src.explanation), `explanation of ${src.id} leaks`);
      for (const b of src.beliefs) assert.ok(!json.includes(b.belief), `a belief of ${src.id} leaks`);
    }
    for (const word of ['prediction', 'why', 'stdout', 'answer', 'matches', 'title', 'belief', 'explanation']) {
      assert.ok(!json.includes(`"${word}"`), `list carries ${word}`);
    }
  });
});

test('reveal: the title, the answer as an index into the listed choices, both runs, beliefs and why', async () => {
  const { source, snapshot } = fx();
  await serving({ source, snapshot }, () => {
    const listed = listTraps().traps;
    for (const [i, t] of source.traps.entries()) {
      const r = revealTrap(listed[i].id);
      assert.equal(r.title, t.title);
      assert.equal(r.explanation, t.explanation);
      assert.equal(listed[i].choices[r.answer], normOut(snapshot.traps[t.id].run.stdout));
      assert.deepEqual(r.choices, listed[i].choices, 'the reveal names the choices its answer indexes');
      assert.equal(r.prediction.matches, i % 2 === 0);
      assert.equal(r.run.verbatim, true);
      assert.equal(r.run.stdout, fakeOut(t), 'the sandbox output exactly as recorded');
      assert.equal(r.prediction.receipt.tools, 'none');
      assert.equal(r.prediction.receipt.samples, 1);
      assert.equal(r.run.receipt.tools, 'codeExecution');
      for (const b of r.beliefs) assert.ok(listed[i].choices.includes(b.believed), 'every belief labels a choice');
    }
    const r = revealTrap(listed[0].id);
    r.run.stdout = 'tampered';
    assert.equal(revealTrap(listed[0].id).run.stdout, STICKY_OUT, 'callers get copies');
  });
});

test('reveal: only allowlisted public ids; authored ids, prototype keys and junk are null', async () => {
  await serving(fx(), () => {
    const junk = ['sticky-default', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '', 't000000000000',
      publicId('sticky-default').toUpperCase(), `${publicId('sticky-default')}0`, publicId('not-a-trap'), '../x', null, 7, {}];
    for (const id of junk) assert.equal(revealTrap(id), null, String(id));
    assert.ok(revealTrap(publicId('sticky-default')));
  });
});

// ------------------------------------------------------------------ the API

test('api: hidden → 200 { available: false } with a short cache, and reveals 404', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('the trap API must not use the network'); };
  try {
    await serving({ source: SOURCE, snapshot: { meta: null, traps: {} } }, async () => {
      const list = await get('/api/trap');
      assert.equal(list.statusCode, 200);
      assert.deepEqual(list.body, { available: false });
      assert.equal(list.headers['cache-control'], 'public, max-age=0, must-revalidate');
      assert.equal(list.headers['cdn-cache-control'], 'public, max-age=60');
      const one = await get(`/api/trap?id=${publicId('sticky-default')}`);
      assert.equal(one.statusCode, 404);
      assert.equal(one.headers['cache-control'], 'no-store');
      assert.equal(one.headers['cdn-cache-control'], undefined);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('api: live → list and reveal are long-cached 200s; bad ids 400, unknown 404, every other method 405', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('the trap API must not use the network'); };
  try {
    await serving(fx(), async () => {
      const list = await get('/api/trap');
      assert.equal(list.statusCode, 200);
      assert.equal(list.body.available, true);
      // The edge keeps it a day; a browser revalidates every time, so a stage
      // hidden again never comes back from a visitor's own cache.
      assert.equal(list.headers['cache-control'], 'public, max-age=0, must-revalidate');
      assert.equal(list.headers['cdn-cache-control'], 'public, max-age=86400, stale-while-revalidate=604800');
      const id = list.body.traps[2].id;
      const one = await get(`/api/trap?id=${id}`);
      assert.equal(one.statusCode, 200);
      assert.equal(one.body.id, id);
      assert.equal(one.body.title, SOURCE.traps[2].title);
      assert.equal(one.headers['cache-control'], 'public, max-age=0, must-revalidate');
      assert.match(one.headers['cdn-cache-control'], /max-age=86400/);
      for (const q of ['sticky-default', '__proto__', '', '%2e%2e%2fx', `${id}&id=${id}`]) {
        const bad = await get(`/api/trap?id=${q}`);
        assert.equal(bad.statusCode, 400, q);
        assert.equal(bad.headers['cache-control'], 'no-store');
      }
      const unknown = await get(`/api/trap?id=${publicId('not-a-trap')}`);
      assert.equal(unknown.statusCode, 404);
      assert.equal(unknown.headers['cache-control'], 'no-store');
      for (const m of ['POST', 'PUT', 'DELETE', 'PATCH', 'HEAD']) {
        const res = await get('/api/trap', m);
        assert.equal(res.statusCode, 405, m);
        assert.equal(res.headers.allow, 'GET');
      }
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('serving code imports nothing that can reach a model or a process', () => {
  const ALLOWED = { '../api/trap.mjs': ['../agent-core/traps.mjs'], './traps.mjs': ['node:fs', 'node:crypto'] };
  for (const [f, allowed] of Object.entries(ALLOWED)) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
    assert.deepEqual(imports.filter((i) => !allowed.includes(i)), [], `${f} imports more than ${allowed.join(', ')}`);
    assert.doesNotMatch(src, /\bimport\s*\(|\brequire\s*\(/, `${f} has a dynamic import`);
  }
});

test('server.mjs and dev-server.mjs route /api/trap to the trap handler', () => {
  for (const f of ['../server.mjs', '../dev-server.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /import trapHandler from '\.\/api\/trap\.mjs';/, f);
    assert.match(src, /startsWith\('\/api\/trap'\)\) \{\n(?:\s*\/\/[^\n]*\n)*\s*await trapHandler\(req, res\);/, f);
  }
});

// ------------------------------------------------------------------ capture

test('capture: prediction first with NO tools, then one code-execution run; both time out, neither retries', async () => {
  const client = scripted(predicted("['urgent']\n['later']"), ran(sticky.program, STICKY_OUT));
  await captureTrap(client, sticky, { sandbox: '3.11.9' });
  assert.equal(client.calls.length, 2);
  const [p, r] = client.calls;
  assert.equal(p.config.tools, undefined, 'the prediction cannot run code');
  assert.equal(p.config.responseMimeType, 'application/json');
  assert.equal(p.config.temperature, undefined, 'default sampling, as the receipt says');
  assert.deepEqual(r.config.tools, [{ codeExecution: {} }]);
  assert.equal(r.config.responseSchema, undefined);
  for (const c of [p, r]) {
    assert.deepEqual(c.config.httpOptions, { timeout: CALL_TIMEOUT_MS }, 'a timeout and no retryOptions');
    assert.equal(c.config.automaticContinuation, false, 'one call = one request, so budgeted() counts what is billed');
    assert.match(c.contents[0].parts[0].text, /add_tag\("later"\)/);
  }
  assert.equal(predictRequest(sticky.program).config.tools, undefined);
  assert.deepEqual(runRequest(sticky.program).config.tools, [{ codeExecution: {} }]);
});

test('capture: records the sandbox stdout exactly, the model version, the time and the source hash', async () => {
  const e = await capture(sticky, "['urgent']\n['later']", STICKY_OUT);
  assert.equal(e.run.stdout, STICKY_OUT, 'byte for byte, trailing newline included');
  assert.equal(e.run.verbatim, true);
  assert.equal(e.run.python, '3.11.9 (test)');
  assert.equal(e.sourceHash, sourceHash(sticky.program));
  assert.equal(e.program, sticky.program);
  assert.equal(e.capturedAt, '2026-12-01T00:00:00Z');
  assert.equal(e.prediction.receipt.modelVersion, 'gemini-3.5-flash-test');
  assert.deepEqual(
    [e.prediction.receipt.tools, e.prediction.receipt.samples, e.prediction.receipt.temperature, e.prediction.receipt.thinkingLevel],
    ['none', 1, 'default', 'LOW'],
  );
  assert.deepEqual(Object.keys(e).sort(), ['capturedAt', 'id', 'prediction', 'program', 'run', 'sourceHash']);
  const noVersion = await captureTrap(scripted(
    { ...predicted('x'), modelVersion: undefined }, { ...ran(sticky.program, STICKY_OUT), modelVersion: undefined },
  ), sticky);
  assert.equal(noVersion.run.receipt.modelVersion, null);
});

test('capture: the verdict is exact output, trailing newlines aside', async () => {
  assert.equal((await capture(sticky, "['urgent']\n['later']", STICKY_OUT)).prediction.matches, false);
  assert.equal((await capture(sticky, "['urgent']\n['urgent', 'later']", STICKY_OUT)).prediction.matches, true);
  assert.equal((await capture(sticky, '["urgent"]\n["urgent", "later"]', STICKY_OUT)).prediction.matches, false, 'quote style is a miss');
  assert.equal((await capture(sticky, "['urgent']\n['urgent', 'later'] ", STICKY_OUT)).prediction.matches, false, 'a trailing space is a miss');
});

const RUN_FAILURES = [
  ['the model fixed the bug', ok([{ executableCode: { code: sticky.program.replace('tags=[]', 'tags=None') } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: "['urgent']\n['later']\n" } }]), /changed the program/],
  ['the model added a print', ran(`${sticky.program}print("done")\n`, `${STICKY_OUT}done\n`), /changed the program/],
  ['the model reindented a line', ran(sticky.program.replace('    tags.append', '  tags.append'), STICKY_OUT), /changed the program/],
  ['the model ran a second experiment', ok([{ executableCode: { code: sticky.program } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: STICKY_OUT } }, { executableCode: { code: 'print(1)' } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1\n' } }]), /ran 2 programs/],
  ['the model only talked', ok([{ text: "It prints ['urgent']" }]), /never ran/],
  ['the run raised', ran(sticky.program, 'Traceback (most recent call last): ...', 'OUTCOME_FAILED'), /OUTCOME_FAILED/],
  ['the run timed out', ran(sticky.program, '', 'OUTCOME_DEADLINE_EXCEEDED'), /DEADLINE/],
  ['no result followed the code', ok([{ executableCode: { code: sticky.program } }, { text: 'done' }]), /no result/],
  ['the code was not Python', ok([{ executableCode: { code: sticky.program, language: 'LANGUAGE_UNSPECIFIED' } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: STICKY_OUT } }]), /not PYTHON/],
  ['the run printed nothing', ran(sticky.program, ''), /printed nothing/],
  ['the real output is a believed wrong answer (a broken trap)', ran(sticky.program, "['urgent']\n['later']\n"), /belief predicts the real output/],
  ['the answer was cut off', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }, /MAX_TOKENS/],
  ['the prompt was blocked', { promptFeedback: { blockReason: 'OTHER' } }, /blocked/],
];
for (const [why, response, re] of RUN_FAILURES) {
  test(`capture refuses to write a trap when ${why}`, async () => {
    await assert.rejects(captureTrap(scripted(predicted('x'), response), sticky), (err) => {
      assert.equal(err.code, 'BAD_CAPTURE');
      assert.match(err.message, re);
      assert.equal(err.stage, 'run');
      assert.equal(err.prediction.stdout, 'x', 'the discarded prediction travels with the error');
      return true;
    });
  });
}

// What a refused prediction leaves for the log: { prediction } when its
// JSON parsed, { raw } when it did not, {} when there was no text at all.
const PREDICT_FAILURES = [
  ['not JSON', ok([{ text: 'It prints two lists.' }]), /not JSON/, { raw: 'It prints two lists.' }],
  ['it ran code', ok([{ executableCode: { code: sticky.program } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: STICKY_OUT } }]), /prediction ran code/, {}],
  ['a why over 240 characters', predicted('x', 'y'.repeat(241)), /too long/, { prediction: 'x' }],
  ['no why', ok([{ text: JSON.stringify({ stdout: 'x' }) }]), /lacks stdout or why/, { prediction: 'x' }],
  ['it was cut off mid-answer', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"stdout": "[\'urg' }] } }] }, /MAX_TOKENS/, { raw: '{"stdout": "[\'urg' }],
  ['a whole answer stopped by a filter', { candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: JSON.stringify({ stdout: 'y', why: 'z' }) }] } }] }, /SAFETY/, { raw: JSON.stringify({ stdout: 'y', why: 'z' }) }],
  ['the prompt was blocked', { promptFeedback: { blockReason: 'OTHER' } }, /blocked/, {}],
];

test('capture: a bad prediction stops before any run call, and keeps what Gemini answered for the log', async () => {
  for (const [why, response, re, kept] of PREDICT_FAILURES) {
    const client = scripted(response);
    const err = await captureTrap(client, sticky).catch((e) => e);
    assert.equal(err.code, 'BAD_CAPTURE', why);
    assert.match(err.message, re, why);
    assert.equal(err.stage, 'predict', why);
    assert.equal(err.prediction?.stdout, kept.prediction, why);
    assert.equal(err.raw, kept.raw, why);
    assert.equal(client.calls.length, 1, `${why}: no run call`);
  }
  const lint = scripted();
  await assert.rejects(captureTrap(lint, { ...sticky, program: 'import os\n' }), (err) => err.stage === 'lint');
  assert.equal(lint.calls.length, 0, 'a trap that fails lint costs no call');
});

test('the version probe goes through the same verbatim check and yields a one-line label', async () => {
  assert.equal(VERSION_PROBE, 'import sys\nprint(sys.version.split()[0])\n', 'the version number only');
  assert.equal((await probeSandbox(scripted(ran(VERSION_PROBE, '3.11.9\n')))).python, '3.11.9');
  // Whatever a sandbox prints, the label is its first token: sys.version
  // itself has a newline before the compiler.
  const long = await probeSandbox(scripted(ran(VERSION_PROBE, '3.11.9 (main, Oct 19 2026, 19:18:13) \n[Clang 21.0.0]\n')));
  assert.equal(long.python, '3.11.9');
  await assert.rejects(probeSandbox(scripted(ran('import platform\nprint(platform.python_version())', '3.11.9\n'))), /changed the program/);
});

test('readRun pairs code and result by position (Vertex sends no ids); only CRLF and trailing end space fold', () => {
  assert.equal(readRun(ran(sticky.program.replace(/\n/g, '\r\n'), STICKY_OUT), sticky.program).stdout, STICKY_OUT);
  assert.equal(readRun(ran(sticky.program.trimEnd(), STICKY_OUT), sticky.program).stdout, STICKY_OUT);
  assert.throws(() => readRun(ran(sticky.program.replace('tags.append(tag)', 'tags.append(tag) '), STICKY_OUT), sticky.program), /changed the program/);
});

test('budgeted refuses the call after its budget', async () => {
  const client = budgeted(scripted(predicted('x'), predicted('y'), predicted('z')), 2);
  await client.models.generateContent({});
  await client.models.generateContent({});
  await assert.rejects(client.models.generateContent({}), (err) => err.code === 'BUDGET');
  assert.equal(client.used, 2);
});

// ------------------------------------------------------------------ bookkeeping

test('planCapture: a bare run takes MISSING and STALE only; --only and --redo are explicit', () => {
  const { source, snapshot } = fx();
  assert.deepEqual(planCapture(source, snapshot), { mode: 'capture', targets: [] }, 'nothing to do when complete');
  delete snapshot.traps['one-key'];
  snapshot.traps['late-lambdas'].sourceHash = sourceHash('old program');
  snapshot.traps['half-to-even'].prediction.matches = !snapshot.traps['half-to-even'].prediction.matches;   // INVALID
  const bare = planCapture(source, snapshot);
  assert.deepEqual(bare.targets.map((t) => t.id), ['late-lambdas', 'one-key'], 'an INVALID entry is never quietly re-rolled');
  assert.deepEqual(planCapture(source, snapshot, { only: ['one-key', 'one-key'] }).targets.map((t) => t.id), ['one-key']);
  assert.match(planCapture(source, snapshot, { only: ['sticky-default'] }).error, /not missing or stale: sticky-default \(ok\).*--redo/);
  assert.match(planCapture(source, snapshot, { only: ['half-to-even'] }).error, /INVALID/);
  assert.match(planCapture(source, snapshot, { only: ['nope'] }).error, /not authored traps: nope/);
  assert.deepEqual(planCapture(source, snapshot, { redo: 'sticky-default' }).targets.map((t) => t.id), ['sticky-default']);
  assert.match(planCapture(source, snapshot, { redo: 'one-key' }).error, /no entry to redo/);
  assert.match(planCapture(source, snapshot, { redo: 'nope' }).error, /not an authored trap/);
  assert.match(planCapture(source, snapshot, { only: ['one-key'], redo: 'one-key' }).error, /cannot be combined/);
});

test('captures log: every attempt, the discarded prediction of a failure, the verdict a redo replaced', async () => {
  const { source, snapshot } = fx();
  // A capture voids John's review stamp before anything else.
  const { out, record } = startRun(snapshot, { mode: 'redo', targets: [sticky], source, at: 'T2' });
  assert.equal(out.meta.reviewed, undefined);
  assert.equal(out.meta.captures.at(-1), record);
  assert.equal(record.frozen, source.frozen);
  const err = await captureTrap(scripted(predicted("['urgent']\n['urgent', 'later']"), ran(sticky.program, '', 'OUTCOME_FAILED')), sticky)
    .catch((e) => e);
  assert.equal(recordResult(out, record, sticky, { err }), 1);
  assert.deepEqual(record.results[0], {
    id: 'sticky-default', ok: false, stage: 'run', reason: 'outcome OUTCOME_FAILED', discardedPrediction: "['urgent']\n['urgent', 'later']",
  });
  assert.equal(out.traps['sticky-default'], snapshot.traps['sticky-default'], 'a failure keeps the previous entry');
  const entry = await capture(sticky, "['urgent']\n['urgent', 'later']", STICKY_OUT);
  assert.equal(recordResult(out, record, sticky, { entry }), 2);
  assert.deepEqual(record.results[1], { id: 'sticky-default', ok: true, matches: true, replaced: { matches: true, capturedAt: '2026-12-01T00:00:00Z' } });
  assert.equal(out.traps['sticky-default'].attempts, 2);
  assert.deepEqual(Object.keys(ordered(out, source).traps), source.traps.map((t) => t.id));
  const text = reviewText(source, ordered(out, source)).join('\n');
  assert.match(text, /sticky-default: FAILED at run: outcome OUTCOME_FAILED · discarded prediction/);
  assert.match(text, /replaced an entry that was RIGHT/);
  assert.match(text, /Gemini predicted 6 of 12 captured traps by reading alone/);
  assert.match(text, /Visitors do not see the stage:[\s\S]*changed since it was reviewed|not reviewed yet/);
});

test('captures log: a refused prediction is logged with what Gemini answered, never dropped', async () => {
  const { source, snapshot } = fx();
  const { out, record } = startRun(snapshot, { mode: 'only', targets: [sticky], source, at: 'T3' });
  for (const [, response] of PREDICT_FAILURES) {
    recordResult(out, record, sticky, { err: await captureTrap(scripted(response), sticky).catch((e) => e) });
  }
  const logged = record.results.map(({ discardedPrediction, discardedRaw }) => ({ discardedPrediction, discardedRaw }));
  assert.deepEqual(logged, PREDICT_FAILURES.map(([, , , kept]) => ({ discardedPrediction: kept.prediction, discardedRaw: kept.raw })));
  const text = reviewText(source, ordered(out, source)).join('\n');
  assert.match(text, /FAILED at predict: why is empty or too long · discarded prediction "x"/);
  assert.match(text, /FAILED at predict: prediction is not JSON · discarded answer "It prints two lists\."/);
});

test('markReviewed stamps only a complete, servable capture, and the stamp covers everything but itself', () => {
  const { source, snapshot } = fx();
  const partial = structuredClone(snapshot);
  delete partial.traps['one-key'];
  assert.throws(() => markReviewed(source, partial), (err) => err.code === 'NOT_READY' && /one-key: MISSING/.test(err.message));
  assert.throws(() => markReviewed({ ...source, approved: false }, snapshot), /not approved/);
  const restamped = markReviewed(source, snapshot, { at: 'later' });
  assert.equal(restamped.meta.reviewed.at, 'later');
  assert.equal(restamped.meta.reviewed.digest, reviewDigest(restamped));
  assert.equal(evaluate(source, restamped).available, true);
  assert.ok(reviewText(source, restamped).includes('Visitors see the stage.'));
});

test('TRAP_ID needs a letter first, so JSON key order is the authored order', () => {
  assert.ok(TRAP_ID.test('sticky-default'));
  assert.ok(!TRAP_ID.test('12'));
  assert.deepEqual(Object.keys(JSON.parse('{"b":1,"12":2,"a":3}')), ['12', 'b', 'a']);
});

// ------------------------------------------------------------------ python: (optional)

const PYTHON = process.env.TRAP_PYTHON || '';

/** Run a program as a script under python -I (no user site, no PYTHON*
 *  env, its own temp directory), runs times. */
function python(program, runs) {
  const dir = mkdtempSync(join(tmpdir(), 'trap-'));
  try {
    const file = join(dir, 'trap.py');
    writeFileSync(file, program);
    return Array.from({ length: runs }, () => {
      const r = spawnSync(PYTHON, ['-I', file], { encoding: 'utf8', timeout: 5000 });
      if (r.error) throw new Error(`TRAP_PYTHON=${PYTHON} did not run: ${r.error.message}`);
      return r;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('python: every authored program exits 0, is silent on stderr, is stable, and fools every belief', (t) => {
  if (!PYTHON) return t.skip('set TRAP_PYTHON to an interpreter to run the programs');
  for (const trap of SOURCE.traps) {
    // Hash randomization differs per run under -I, so three runs catch a
    // set or dict whose order would make the "real output" a coin toss.
    const outs = python(trap.program, 3);
    for (const r of outs) {
      assert.equal(r.status, 0, `${trap.id} exit`);
      assert.equal(r.stderr, '', `${trap.id} stderr`);
    }
    assert.equal(new Set(outs.map((r) => r.stdout)).size, 1, `${trap.id} differs between runs`);
    assert.ok(normOut(outs[0].stdout), `${trap.id} prints nothing`);
    assert.ok(!trap.beliefs.some((b) => normOut(b.believed) === normOut(outs[0].stdout)), `${trap.id}: a belief is right`);
  }
});

test('python: every recorded sandbox run prints the same output here', (t) => {
  if (!PYTHON) return t.skip('set TRAP_PYTHON to an interpreter to compare with the snapshot');
  const entries = Object.values(SNAPSHOT.traps ?? {});
  if (!entries.length) return t.skip('no captured entries yet');
  for (const e of entries) {
    for (const r of python(e.program, 2)) assert.equal(normOut(r.stdout), normOut(e.run.stdout), e.id);
  }
});

test('server log: a capture that fails the gate is logged once; the empty, shipped state is silent', async () => {
  warnings.length = 0;
  await serving({ source: SOURCE, snapshot: { meta: null, traps: {} } }, () => { listTraps(); listTraps(); });
  assert.deepEqual(warnings, []);
  const d = fx();
  delete d.snapshot.meta.reviewed;
  await serving(d, () => { listTraps(); revealTrap(publicId('one-key')); });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^traps: stage hidden: snapshot: not reviewed yet/);
});

// ------------------------------------------------------------------ script plumbing

test('script arguments: modes, --only and --redo parse; a typo never falls through to a full capture', () => {
  assert.deepEqual(parseArgs([]), { mode: 'capture', only: null, redo: null });
  assert.deepEqual(parseArgs(['--check']), { mode: 'check', only: null, redo: null });
  assert.deepEqual(parseArgs(['--only=one-key, late-lambdas']).only, ['one-key', 'late-lambdas']);
  assert.equal(parseArgs(['--redo=one-key']).redo, 'one-key');
  for (const args of [['--only', 'one-key'], ['one-key'], ['--redo-one-key'], ['--onyl=one-key'], ['--only='], ['--redo='],
    ['--redo=a,b'], ['--check', '--freeze'], ['--check', '--only=one-key'], ['--freeze', '--redo=one-key']]) {
    assert.ok(parseArgs(args).error, JSON.stringify(args));
  }
});

test('script files: a snapshot that does not parse, or has the wrong shape, stops every mode that writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trapfiles-'));
  try {
    const sourceFile = join(dir, 'traps.source.json');
    const snapshotFile = join(dir, 'traps.snapshot.json');
    writeFileSync(sourceFile, JSON.stringify(refreeze(SOURCE)));
    // No snapshot yet: a first run, which plans all 12.
    const first = readCaptureFiles({ sourceFile, snapshotFile });
    assert.deepEqual(first.problems, []);
    assert.deepEqual(first.snapshot, { meta: null, traps: {} });
    assert.equal(preflight(first).plan.targets.length, 12);
    // A reviewed snapshot with a merge-conflict marker, a hand edit's
    // trailing comma, the wrong shape: each used to read as empty, and a
    // bare run re-captured all 12 over the reviewed entries and the log.
    const broken = [
      `{\n<<<<<<< HEAD\n${JSON.stringify(FIXTURE.snapshot).slice(1)}`,
      `${JSON.stringify(FIXTURE.snapshot).slice(0, -1)},}`,
      '[]',
      JSON.stringify({ meta: null, traps: [] }),
      JSON.stringify({ meta: 'x', traps: {} }),
      JSON.stringify({ meta: { captures: { 0: {} } }, traps: {} }),
    ];
    for (const text of broken) {
      writeFileSync(snapshotFile, text);
      const files = readCaptureFiles({ sourceFile, snapshotFile });
      assert.equal(files.snapshot, null, text.slice(0, 40));
      assert.match(files.problems.join(), /traps\.snapshot\.json/, text.slice(0, 40));
      for (const opts of [{}, { only: ['one-key'] }, { redo: 'one-key' }]) {
        assert.match(preflight(files, opts).error, /^Not capturing: .*traps\.snapshot\.json/, JSON.stringify(opts));
      }
    }
    writeFileSync(sourceFile, '{"format": 1,');
    assert.match(readCaptureFiles({ sourceFile, snapshotFile }).problems.join(), /traps\.source\.json is not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(snapshotShapeProblem(FIXTURE.snapshot), null);
  assert.equal(snapshotShapeProblem({ meta: null, traps: {} }), null);
  // The script checks before it reads the key or builds a client, and its
  // other writing modes go through the same reader.
  const src = readFileSync(new URL('../scripts/trap-snapshot.mjs', import.meta.url), 'utf8');
  const cap = src.slice(src.indexOf('async function capture('));
  assert.ok(cap.indexOf('preflight(') > 0 && cap.indexOf('preflight(') < cap.indexOf('loadEnvFile('), 'preflight before the key');
  assert.ok(cap.indexOf('preflight(') < cap.indexOf('makeGenAI('), 'preflight before any client');
  for (const mode of ['freeze', 'reviewed']) {
    const body = src.slice(src.indexOf(`function ${mode}(`));
    assert.match(body, /^function \w+\(\) \{\n\s*const files = readForWrite\(\);\n\s*if \(!files\) return 1;/, mode);
  }
  assert.doesNotMatch(src, /catch \{ return fallback; \}|readFileSync/, 'no lenient reader left in the script');
});

test('writeJson replaces a file through a temp file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'trapjson-'));
  try {
    const file = new URL(`file://${join(dir, 'with space.json')}`);
    writeJson(file, { a: 1 });
    writeJson(file, { a: 2 });
    assert.equal(readFileSync(file, 'utf8'), '{\n  "a": 2\n}\n');
    assert.deepEqual(readdirSync(dir), ['with space.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a whole run, as the script drives it: 25 calls for 12 traps, one failure retried by a later run, stamp, live', async () => {
  const source = refreeze(SOURCE);
  let snapshot = { meta: null, traps: {} };
  /** One run of scripts/trap-snapshot.mjs capture() against a fake model. */
  async function runOnce(answer) {
    const plan = planCapture(source, snapshot);
    const responses = [ran(VERSION_PROBE, '3.11.9 (main, test)\n')];
    for (const t of plan.targets) responses.push(predicted('nope'), answer(t));
    const client = budgeted(scripted(...responses), 1 + 2 * plan.targets.length);
    const probe = await probeSandbox(client);
    const { out, record } = startRun(snapshot, { mode: plan.mode, targets: plan.targets, source, at: `run ${snapshot.meta?.captures?.length ?? 0}` });
    Object.assign(out.meta, { modelVersion: probe.receipt.modelVersion, sandbox: { python: probe.python }, capturedAt: record.at });
    for (const t of plan.targets) {
      try {
        recordResult(out, record, t, { entry: await captureTrap(client, t, { sandbox: probe.python }) });
      } catch (err) {
        recordResult(out, record, t, { err });
      }
    }
    snapshot = structuredClone(ordered(out, source));
    return client.used;
  }
  // First run: the sandbox "times out" on zero-discount.
  const used = await runOnce((t) => (t.id === 'zero-discount' ? ran(t.program, '', 'OUTCOME_DEADLINE_EXCEEDED') : ran(t.program, fakeOut(t))));
  assert.equal(used, 25);
  assert.deepEqual(planCapture(source, snapshot).targets.map((t) => t.id), ['zero-discount']);
  assert.throws(() => markReviewed(source, snapshot), /zero-discount: MISSING/);
  // Second run takes only the missing trap: 3 calls.
  assert.equal(await runOnce((t) => ran(t.program, fakeOut(t))), 3);
  assert.equal(snapshot.traps['zero-discount'].attempts, 2, 'the failed attempt counts');
  assert.equal(snapshot.meta.captures.length, 2);
  await serving({ source, snapshot }, () => assert.deepEqual(listTraps(), { available: false }));
  snapshot = markReviewed(source, snapshot);
  await serving({ source, snapshot }, () => {
    const list = listTraps();
    assert.equal(list.available, true);
    assert.equal(list.sandbox.python, '3.11.9');
    assert.equal(revealTrap(list.traps[9].id).attempts, 2);
  });
});
