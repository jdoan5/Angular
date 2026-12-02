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
    url.hostname === 'jdoan5.github.io' ||
    (url.hostname === 'github.com' && (path === '/jdoan5' || path.startsWith('/jdoan5/')))
  );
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
