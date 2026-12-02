// Static copy vs the Ran and Lied gate: no network, no Gemini.
//   node --test brand/stage-copy.test.mjs
//
// The Ran and Lied card appears on its own once GET /api/trap serves a
// complete, reviewed capture. The page meta (src/index.html) and the social
// card (brand/og-image.html, rendered to public/og-image.png) can't follow a
// gate: they are static, and link previews and search snippets are cached for
// weeks. So they must name the stage exactly when agent-core/traps.mjs serves
// it: change them in the same commit that captures, hides or re-freezes the
// traps, and re-render the card with ./brand/build.sh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { listTraps } from '../agent-core/traps.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const live = listTraps().available === true;

const META = ['description', 'og:description', 'twitter:description', 'og:image:alt', 'twitter:image:alt'];
const NAMES_TRAPS = /Ran and Lied|Python traps?/i;

function metaCopy(html) {
  const found = new Map();
  for (const m of html.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"/g)) found.set(m[1], m[2]);
  return META.map((key) => [key, found.get(key)]);
}

test(`index.html meta counts and names the stages visitors can open (Ran and Lied is ${live ? 'live' : 'hidden'})`, () => {
  for (const [key, text] of metaCopy(read('../src/index.html'))) {
    assert.equal(typeof text, 'string', `${key} is missing`);
    if (live) {
      assert.match(text, /\bsix\b/i, `${key} should count six stages`);
      assert.match(text, NAMES_TRAPS, `${key} should name Ran and Lied`);
    } else {
      assert.match(text, /\bfive\b/i, `${key} should count five stages`);
      assert.doesNotMatch(text, /\bsix\b/i, `${key} counts a stage visitors can't see`);
      assert.doesNotMatch(text, NAMES_TRAPS, `${key} names a stage visitors can't see`);
    }
  }
});

test('the social card shows Ran and Lied only when the stage is live', () => {
  const html = read('./og-image.html');
  assert.equal(html.includes('Ran and Lied'), live, live
    ? 'name Ran and Lied on the card and run ./brand/build.sh with the reviewed capture'
    : 'the card advertises a stage visitors cannot see');
});
