// Reading a committed JSON file that a script is about to rewrite
// (scripts/tour-snapshot.mjs, scripts/trap-snapshot.mjs). A missing file is
// a first run. Anything else that does not read back as the expected shape
// (a merge-conflict marker, a trailing comma from a hand edit, an array
// where an object belongs) stops the script instead: both scripts write the
// whole file from what they read, so starting from "empty" would replace
// every reviewed entry, and the trap capture log, with one fresh run.
//
// Serving stays lenient on purpose (tours.mjs and traps.mjs fall back to
// live-only or hidden): a broken file must cost a stage, never the lab.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const nameOf = (file) => (file instanceof URL ? fileURLToPath(file) : String(file)).split('/').slice(-2).join('/');

/**
 * { data } when the file parses and passes `check`, { data: missing } when
 * it does not exist, else { error } naming the file and what is wrong.
 * `check(data)` returns a problem string, or null when the shape is right.
 */
export function readJsonFile(file, { missing, check = () => null }) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { data: missing };
    return { error: `${nameOf(file)} could not be read: ${err?.message ?? err}` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { error: `${nameOf(file)} is not valid JSON (${err?.message ?? err})` };
  }
  const problem = check(data);
  return problem ? { error: `${nameOf(file)}: ${problem}` } : { data };
}
