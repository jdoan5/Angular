// Guess My App's New round against the server's real round logic: no
// network (a stubbed two-app store), no model, no Angular.
//   node --test src/app/services/game-round.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { checkGuess, giveUp, loadGame, seal, unseal } from '../../../agent-core/game.mjs';
import { tokenForNewRound } from './game-round.ts';

// Two apps, so a deal that ignores the revealed one repeats it half the time.
const listing = (trackId, trackName) => ({
  wrapperType: 'software', kind: 'software', trackId, trackName, primaryGenreName: 'Education',
  releaseDate: '2026-11-01T08:00:00Z', supportedDevices: ['iPhone15-iPhone15'], description: 'An app.',
  version: '1.0', trackViewUrl: `https://apps.apple.com/us/app/id${trackId}`,
});
const APPS = [listing(101, 'Cosmic Cadets'), listing(102, 'Toehold: Sudoku Explained')];
const asked = [];
globalThis.fetch = async (url) => {
  asked.push(String(url));
  const q = new URL(String(url)).searchParams;
  const results = q.get('entity') === 'software'
    ? [{ wrapperType: 'artist' }, ...APPS]
    : APPS.filter((a) => a.trackId === Number(q.get('id')));
  return new Response(JSON.stringify({ resultCount: results.length, results }), { status: 200 });
};

/** A round the server dealt, ended the way the tools end it, and sealed as
 *  the round's 'game' event carries it ({token, over}). */
async function finishedRound(end) {
  const { state } = await loadGame('');
  state.asked = 5;
  const context = { state };
  const result = end === 'guess' ? await checkGuess({ name: state.name }, context) : giveUp({}, context);
  assert.ok(result.correct || result.revealed, end);
  return { appId: state.appId, event: { token: seal(state), over: state.over === true } };
}

test('New round keeps a token the server sealed as over, and drops one it did not', () => {
  assert.equal(tokenForNewRound('sealed', true), 'sealed');
  assert.equal(tokenForNewRound('sealed', false), '');
  assert.equal(tokenForNewRound('', false), '');
});

test('after New round on a finished round, the server never deals the app just revealed', async () => {
  for (const end of ['guess', 'give_up']) {
    for (let i = 0; i < 20; i++) {
      const { appId, event } = await finishedRound(end);
      assert.equal(event.over, true, 'a correct guess or give_up seals the round as over');
      const next = await loadGame(tokenForNewRound(event.token, event.over));
      assert.equal(next.fresh, true, 'a new round, not the old one resumed');
      assert.notEqual(next.state.appId, appId, `${end}: the revealed app was dealt again`);
    }
  }
  assert.ok(asked.every((u) => u.startsWith('https://itunes.apple.com/lookup?')), 'only the stubbed store was asked');
});

test('a token the stream never marked over would resume the revealed round, so New round drops it', async () => {
  // The browser still holds the token from before the reveal: over is false.
  const { state } = await loadGame('');
  const before = seal(state);
  const resumed = await loadGame(before);
  assert.equal(resumed.fresh, false);
  assert.equal(resumed.state.appId, state.appId, 'sending it back resumes the same secret app');
  assert.equal(tokenForNewRound(before, unseal(before).over), '');
  assert.equal((await loadGame(tokenForNewRound(before, false))).fresh, true);
});
