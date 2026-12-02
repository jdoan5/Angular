/** GET /api/trap for Ran and Lied, shared by the stage gate in app.ts and
 *  the component. A file of its own: app.ts imports it on first load, and
 *  importing anything from ran-and-lied.ts there would pull the deferred
 *  component into the main bundle. */

/** One trap as listed: an opaque id, the program and its sorted choices.
 *  Nothing here says which choice is right, and the title (which says what
 *  happened) only comes with the reveal. */
export interface TrapCard {
  id: string;
  program: string;
  choices: string[];
}

export interface TrapList {
  available: true;
  provenance: string;
  model: string;
  modelVersion: string | null;
  sandbox: { python: string | null };
  capturedAt: string | null;
  traps: TrapCard[];
}

const PUBLIC_ID = /^t[0-9a-f]{12}$/;

const isCard = (t: any): t is TrapCard =>
  typeof t?.id === 'string' &&
  PUBLIC_ID.test(t.id) &&
  typeof t.program === 'string' &&
  Array.isArray(t.choices) &&
  t.choices.length >= 2 &&
  t.choices.length <= 4 &&
  t.choices.every((c: unknown) => typeof c === 'string');

/** The list only when the server says the stage is live: anything else
 *  (available:false, an error page, a malformed body) keeps it hidden. */
function asList(d: any): TrapList | null {
  if (d?.available !== true || !Array.isArray(d.traps)) return null;
  const traps = d.traps.filter(isCard);
  if (!traps.length || typeof d.provenance !== 'string') return null;
  return { ...d, traps };
}

let pending: Promise<TrapList | null> | null = null;

/** The live list, or null while the stage is hidden. One request per page
 *  load; a failure is not kept, so a later call asks again. */
export function trapList(): Promise<TrapList | null> {
  pending ??= fetch('/api/trap')
    .then((res) => (res.ok ? res.json() : null))
    .then(asList, () => null)
    .then((list) => {
      if (!list) pending = null;
      return list;
    });
  return pending;
}

/** The stage gate: true only once a complete, reviewed capture is served. */
export const trapsReady = (): Promise<boolean> => trapList().then((list) => list !== null);
