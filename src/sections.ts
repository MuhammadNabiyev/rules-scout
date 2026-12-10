// extract_sections: return only the paragraphs around keyword hits from an already-reduced page.

export interface Section {
  /** 1-based line range in the cached page text */
  lines: [number, number];
  matched: string[];
  text: string;
}

export interface HitLine {
  line_no: number;
  text: string;
  matched: string[];
}

export interface SectionsResult {
  sections: Section[];
  /** only with includeHitLines: the lines that contain a keyword (not their context), for building digests */
  hit_lines?: HitLine[];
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
  /** also return the keyword-bearing lines on their own (v3 uses them to digest old tool results) */
  includeHitLines?: boolean;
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

  const hitLines: HitLine[] | undefined = opts.includeHitLines
    ? [...hitsByLine.entries()].sort((a, b) => a[0] - b[0]).map(([i, ks]) => ({ line_no: i + 1, text: lines[i] as string, matched: [...ks] }))
    : undefined;

  return {
    sections,
    ...(hitLines ? { hit_lines: hitLines } : {}),
    total_matches: totalMatches,
    returned_chars: used,
    truncated,
    keywords_without_hits: kws.filter((k) => !counts.has(k)),
  };
}
