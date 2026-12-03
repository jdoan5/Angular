/** The receipts under an answer, built from the `sources` each tool-end event
 *  carried. A file of its own with no runtime imports, so sources.test.mjs
 *  runs it under plain node --test. For the same reason the link check comes
 *  in as an argument (links.ts's linkHref): node can't resolve './links'.
 *
 *  Only the fields named here ever reach the page, each one as text, so
 *  anything else a source carries (a stray review title, say) is dropped. */
import type { RadarStatus, ToolTraceStep } from '../../services/agent.service';

/** One deduplicated line in the "Sources (n)" disclosure. */
export interface SourceLine {
  key: string;
  kind: 'app' | 'catalog' | 'radar' | 'feed';
  /** What kind of source it is: "Review Radar gold snapshot". */
  label: string;
  /** The app it is about, or ''. */
  title: string;
  /** An allowlisted App Store link for the title, or null. */
  href: string | null;
  detail: string;
  /** A snapshot old enough to say so (radar only). */
  stale: boolean;
}

/** A finished Guess My App round: the app, and how the round ended. */
export interface Reveal {
  name: string;
  href: string | null;
  outcome: 'guessed' | 'gave_up';
  /** "Guessed in 7 questions" / "Revealed after 20 questions". */
  text: string;
}

export interface Receipts {
  lines: SourceLine[];
  reveal: Reveal | null;
}

export type Linker = (raw: unknown) => string | null;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

// Grouped, so "512,345 ratings" reads at a glance.
const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const text = (v: unknown): string =>
  typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
const whole = (v: unknown): number | null => (Number.isInteger(v) && (v as number) >= 0 ? (v as number) : null);

/** "Nov 6" this year, "Nov 6, 2025" otherwise (or always, with withYear);
 *  '' for anything that is not a YYYY-MM-DD date (a full ISO timestamp is
 *  read by its date). Read as a calendar day, never through the visitor's
 *  time zone, which could move it. */
export function shortDate(iso: unknown, now: Date = new Date(), withYear = false): string {
  const m = typeof iso === 'string' ? ISO_DAY.exec(iso) : null;
  const month = m ? MONTHS[Number(m[2]) - 1] : undefined;
  if (!m || !month) return '';
  const day = `${month} ${Number(m[3])}`;
  return !withYear && Number(m[1]) === now.getUTCFullYear() ? day : `${day}, ${m[1]}`;
}

/** The server's age_days in words: "today", "1 day old", "25 days old". */
export function ageText(days: number): string {
  return days === 0 ? 'today' : `${plural(days, 'day')} old`;
}

/** The Analyst's empty-state chip: "Review Radar data as of Dec 2 · today". */
export function radarChip(status: RadarStatus | null, now: Date = new Date()): { text: string; stale: boolean } | null {
  const day = status ? shortDate(status.as_of, now) : '';
  const age = whole(status?.age_days);
  if (!status || !day || age === null) return null;
  return { text: `Review Radar data as of ${day} · ${ageText(age)}`, stale: status.stale === true };
}

const range = (pair: unknown, fmt: (v: unknown) => string, sep: string): string => {
  if (!Array.isArray(pair) || pair.length !== 2) return '';
  const [a, b] = [fmt(pair[0]), fmt(pair[1])];
  if (!a || !b) return '';
  return a === b ? a : `${a}${sep}${b}`;
};

const version = (v: unknown) => text(v).replace(/^v/i, '');

/** A feed's oldest and newest review days. When either is not this year,
 *  both ends get their year: "Oct 1, 2025 – Dec 1" read as two months when
 *  it spanned fourteen (most-helpful reviews are often years old). */
function dateRange(pair: unknown, now: Date): string {
  const thisYear = String(now.getUTCFullYear());
  const years = Array.isArray(pair) ? pair.map((d) => (typeof d === 'string' ? ISO_DAY.exec(d)?.[1] : '')) : [];
  const withYear = years.some((y) => y !== thisYear);
  return range(pair, (d) => shortDate(d, now, withYear), ' – ');
}

/** One source as a disclosure line, or null for a kind this page does not
 *  show (a reveal is a card, not a line) or a malformed one. `names` maps
 *  app ids to the names this answer's app cards gave them. */
function lineOf(src: Record<string, unknown>, link: Linker, now: Date, names: Map<string, string>): SourceLine | null {
  switch (src['kind']) {
    case 'app': {
      const name = text(src['name']);
      if (!name) return null;
      const v = version(src['version']);
      const r = src['rating'];
      const rating = typeof r === 'number' && Number.isFinite(r) ? r : null;
      const ratings = whole(src['ratingCount']) ?? 0;
      const stars = rating !== null && ratings > 0
        ? `${Math.round(rating * 10) / 10}★ from ${plural(ratings, 'rating')}`
        : 'no ratings yet';
      return {
        key: `app:${text(src['appId']) || name}`,
        kind: 'app',
        label: 'App Store listing',
        title: name,
        href: link(src['url']),
        detail: [v ? `v${v}` : '', stars].filter(Boolean).join(' · '),
        stale: false,
      };
    }
    case 'catalog': {
      const apps = whole(src['count']);
      if (apps === null) return null;
      return {
        key: `catalog:${apps}`,
        kind: 'catalog',
        label: "John's App Store catalog",
        title: '',
        href: null,
        detail: `${plural(apps, 'app')}, read live`,
        stale: false,
      };
    }
    case 'radar': {
      const day = shortDate(src['as_of'], now);
      const age = whole(src['age_days']);
      if (!day || age === null) return null;
      const stale = src['stale'] === true;
      const lastGood = src['fetch_error'] === true;
      return {
        key: `radar:${src['as_of']}:${age}:${stale}:${lastGood}`,
        kind: 'radar',
        label: 'Review Radar gold snapshot',
        title: '',
        href: null,
        detail: `as of ${day} · ${ageText(age)}${lastGood ? ' · last good copy' : ''}`,
        stale,
      };
    }
    case 'feed': {
      // get_app_reviews returns only an id; name it from this answer's app
      // cards when one matches, else by its store id.
      const id = text(src['appId']);
      const app = text(src['app']) || names.get(id) || (id ? `App Store id ${id}` : '');
      const read = whole(src['count']);
      if (!app || read === null) return null;
      const byStars = (src['byStars'] ?? {}) as Record<string, unknown>;
      const stars = [1, 2, 3, 4, 5]
        .map((s) => [s, whole(byStars[String(s)]) ?? 0] as const)
        .filter(([, n]) => n > 0)
        .map(([s, n]) => `${s}★ ${count(n)}`);
      const sort = src['sort'] === 'mostHelpful' ? 'most helpful' : src['sort'] === 'mostRecent' ? 'most recent' : '';
      const page = whole(src['page']);
      const max = whole(src['max_rating']);
      const versions = range(src['versions'], version, '–');
      const detail = [
        read ? `${plural(read, 'review')} read` : 'no reviews came back',
        max !== null && max >= 1 && max < 5 ? `${max}★ and under only` : '',
        ...stars,
        versions ? `v${versions}` : '',
        dateRange(src['dates'], now),
        sort,
        page !== null && page > 1 ? `page ${page}` : '',
      ].filter(Boolean).join(' · ');
      return { key: `feed:${app}:${detail}`, kind: 'feed', label: 'Live App Store reviews', title: app, href: null, detail, stale: false };
    }
    default:
      return null;
  }
}

function revealOf(src: Record<string, unknown>, link: Linker): Reveal | null {
  const name = text(src['name']);
  const used = whole(src['questionsUsed']);
  const outcome = src['outcome'];
  if (!name || (outcome !== 'guessed' && outcome !== 'gave_up')) return null;
  // Without a count the card still names the app; it just can't say how fast.
  const said = outcome === 'guessed'
    ? (used ? `Guessed in ${plural(used, 'question')}` : 'Guessed it')
    : (used ? `Revealed after ${plural(used, 'question')}` : 'Revealed');
  return { name, href: link(src['url']), outcome, text: said };
}

/** Everything the steps' sources say, deduplicated in trace order (three
 *  snapshot tools on one export are one line), or null when there is
 *  nothing to show. */
export function receiptsOf(trace: readonly ToolTraceStep[] | undefined, link: Linker, now: Date = new Date()): Receipts | null {
  const sources: Record<string, unknown>[] = [];
  for (const step of trace ?? []) {
    if (!Array.isArray(step?.sources)) continue;
    for (const raw of step.sources) {
      if (raw && typeof raw === 'object') sources.push(raw as unknown as Record<string, unknown>);
    }
  }
  const names = new Map<string, string>();
  for (const src of sources) {
    if (src['kind'] === 'app' && text(src['appId']) && text(src['name'])) names.set(text(src['appId']), text(src['name']));
  }
  const lines = new Map<string, SourceLine>();
  let reveal: Reveal | null = null;
  for (const src of sources) {
    if (src['kind'] === 'reveal') {
      reveal = revealOf(src, link) ?? reveal;
      continue;
    }
    const line = lineOf(src, link, now, names);
    if (line && !lines.has(line.key)) lines.set(line.key, line);
  }
  return lines.size || reveal ? { lines: [...lines.values()], reveal } : null;
}

/** The one sentence the status region adds after an answer, so a screen
 *  reader hears about the receipts once, when the answer is done. */
export function receiptsSpoken(r: Receipts | null): string {
  if (!r) return '';
  const parts: string[] = [];
  if (r.reveal) parts.push(`The app was ${r.reveal.name}. ${r.reveal.text}.`);
  if (r.lines.length) parts.push(`${plural(r.lines.length, 'source')} listed under the answer.`);
  return parts.join(' ');
}

/** The status region's text from its parts (the answer, then the receipts
 *  sentence), each but the last ended as a sentence so a screen reader
 *  pauses between them. An answer ending in a URL ran on into "4 sources
 *  listed…" and was read as part of the link. */
export function spokenText(...parts: string[]): string {
  const said = parts.map((p) => p.trim()).filter(Boolean);
  return said.map((p, i) => (i < said.length - 1 && !/[.!?…]["'”’)\]]*$/.test(p) ? `${p}.` : p)).join(' ');
}
