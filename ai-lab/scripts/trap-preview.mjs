// Local preview of the Ran and Lied UI before any capture exists: the normal
// dev server (dev-server.mjs, :8787, loopback only), with /api/trap answering
// from a FIXTURE built in this process's memory instead of the committed
// files. The fixture can never ship:
//   · nothing is written to disk: traps.source.json and traps.snapshot.json
//     are only read, and the fixture's approval and review stamps exist in
//     memory alone;
//   · no model is called: run outputs come from your local Python
//     (TRAP_PYTHON, else python3) under -I, like the CI check, or a
//     placeholder without one, and the "predictions" alternate between the
//     real output and the first belief so both badges render;
//   · it looks fake on screen: every receipt names the model "preview
//     fixture" and every reason says no model was called;
//   · the gate refuses that model name in anything read from disk: only
//     this process's in-memory data (served with preview: true) may carry it;
//   · it refuses to start in CI, on Vercel or with NODE_ENV=production.
//
//   npm run trap:preview      then, in another terminal: npm start
//                             and open http://localhost:4200/?stage=traps
//
// The other stages work as they do under `npm run api`.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SOURCE_FILE, MAX_LINE, PREVIEW_MODEL, evaluate, longestLine, normOut, _setDataForTests } from '../agent-core/traps.mjs';
import { captureTrap, freezeSource, markReviewed, VERSION_PROBE } from '../agent-core/trapcapture.mjs';

const FIXTURE = PREVIEW_MODEL;
const WHY = 'Preview fixture: no model was called. This line stands in for Gemini\'s one-sentence reason.';
const PYTHON = process.env.TRAP_PYTHON || 'python3';

/** stdout of python -I <args>, or null if it did not run cleanly. */
function python(...args) {
  const r = spawnSync(PYTHON, ['-I', ...args], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && !r.error ? r.stdout : null;
}

/** A program run as a script from its own temp directory, as CI runs it. */
function runProgram(program) {
  const dir = mkdtempSync(join(tmpdir(), 'trap-preview-'));
  try {
    writeFileSync(join(dir, 'trap.py'), program);
    return python(join(dir, 'trap.py'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A stand-in GenAI client that answers in order. The real capture code
 *  checks each answer, so the fixture has the shape of a real capture. */
const scripted = (...responses) => ({ models: { async generateContent() { return responses.shift(); } } });
const reply = (parts) => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }], usageMetadata: {}, modelVersion: FIXTURE });

async function fixture() {
  const committed = JSON.parse(readFileSync(SOURCE_FILE, 'utf8'));
  // Approved in memory only: the committed file keeps John's own approval state.
  const source = freezeSource({ ...committed, approved: false });
  // The capture's own probe, so the label reads as it will ("3.11.9").
  const version = normOut(python('-c', VERSION_PROBE) ?? '').trim().split(/\s+/)[0] ?? '';
  const traps = {};
  for (const [i, t] of source.traps.entries()) {
    let out = version ? runProgram(t.program) : null;
    const real = normOut(out ?? '');
    // A placeholder whenever a local run can't stand in for the sandbox.
    if (!real || longestLine(real) > MAX_LINE || t.beliefs.some((b) => normOut(b.believed) === real)) out = `preview: ${t.id}\n`;
    const guess = i % 2 ? out : t.beliefs[0].believed;
    const client = scripted(
      reply([{ text: JSON.stringify({ stdout: guess, why: WHY }) }]),
      reply([{ executableCode: { code: t.program, language: 'PYTHON' } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: out } }]),
    );
    const entry = await captureTrap(client, t, { sandbox: version || null });
    entry.prediction.receipt.model = FIXTURE;
    entry.run.receipt.model = FIXTURE;
    traps[t.id] = { ...entry, attempts: 1 };
  }
  const meta = { model: FIXTURE, modelVersion: FIXTURE, sandbox: { python: version || null }, capturedAt: new Date().toISOString(), captures: [] };
  return { source, snapshot: markReviewed(source, { meta, traps }, { allowPreview: true }), version };
}

async function main() {
  if (process.env.CI || process.env.VERCEL || process.env.NODE_ENV === 'production') {
    console.error('trap-preview is for local development only: not starting.');
    return 1;
  }
  const { source, snapshot, version } = await fixture();
  const ev = evaluate(source, snapshot, { allowPreview: true });
  if (!ev.available) {
    console.error(`The preview fixture does not pass the gate:\n${ev.problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  _setDataForTests({ source, snapshot, preview: true });
  console.log([
    `Ran and Lied PREVIEW: ${ev.rows.length} traps from an in-memory fixture. No model is called and nothing is written.`,
    version ? `Run outputs: local Python ${version} (${PYTHON}).` : `Run outputs: placeholders (${PYTHON} did not run).`,
    'Predictions and receipts are fake and say so. Open http://localhost:4200/?stage=traps with npm start.',
  ].join('\n'));
  // The dev server shares this process's traps.mjs, so /api/trap serves the fixture.
  await import('../dev-server.mjs');
  return 0;
}

process.exitCode = await main();
