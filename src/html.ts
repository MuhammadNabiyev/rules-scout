// Dependency-free HTML -> text reduction. Good enough for rules pages (server-rendered HTML);
// it is not a general readability engine.

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...',
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', copy: '(c)', reg: '(R)', trade: '(TM)', bull: '-', middot: '-',
  euro: 'EUR', pound: 'GBP', laquo: '"', raquo: '"', times: 'x',
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ' ';
      try {
        return String.fromCodePoint(code);
      } catch {
        return ' ';
      }
    }
    const rep = NAMED_ENTITIES[body.toLowerCase()];
    return rep ?? m;
  });
}

function stripTags(s: string): string {
  return s.replace(/<[^>]*>/g, '');
}

function squash(s: string): string {
  return decodeEntities(stripTags(s)).replace(/\s+/g, ' ').trim();
}

export interface ReducedPage {
  title: string;
  description: string;
  /** headings in document order, e.g. "H2: Eligibility" */
  outline: string[];
  /** plain text, one paragraph/line per block element */
  text: string;
  /** links whose text or href look like rules/eligibility/prizes/FAQ pages */
  relevantLinks: Array<{ text: string; url: string }>;
  /** every http(s) link on the page, absolute, in document order, deduplicated (v3 uses it to know which URLs were really seen on a page) */
  anchors: Array<{ text: string; url: string }>;
}

const MAX_ANCHORS = 500;

export const LINK_HINT = /(rules?|eligib|terms|prizes?|faq|details|official|requirements?|guidelines?|submission)/i;

export function reduceHtml(html: string, baseUrl?: string): ReducedPage {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? squash(titleMatch[1] ?? '') : '';

  let description = '';
  const metaRe = /<meta\b[^>]*>/gi;
  for (const tag of html.match(metaRe) ?? []) {
    const name = /(?:name|property)\s*=\s*["'](description|og:description)["']/i.exec(tag);
    const content = /content\s*=\s*"([^"]*)"|content\s*=\s*'([^']*)'/i.exec(tag);
    if (name && content) {
      const v = decodeEntities(content[1] ?? content[2] ?? '').replace(/\s+/g, ' ').trim();
      if (v.length > description.length) description = v;
    }
  }

  const outline: string[] = [];
  const headingRe = /<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = headingRe.exec(html)) && outline.length < 60) {
    const t = squash(hm[2] ?? '');
    if (t && t.length <= 160) outline.push(`H${hm[1]}: ${t}`);
  }

  const relevantLinks: Array<{ text: string; url: string }> = [];
  const anchors: Array<{ text: string; url: string }> = [];
  const seen = new Set<string>();
  const seenAnchor = new Set<string>();
  const linkRe = /<a\b[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(html)) && anchors.length < MAX_ANCHORS) {
    const href = decodeEntities(lm[1] ?? lm[2] ?? '').trim();
    const text = squash(lm[3] ?? '');
    if (!href || href.startsWith('#') || /^(javascript|mailto|tel):/i.test(href)) continue;
    let abs = href;
    try {
      abs = baseUrl ? new URL(href, baseUrl).toString() : href;
    } catch {
      continue;
    }
    if (/^https?:/i.test(abs) && !seenAnchor.has(abs)) {
      seenAnchor.add(abs);
      anchors.push({ text: text.slice(0, 80), url: abs });
    }
    if (relevantLinks.length >= 12) continue;
    if (!LINK_HINT.test(text) && !LINK_HINT.test(href)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    relevantLinks.push({ text: text.slice(0, 80), url: abs });
  }

  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head|iframe|canvas)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(script|style)\b[\s\S]*$/gi, ' '); // unterminated script/style
  body = body
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)\s*>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|main|header|footer|nav|aside|ul|ol|li|tr|table|thead|tbody|h[1-6]|blockquote|pre|form|fieldset|details|summary|dl|dt|dd|figure|figcaption|hr)\b[^>]*>/gi, '\n');
  body = decodeEntities(stripTags(body));

  const lines = body
    .split(/\n/)
    .map((l) => l.replace(/[ \t ​]+/g, ' ').replace(/(\| )+$/, '').trim())
    .filter((l) => l.length > 0 && !/^[-|\s]+$/.test(l));
  // collapse immediate duplicate lines (nav menus repeated in mobile/desktop variants)
  const dedup: string[] = [];
  for (const l of lines) if (dedup[dedup.length - 1] !== l) dedup.push(l);

  return { title, description, outline, text: dedup.join('\n'), relevantLinks, anchors };
}
