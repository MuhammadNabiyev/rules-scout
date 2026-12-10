// extract_sections: return only the paragraphs around keyword hits from an already-reduced page.

export interface Section {
  /** 1-based line range in the cached page text */
  lines: [number, number];
  matched: string[];
  text: string;
}

export interface SectionsResult {
  sections: Section[];
  total_matches: number;
  returned_chars: number;
  truncated: boolean;
  keywords_without_hits: string[];
}

export interface SectionOptions {
  /** paragraphs of context before/after each hit */
  context?: number;
  /** hard cap on characters returned to the model */
  maxChars?: number;
  /** cap on hit lines per keyword, so one very common word cannot flood the result */
  maxHitsPerKeyword?: number;
}

function keywordRegex(k: string): RegExp {
  const esc = k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(esc, 'i');
}

export function extractSections(text: string, keywords: string[], opts: SectionOptions = {}): SectionsResult {
  const context = opts.context ?? 1;
  const maxChars = opts.maxChars ?? 6000;
  const maxHits = opts.maxHitsPerKeyword ?? 6;
  const lines = text.split('\n');
  const kws = [...new Set(keywords.map((k) => k.trim()).filter((k) => k.length >= 2))].slice(0, 20);
  const regs = kws.map((k) => ({ k, re: keywordRegex(k) }));

  const hitsByLine = new Map<number, Set<string>>();
  const counts = new Map<string, number>();
  let totalMatches = 0;
  lines.forEach((line, i) => {
    for (const { k, re } of regs) {
      if (!re.test(line)) continue;
      totalMatches++;
      const c = counts.get(k) ?? 0;
      if (c >= maxHits) continue;
      counts.set(k, c + 1);
      if (!hitsByLine.has(i)) hitsByLine.set(i, new Set());
      hitsByLine.get(i)!.add(k);
    }
  });

  // build windows around hit lines, then merge overlaps
  const windows: Array<{ start: number; end: number; matched: Set<string> }> = [];
  for (const i of [...hitsByLine.keys()].sort((a, b) => a - b)) {
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length - 1, i + context);
    const last = windows[windows.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
      hitsByLine.get(i)!.forEach((k) => last.matched.add(k));
    } else {
      windows.push({ start, end, matched: new Set(hitsByLine.get(i)) });
    }
  }

  const sections: Section[] = [];
  let used = 0;
  let truncated = false;
  for (const w of windows) {
    let body = lines.slice(w.start, w.end + 1).join('\n');
    if (body.length > 1800) body = body.slice(0, 1800) + ' [...]';
    if (used + body.length > maxChars) {
      truncated = true;
      break;
    }
    used += body.length;
    sections.push({ lines: [w.start + 1, w.end + 1], matched: [...w.matched], text: body });
  }

  return {
    sections,
    total_matches: totalMatches,
    returned_chars: used,
    truncated,
    keywords_without_hits: kws.filter((k) => !counts.has(k)),
  };
}

// ------------------------------------------------------------------------------------------------
// v3: several pages, one budget, every keyword represented

export interface PageText {
  id: string;
  text: string;
}

export interface AcrossOptions {
  /** one budget for ALL pages together */
  maxChars?: number;
  context?: number;
  maxHitsPerKeyword?: number;
  /** longest single window */
  windowChars?: number;
  /** how many digest items to keep over all pages */
  digestItems?: number;
  /** longest digest item */
  digestChars?: number;
}

export interface PageSections {
  id: string;
  sections: Section[];
  total_matches: number;
  returned_chars: number;
  truncated: boolean;
  keywords_without_hits: string[];
}

export interface AcrossResult {
  pages: PageSections[];
  /** what to keep in the history once the full result is old: key lines (a hit line plus the line after it) from the returned windows */
  digest: Array<{ page_id: string; lines: string[] }>;
}

interface Candidate {
  page: number;
  start: number;
  end: number;
  matched: Set<string>;
  body: string;
  /** hit lines of this window: the line with the line after it ("Top Prize" / "Four winners: $300 USD each") */
  hits: Array<{ line: number; keys: Set<string>; gist: string }>;
  selected: boolean;
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONEY = /[$€£]\s?\d|\d\s?(?:usd|eur|gbp)\b/i;
const DATE = new RegExp(`\\b${MONTH}\\.?\\s+\\d{1,2}\\b|\\b\\d{1,2}\\s+${MONTH}\\b|\\b20\\d\\d-\\d\\d-\\d\\d\\b`, 'i');

/** A line that states an amount or a date is what an answer is made of: it must survive digesting. A bare digit does not count. */
function valueScore(text: string): number {
  return (MONEY.test(text) ? 3 : 0) + (DATE.test(text) ? 2 : 0);
}

/**
 * v2 fills its budget in page order and stops at the first window that does not fit, so on a long page the prize
 * paragraph at the bottom was cut (found in a live v3 run). Here the budget is shared by all pages and spent in rounds:
 * first the best window of every keyword (rarest keyword first, so "prize" or "deadline" beats "rules"), then second
 * best windows, and so on, skipping windows that do not fit instead of stopping. Output is in page order.
 */
export function extractAcross(pages: PageText[], keywords: string[], opts: AcrossOptions = {}): AcrossResult {
  const context = opts.context ?? 1;
  const maxChars = opts.maxChars ?? 8000;
  const maxHits = opts.maxHitsPerKeyword ?? 6;
  const windowChars = opts.windowChars ?? 1800;
  const digestItems = opts.digestItems ?? 10;
  const digestChars = opts.digestChars ?? 260;
  const kws = [...new Set(keywords.map((k) => k.trim()).filter((k) => k.length >= 2))].slice(0, 24);
  const regs = kws.map((k) => ({ k, re: keywordRegex(k) }));

  const totals = pages.map(() => ({ total: 0, counts: new Map<string, number>() }));
  const candidates: Candidate[] = [];
  pages.forEach((pg, pi) => {
    const lines = pg.text.split('\n');
    const hitsByLine = new Map<number, Set<string>>();
    const t = totals[pi]!;
    lines.forEach((line, i) => {
      for (const { k, re } of regs) {
        if (!re.test(line)) continue;
        t.total++;
        const c = t.counts.get(k) ?? 0;
        if (c >= maxHits) continue;
        t.counts.set(k, c + 1);
        if (!hitsByLine.has(i)) hitsByLine.set(i, new Set());
        hitsByLine.get(i)!.add(k);
      }
    });
    const windows: Array<{ start: number; end: number; matched: Set<string>; hits: Candidate['hits'] }> = [];
    for (const i of [...hitsByLine.keys()].sort((a, b) => a - b)) {
      const start = Math.max(0, i - context);
      const end = Math.min(lines.length - 1, i + context);
      const last = windows[windows.length - 1];
      const ks = hitsByLine.get(i)!;
      const gist = [lines[i]!.trim(), (lines[i + 1] ?? '').trim()].filter(Boolean).join(' / ').slice(0, digestChars);
      const hit = { line: i, keys: ks, gist };
      if (last && start <= last.end + 1) {
        last.end = Math.max(last.end, end);
        ks.forEach((k) => last.matched.add(k));
        last.hits.push(hit);
      } else {
        windows.push({ start, end, matched: new Set(ks), hits: [hit] });
      }
    }
    for (const w of windows) {
      let body = lines.slice(w.start, w.end + 1).join('\n');
      if (body.length > windowChars) body = body.slice(0, windowChars) + ' [...]';
      candidates.push({ page: pi, start: w.start, end: w.end, matched: w.matched, body, hits: w.hits, selected: false });
    }
  });

  // rarest keyword first: how many windows contain it
  const windowsOf = (k: string) => candidates.filter((c) => c.matched.has(k));
  const order = kws.filter((k) => windowsOf(k).length > 0).sort((a, b) => windowsOf(a).length - windowsOf(b).length);
  let used = 0;
  const covered = new Set<string>();
  const takenInOrder: Candidate[] = [];
  const take = (c: Candidate) => {
    c.selected = true;
    takenInOrder.push(c);
    used += c.body.length;
    c.matched.forEach((k) => covered.add(k));
  };
  // densest window first (keywords per character): a tight "Submissions due: / December 27 ..." beats a long window that merely mentions "due" among ten other keywords
  const best = (k: string): Candidate | undefined =>
    windowsOf(k)
      .filter((c) => !c.selected && used + c.body.length <= maxChars)
      .sort((a, b) => b.matched.size / b.body.length - a.matched.size / a.body.length || a.page - b.page || a.start - b.start)[0];

  // round 0: every keyword gets its best window (a window may cover several keywords)
  for (const k of order) {
    if (covered.has(k)) continue;
    const c = best(k);
    if (c) take(c);
  }
  // later rounds: second-best windows, round robin, until nothing fits
  for (let progress = true; progress; ) {
    progress = false;
    for (const k of order) {
      const c = best(k);
      if (c) {
        take(c);
        progress = true;
      }
    }
  }

  const result: PageSections[] = pages.map((pg, pi) => {
    const mine = candidates.filter((c) => c.page === pi);
    const chosen = mine.filter((c) => c.selected).sort((a, b) => a.start - b.start);
    const t = totals[pi]!;
    return {
      id: pg.id,
      sections: chosen.map((c) => ({ lines: [c.start + 1, c.end + 1] as [number, number], matched: [...c.matched], text: c.body })),
      total_matches: t.total,
      returned_chars: chosen.reduce((a, c) => a + c.body.length, 0),
      truncated: mine.some((c) => !c.selected),
      keywords_without_hits: kws.filter((k) => !t.counts.has(k)),
    };
  });

  // digest, from the lines the model has seen. A line that carries a value (digits, $) outranks a plain mention: the amount
  // and the date are what must survive pruning. Every keyword (rarest first) gets its best line, then the rest by score.
  const pool = candidates.filter((c) => c.selected).flatMap((c) => c.hits.map((h) => ({ page: c.page, ...h, score: valueScore(h.gist) + h.keys.size * 0.5 })));
  const chosen = new Set<(typeof pool)[number]>();
  const cover = (k: string) =>
    pool
      .filter((h) => h.keys.has(k) && !chosen.has(h))
      .sort((a, b) => b.score - a.score || a.page - b.page || a.line - b.line)[0];
  const seenKeys = new Set<string>();
  for (const k of order) {
    if (chosen.size >= digestItems) break;
    if (seenKeys.has(k)) continue;
    const h = cover(k);
    if (h) {
      chosen.add(h);
      h.keys.forEach((x) => seenKeys.add(x));
    }
  }
  for (const h of [...pool].sort((a, b) => b.score - a.score || a.page - b.page || a.line - b.line)) {
    if (chosen.size >= digestItems) break;
    chosen.add(h);
  }
  const digest = pages
    .map((pg, pi) => ({ page_id: pg.id, lines: [...chosen].filter((h) => h.page === pi).sort((a, b) => a.line - b.line).map((h) => h.gist) }))
    .filter((d) => d.lines.length > 0);
  return { pages: result, digest };
}
