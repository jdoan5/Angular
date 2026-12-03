/** Which URLs in an answer become links. A file of its own, with no Angular
 *  imports, so links.test.mjs can run it under plain node --test. */

/** A run of answer text; href is set when it is an allowlisted link. */
export interface Segment {
  text: string;
  href?: string;
}

const URL_RUN = /https:\/\/[^\s<>"'`]+/g;
const TRAILING = /[.,;:!?)\]}]+$/;
// An App Store app or developer page (/us/app/cosmic-cadets/id6782706983,
// /us/developer/john-doan/id6771974020), nothing else on apps.apple.com.
const STORE_PAGE = /^\/(?:[a-z]{2}\/)?(?:app|developer)\/(?:[^/]+\/)?id\d+\/?$/;
// The portfolio moved to johnvdoan.com; jdoan5.github.io stays so answers
// and profile data that still name the old address keep their links.
const OWN_SITES = new Set(['johnvdoan.com', 'www.johnvdoan.com', 'jdoan5.github.io']);

/** John's own sites, and App Store app and developer pages. Answers can echo
 *  what a tool fetched, and reviews are written by strangers, so any other
 *  URL stays text.
 *
 *  An App Store page is allowed for ANY app, not only John's: the browser
 *  has no complete list of his app ids (the tour strip leaves some out), and
 *  such a link only ever opens Apple's own store. So a review quoting another
 *  app's store URL would still be a link; the agents' prompts forbid
 *  repeating URLs found in reviews, and this is only the second line. */
export function isLinkable(url: URL): boolean {
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const path = url.pathname.toLowerCase();
  if (url.hostname === 'apps.apple.com') return STORE_PAGE.test(path);
  return (
    OWN_SITES.has(url.hostname) ||
    (url.hostname === 'github.com' && (path === '/jdoan5' || path.startsWith('/jdoan5/')))
  );
}

/** The href for a URL a tool returned (a source card's store link), or null
 *  when it is not a string, does not parse or is not allowlisted. The server
 *  already keeps only App Store URLs; this is the browser's own check. */
export function linkHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return isLinkable(url) ? url.href : null;
  } catch {
    return null;
  }
}

/** Split answer text into plain runs and allowlisted links. The template
 *  renders each run as text, so model output never becomes markup. */
export function linkSegments(text: string): Segment[] {
  const out: Segment[] = [];
  let from = 0;
  for (const m of text.matchAll(URL_RUN)) {
    // "…id123?uo=4." or "(…)": the sentence's punctuation is not the URL's.
    const raw = m[0].replace(TRAILING, '');
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (!isLinkable(url)) continue;
    if (m.index > from) out.push({ text: text.slice(from, m.index) });
    out.push({ text: raw, href: url.href });
    from = m.index + raw.length;
  }
  if (from < text.length) out.push({ text: text.slice(from) });
  return out;
}
