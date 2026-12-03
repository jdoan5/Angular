// Which commit this backend runs, for GET /api/agent. The same code runs on
// Vercel (deployed on every push) and on Cloud Run (an image built by hand),
// and only the first follows main on its own; Catalog Watch compares what
// each one reports with main (catalog-deploys.mjs).
//
//   Vercel     VERCEL_GIT_COMMIT_SHA, a system env var of every deployment
//   Cloud Run  build-info.json, which `git archive` fills in: the repo-root
//              .gitattributes marks it export-subst, so the export the image
//              is built from carries the archived commit in place of the
//              $Format placeholders. A checkout, or an image built from a
//              plain directory upload, keeps the placeholders: unknown.
//
// Nothing secret: the repo is public, and the answer is a commit id or null.

import { readFileSync } from 'node:fs';

export const BUILD_INFO_FILE = new URL('./build-info.json', import.meta.url);

const SHA = /^[0-9a-f]{40}$/i;
const sha = (value) => (typeof value === 'string' && SHA.test(value) ? value.toLowerCase() : null);

// The file never changes while a process runs: read it once per file.
const fileCommits = new Map();

/** The commit in build-info.json, or null for the $Format placeholder, a
 *  missing or broken file, or anything that is not 40 hex characters. */
function buildInfoCommit(file) {
  const key = String(file);
  if (!fileCommits.has(key)) {
    let commit = null;
    try {
      commit = sha(JSON.parse(readFileSync(file, 'utf8'))?.commit);
    } catch {
      // Unknown, which Catalog Watch reports: no log line per instance.
    }
    fileCommits.set(key, commit);
  }
  return fileCommits.get(key);
}

/** { commit: 40 lowercase hex or null, source: 'vercel' | 'image' | null }.
 *  Vercel's env var wins: a Vercel deployment's checkout holds only the
 *  placeholders anyway. */
export function deployedCommit({ env = process.env, file = BUILD_INFO_FILE } = {}) {
  const vercel = sha(env.VERCEL_GIT_COMMIT_SHA);
  if (vercel) return { commit: vercel, source: 'vercel' };
  const image = buildInfoCommit(file);
  if (image) return { commit: image, source: 'image' };
  return { commit: null, source: null };
}
