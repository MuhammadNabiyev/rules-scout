// v3: which URLs may fetch_pages request? The model must not construct URLs. A live run invented
// "https://dev.to/sentry-agent-tracing-challenge-contest-rules" and a github path, got not_found twice and never
// fetched the real rules pages that sat in the first result's relevant_links.
// Allowed: the URL the user gave, pages already fetched, links that look like rules/terms/eligibility pages on a fetched
// page (any host), and any other link to the same site seen on a fetched page.
import { LINK_HINT } from '../html.ts';
import { normalizeUrlKey, type PageStore, type StoredPage } from './pages.ts';

export interface RulesLink {
  text: string;
  url: string;
  /** page_id of the page the link was seen on */
  found_on: string;
}

const STRONG = /(rules?|terms|eligib|official|guidelines?|requirements?|conditions|regulations?)/i;
const MAX_LISTED = 8;
const MAX_URL_CHARS = 200;

function host(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** all hinted links of all fetched pages, best first, without the ones already fetched */
function hintedLinks(store: PageStore): Array<RulesLink & { score: number }> {
  const out: Array<RulesLink & { score: number }> = [];
  const seen = new Set<string>();
  for (const p of store.list()) {
    for (const a of p.anchors ?? []) {
      const path = pathOf(a.url);
      const textStrong = STRONG.test(a.text);
      const pathStrong = STRONG.test(path);
      if (!textStrong && !pathStrong && !LINK_HINT.test(a.text) && !LINK_HINT.test(path)) continue;
      const key = normalizeUrlKey(a.url);
      if (seen.has(key)) continue;
      seen.add(key);
      const score = (textStrong ? 4 : 0) + (host(a.url) === host(p.finalUrl) ? 2 : 0) + (pathStrong ? 1 : 0);
      out.push({ text: a.text, url: a.url, found_on: p.id, score });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

/** The links worth fetching next (not yet fetched), best first, short URLs only. Listed at the top of every fetch_pages result. */
export function rulesLinks(store: PageStore): RulesLink[] {
  return hintedLinks(store)
    .filter((l) => l.url.length <= MAX_URL_CHARS && !store.findByUrl(l.url))
    .slice(0, MAX_LISTED)
    .map(({ text, url, found_on }) => ({ text, url, found_on }));
}

function sameSiteSeen(p: StoredPage, key: string): boolean {
  const h = host(p.finalUrl);
  return (p.anchors ?? []).some((a) => host(a.url) === h && normalizeUrlKey(a.url) === key);
}

export type Discovery = { allowed: true; via: 'input_url' | 'already_fetched' | 'rules_link' | 'same_site_link' } | { allowed: false };

export function discoveryDecision(store: PageStore, url: string, startUrl: string): Discovery {
  const key = normalizeUrlKey(url);
  if (key === normalizeUrlKey(startUrl) || key === normalizeUrlKey(startUrl.replace(/([^:])\/{2,}/g, '$1/'))) return { allowed: true, via: 'input_url' };
  if (store.findByUrl(url)) return { allowed: true, via: 'already_fetched' };
  if (hintedLinks(store).some((l) => normalizeUrlKey(l.url) === key)) return { allowed: true, via: 'rules_link' };
  if (store.list().some((p) => sameSiteSeen(p, key))) return { allowed: true, via: 'same_site_link' };
  return { allowed: false };
}
