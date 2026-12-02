// Vercel serverless function: /api/trap (Ran and Lied)
//   GET /api/trap          → { available: false } until a complete, reviewed
//                            capture is committed; then { available: true,
//                            traps: [{ id, program, choices }], provenance,
//                            model, modelVersion, sandbox, capturedAt }
//   GET /api/trap?id=<id>  → one reveal: { id, title, choices, answer,
//                            prediction, run, beliefs, explanation,
//                            capturedAt, attempts };
//                            400 for a malformed id, 404 for any other
// GET only. Nothing here builds a model client or runs code: both answers
// were captured offline (scripts/trap-snapshot.mjs) and committed after
// review, so there is no POST to guard, rate-limit or pay for, and a keyless
// deploy serves the same thing.

import { listTraps, revealTrap, PUBLIC_ID } from '../agent-core/traps.mjs';

// The snapshot only changes with a deploy, and a deploy gets a fresh edge
// cache, so the edge may keep a live answer for a day. Browsers may not: a
// browser honours stale-while-revalidate too, and after the stage is hidden
// again (any capture or edit after the review stamp does that) a returning
// visitor would get the old list from their own cache, with every reveal
// then 404ing. So browsers revalidate every time (Cache-Control) and the
// day-long policy goes to the CDN alone: CDN-Cache-Control (RFC 9213) is
// what Vercel's edge caches by, and browsers ignore it. Its max-age is the
// edge's own lifetime.
const READY = { browser: 'public, max-age=0, must-revalidate', cdn: 'public, max-age=86400, stale-while-revalidate=604800' };
// Hidden is cached briefly, so the edge never holds "not yet" for long
// after the reviewed capture ships.
const HIDDEN = { browser: 'public, max-age=0, must-revalidate', cdn: 'public, max-age=60' };
const NO_STORE = { browser: 'no-store' };

function send(res, status, body, cache = NO_STORE) {
  res.setHeader('cache-control', cache.browser);
  if (cache.cdn) res.setHeader('cdn-cache-control', cache.cdn);
  res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET');
    send(res, 405, { error: 'GET only' });
    return;
  }
  try {
    // new URL, not req.query: dev-server.mjs and server.mjs have no req.query,
    // and all three servers must answer the same.
    const ids = new URL(req.url ?? '/', 'http://x').searchParams.getAll('id');
    if (!ids.length) {
      const list = listTraps();
      send(res, 200, list, list.available ? READY : HIDDEN);
      return;
    }
    if (ids.length > 1 || !PUBLIC_ID.test(ids[0])) {
      send(res, 400, { error: 'id must be one trap id from GET /api/trap' });
      return;
    }
    const reveal = revealTrap(ids[0]);
    if (!reveal) {
      send(res, 404, { error: 'unknown trap' });
      return;
    }
    send(res, 200, reveal, READY);
  } catch (err) {
    console.warn('trap GET failed:', err);
    send(res, 500, { error: 'The traps are unavailable right now.' });
  }
}
