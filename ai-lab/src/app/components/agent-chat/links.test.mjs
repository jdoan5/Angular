// Chat answer links: no network, no Angular. Node strips links.ts's types.
//   node --test src/app/components/agent-chat/links.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { linkHref, linkSegments } from './links.ts';

const hrefs = (text) => linkSegments(text).filter((s) => s.href).map((s) => s.href);

test('John\'s App Store, portfolio and GitHub pages become links, sentence punctuation stays text', () => {
  const text =
    'Get it here: https://apps.apple.com/us/app/cosmic-cadets/id6782706983?uo=4. ' +
    'All apps (https://apps.apple.com/us/developer/john-doan/id6771974020), ' +
    'the portfolio https://jdoan5.github.io/ and https://GitHub.com/JDoan5/Angular/tree/main/ai-lab!';
  assert.deepEqual(hrefs(text), [
    'https://apps.apple.com/us/app/cosmic-cadets/id6782706983?uo=4',
    'https://apps.apple.com/us/developer/john-doan/id6771974020',
    'https://jdoan5.github.io/',
    'https://github.com/JDoan5/Angular/tree/main/ai-lab',
  ]);
  // Every character survives, in order: links only re-wrap runs of the text.
  assert.equal(linkSegments(text).map((s) => s.text).join(''), text);
});

test('the portfolio at johnvdoan.com links, and the old jdoan5.github.io address still does', () => {
  assert.deepEqual(hrefs('See https://johnvdoan.com/ or https://www.johnvdoan.com/apps, once https://jdoan5.github.io/.'), [
    'https://johnvdoan.com/',
    'https://www.johnvdoan.com/apps',
    'https://jdoan5.github.io/',
  ]);
  assert.deepEqual(hrefs('https://JohnVDoan.com'), ['https://johnvdoan.com/']);
});

test('only App Store app and developer pages link, not the rest of apps.apple.com', () => {
  assert.deepEqual(hrefs('https://apps.apple.com/app/id6782706983 and https://apps.apple.com/gb/app/x/id1'), [
    'https://apps.apple.com/app/id6782706983',
    'https://apps.apple.com/gb/app/x/id1',
  ]);
  for (const url of [
    'https://apps.apple.com/',
    'https://apps.apple.com/us/story/id1',
    'https://apps.apple.com/us/app/no-id',
    'https://apps.apple.com/us/app/x/id1/extra',
    'https://apps.apple.com/a',
  ]) assert.deepEqual(hrefs(`see ${url}`), [], url);
});

test('look-alike hosts, credentials, ports, other GitHub users and non-https stay text', () => {
  const text = [
    'https://apps.apple.com.evil.com/us/app/x/id1',
    'https://evil.com/apps.apple.com/us/app/x/id1',
    'https://apps.apple.com@evil.com/us/app/x/id1',
    'https://user:pw@apps.apple.com/us/app/x/id1',
    'https://apps.apple.com:8443/us/app/x/id1',
    'https://github.com/other/repo',
    'https://github.com/jdoan5evil/x',
    'https://github.com/jdoan5/../evil',
    'https://jdoan5.github.io.evil.com/',
    'https://johnvdoan.com.evil.com/',
    'https://evil-johnvdoan.com/',
    'https://notjohnvdoan.com/',
    'https://mail.johnvdoan.com/',
    'https://johnvdoan.com@evil.com/',
    'https://johnvdoan.com:8443/',
    'http://johnvdoan.com/',
    'http://apps.apple.com/us/app/x/id1',
    'javascript:alert(1)',
  ].join(' ');
  assert.deepEqual(hrefs(text), []);
  assert.equal(linkSegments(text).map((s) => s.text).join(''), text);
});

test('markup in an answer is only ever text', () => {
  const text = 'https://apps.apple.com/us/app/x/id1"onmouseover=alert(1) <img src=x onerror=alert(1)>';
  const segs = linkSegments(text);
  assert.deepEqual(hrefs(text), ['https://apps.apple.com/us/app/x/id1']);
  assert.equal(segs.map((s) => s.text).join(''), text);
});

test('linkHref passes a tool-supplied URL only when it is a string on the allowlist', () => {
  assert.equal(linkHref('https://apps.apple.com/us/app/cosmic-cadets/id6782706983'), 'https://apps.apple.com/us/app/cosmic-cadets/id6782706983');
  assert.equal(linkHref('https://johnvdoan.com'), 'https://johnvdoan.com/');
  for (const raw of [
    null,
    undefined,
    6782706983,
    { href: 'https://apps.apple.com/us/app/x/id1' },
    '',
    'not a url',
    'javascript:alert(1)',
    'https://apps.apple.com/us/story/id1',
    'https://evil.com/us/app/x/id1',
    'http://apps.apple.com/us/app/x/id1',
  ]) assert.equal(linkHref(raw), null, String(raw));
});
