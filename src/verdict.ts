// Verdict schema, evidence enforcement ("every claim needs a verbatim quote from a page we actually fetched").

import { z } from 'zod';

export const TRI = z.enum(['yes', 'no', 'unknown']);
export const PRIZE_KIND = z.enum(['cash', 'non_cash', 'mixed', 'none', 'unknown']);
export type Tri = z.infer<typeof TRI>;
export type PrizeKind = z.infer<typeof PRIZE_KIND>;

const ev = {
  evidence_quote: z.string().nullish(),
  source_url: z.string().nullish(),
};

export const RawVerdictSchema = z.object({
  eligible_country: z.object({ value: TRI, ...ev }),
  solo_allowed: z.object({ value: TRI, ...ev }),
  students_only: z.object({ value: TRI, ...ev }),
  cash_prize: z.object({
    kind: PRIZE_KIND,
    total_usd: z.number().nonnegative().nullish(),
    amounts_text: z.string().nullish(),
    ...ev,
  }),
  deadline: z.object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
    time: z.string().nullish(),
    timezone: z.string().nullish(),
    ...ev,
  }),
  what_to_submit: z.object({ items: z.array(z.string()).default([]), ...ev }),
  red_flags: z.array(z.object({ flag: z.string(), ...ev })).default([]),
  summary: z.string().nullish(),
});
export type RawVerdict = z.infer<typeof RawVerdictSchema>;

/** Model-facing JSON Schema for the `finish` tool (hand-written: Gemini accepts a JSON-Schema subset, no nullable unions). */
const evidenceProps = {
  evidence_quote: {
    type: 'string',
    description: 'Short VERBATIM quote (max ~300 chars) copied from the fetched page that supports this claim. Omit only if the value is "unknown".',
  },
  source_url: { type: 'string', description: 'URL of the page the quote was copied from (the page url returned by the tools).' },
};

export function finishJsonSchema(strict: boolean): Record<string, unknown> {
  const tri = (what: string) => ({
    type: 'object',
    description: what,
    properties: { value: { type: 'string', enum: ['yes', 'no', 'unknown'] }, ...evidenceProps },
    required: strict ? ['value', 'evidence_quote', 'source_url'] : ['value'],
  });
  return {
    type: 'object',
    properties: {
      eligible_country: tri('Is the entrant\'s country eligible to enter and to receive prizes?'),
      solo_allowed: tri('May an individual enter alone (no team)?'),
      students_only: tri('Is the contest restricted to students?'),
      cash_prize: {
        type: 'object',
        description: 'Prize money. "cash" only for real money; credits, swag, subscriptions are "non_cash".',
        properties: {
          kind: { type: 'string', enum: ['cash', 'non_cash', 'mixed', 'none', 'unknown'] },
          total_usd: { type: 'number', description: 'Total cash prize pool in USD, only if stated or directly computable from the quote.' },
          amounts_text: { type: 'string', description: 'Amounts per place as written on the page, e.g. "1st $1,000; 2nd $1,000; 3rd $1,000".' },
          ...evidenceProps,
        },
        required: strict ? ['kind', 'evidence_quote', 'source_url'] : ['kind'],
      },
      deadline: {
        type: 'object',
        description: 'Final submission deadline.',
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD in the timezone given on the page.' },
          time: { type: 'string', description: 'HH:MM, 24h, if stated.' },
          timezone: { type: 'string', description: 'Timezone as stated (e.g. "PT", "UTC", "GMT+4"). Omit if the page does not say.' },
          ...evidenceProps,
        },
        required: strict ? ['evidence_quote', 'source_url'] : [],
      },
      what_to_submit: {
        type: 'object',
        properties: {
          items: { type: 'array', items: { type: 'string' }, description: 'Required deliverables, one short string each.' },
          ...evidenceProps,
        },
        required: strict ? ['items', 'evidence_quote', 'source_url'] : ['items'],
      },
      red_flags: {
        type: 'array',
        description: 'Things an entrant should worry about (IP assignment, fees, unclear eligibility, vague prizes...). Empty array if none found.',
        items: {
          type: 'object',
          properties: { flag: { type: 'string' }, ...evidenceProps },
          required: strict ? ['flag', 'evidence_quote', 'source_url'] : ['flag'],
        },
      },
      summary: { type: 'string', description: 'One or two sentences.' },
    },
    required: ['eligible_country', 'solo_allowed', 'students_only', 'cash_prize', 'deadline', 'what_to_submit', 'red_flags'],
  };
}

// ---------------------------------------------------------------------------------------------
// Normalised output

export type ClaimStatus = 'verified' | 'unverified' | 'unchecked';

export interface Evidence {
  quote: string;
  source_url: string;
}

interface ClaimMeta {
  /** verified = quote found in a fetched page; unverified = forced down / unknown; unchecked = v1, no validation */
  status: ClaimStatus;
  evidence: Evidence | null;
  /** why a claim was forced to unverified */
  reason?: string;
  /** what the model originally claimed, kept for transparency when forced down */
  claimed?: unknown;
  /** audit only (mode "none"): does the quote really occur in a fetched page? Does not change `status`. */
  quote_found?: boolean;
  /** v3 only: the quote was found only after ignoring formatting (bullets, markdown, quote marks, line breaks, " / " joins). Absent = exact match. */
  match?: 'formatting_tolerant';
}

/** v3 only: a claim that was forced to unverified, with what the model quoted and the most similar text on the fetched pages (for diagnosis, never used to accept a claim) */
export interface RejectedQuote {
  path: string;
  reason: string;
  claimed_quote: string | null;
  claimed_source_url: string | null;
  best_match: BestMatch | null;
}

export interface BestMatch {
  url: string;
  snippet: string;
  /** share of the quote's words that occur in the snippet, 0 to 1 */
  overlap: number;
}

export interface TriClaim extends ClaimMeta {
  value: Tri;
}

export interface Verdict {
  eligible_country: TriClaim;
  solo_allowed: TriClaim;
  students_only: TriClaim;
  cash_prize: ClaimMeta & { kind: PrizeKind; total_usd: number | null; amounts_text: string | null };
  deadline: ClaimMeta & { date: string | null; time: string | null; timezone: string | null };
  what_to_submit: ClaimMeta & { items: string[] };
  red_flags: Array<ClaimMeta & { flag: string }>;
  summary: string | null;
  validation: {
    mode: 'enforced' | 'none';
    forced_unverified: string[];
    /** mode "none" only: how many quotes were given and how many of them actually occur in a fetched page */
    audit?: { claims_with_quote: number; quotes_found: number };
    /** v3 only */
    matcher?: 'formatting_tolerant';
    /** v3 only: one entry per forced claim, with the claimed quote and the best-matching page snippet */
    rejected?: RejectedQuote[];
  };
}

export interface CorpusPage {
  url: string;
  text: string;
}

export function normalizeForMatch(s: string): string {
  return s
    .normalize('NFKC')
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function normalizeUrl(u: string): string {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.toString().replace(/\/$/, '').toLowerCase();
  } catch {
    return u.trim().replace(/\/$/, '').toLowerCase();
  }
}

/** Fragments of a quote split on "..." / ellipsis, so models may elide the middle of a sentence. */
function quoteFragments(quote: string): string[] {
  return normalizeForMatch(quote)
    .split(/\.{3,}|…|\[\.{3}\]/)
    .map((f) => f.replace(/^[\s"'.,;:-]+|[\s"'.,;:-]+$/g, ''))
    .filter((f) => f.length > 0);
}

export interface EvidenceCheck {
  ok: boolean;
  reason?: 'no_evidence' | 'quote_too_short' | 'quote_not_found';
  evidence?: Evidence;
  /** true when the model's source_url did not match the page the quote was actually found on */
  source_corrected?: boolean;
  /** set when the exact check failed and the formatting-tolerant one passed */
  match?: 'formatting_tolerant';
}

// ---------------------------------------------------------------------------------------------
// v3 matcher: the same "does this text occur on a fetched page" test, but blind to formatting. It never compares meaning:
// both sides go through the same normalisation and the quote still has to be a contiguous run of the page text.

/**
 * Formatting-only normalisation, applied to the quote and to the page text alike: case, whitespace and line breaks, curly vs straight
 * quotes and dashes, quote marks of any kind, list/heading/blockquote markers at the start of a line, markdown emphasis and code ticks,
 * table pipes, HTML tags, a " / " that joins two lines (digests), and the spaces around punctuation (`key: "v"` vs `key:"v"`).
 */
export function looseNormalize(s: string): string {
  const lines = s
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/\s+\/\s+/g, '\n')
    .split(/\r?\n/);
  return lines
    .map((l) => l.replace(/^\s*(?:[-*+\u2022\u00B7\u25AA\u25CF\u25E6\u2023]|\d{1,3}[.)]|#{1,6}|>)\s+/, ''))
    .join(' ')
    .replace(/[*`"|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([:;,.!?)\]}%])/g, '$1')
    .replace(/([(\[{$:])\s+/g, '$1')
    .trim()
    .toLowerCase();
}

/** Fragments of a quote around "...", "…", "[...]" and "[…]", each loosely normalised; they must occur in this order. */
function looseFragments(quote: string): string[] {
  return quote
    .split(/\[\s*(?:\.{3}|\u2026)\s*\]|\.{3,}|\u2026/)
    .map((f) => looseNormalize(f).replace(/^[\s"'.,;:-]+|[\s"'.,;:-]+$/g, ''))
    .filter((f) => f.length > 0);
}

function occursInOrder(text: string, frags: string[]): boolean {
  let pos = 0;
  for (const f of frags) {
    const i = text.indexOf(f, pos);
    if (i < 0) return false;
    pos = i + f.length;
  }
  return true;
}

const WORD = /[\p{L}\p{N}$%]+/gu;

/** The page window (one line or two consecutive lines) that shares the most words with the quote. Diagnostic only. */
export function bestMatchingSnippet(quote: string, corpus: CorpusPage[], minOverlap = 0.25): BestMatch | null {
  const words = new Set(looseNormalize(quote).match(WORD) ?? []);
  if (words.size === 0) return null;
  let best: { url: string; text: string; overlap: number } | null = null;
  for (const p of corpus) {
    const lines = p.text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const w of [lines[i]!, i + 1 < lines.length ? `${lines[i]} ${lines[i + 1]}` : null]) {
        if (!w) continue;
        const have = new Set(looseNormalize(w).match(WORD) ?? []);
        let hit = 0;
        for (const x of words) if (have.has(x)) hit++;
        const overlap = hit / words.size;
        if (!best || overlap > best.overlap || (overlap === best.overlap && w.length < best.text.length)) best = { url: p.url, text: w, overlap };
      }
    }
  }
  if (!best || best.overlap < minOverlap) return null;
  let snippet = best.text.replace(/\s+/g, ' ').trim();
  if (snippet.length > 300) {
    const first = [...words].map((x) => snippet.toLowerCase().indexOf(x)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
    const start = Math.max(0, first - 100);
    snippet = `${start > 0 ? '...' : ''}${snippet.slice(start, start + 300)}...`;
  }
  return { url: best.url, snippet, overlap: Math.round(best.overlap * 100) / 100 };
}

export const MIN_QUOTE_CHARS = 8;

export function checkEvidence(
  quote: string | null | undefined,
  sourceUrl: string | null | undefined,
  corpus: CorpusPage[],
  opts: { tolerant?: boolean } = {},
): EvidenceCheck {
  if (!opts.tolerant) return checkEvidenceExact(quote, sourceUrl, corpus);
  // v3: fragments (around "...") must occur in order; first as written, then ignoring formatting
  const q = (quote ?? '').trim();
  if (!q) return { ok: false, reason: 'no_evidence' };
  const frags = quoteFragments(q);
  if (frags.length === 0 || frags.some((f) => f.length < 4) || frags.join('').length < MIN_QUOTE_CHARS) return { ok: false, reason: 'quote_too_short' };
  const wanted = sourceUrl ? normalizeUrl(sourceUrl) : null;
  const pick = (norm: Array<{ url: string; text: string }>, ordered: string[]) => {
    const found = (p: { text: string }) => occursInOrder(p.text, ordered);
    const named = wanted ? norm.find((p) => normalizeUrl(p.url) === wanted && found(p)) : undefined;
    const hit = named ?? norm.find(found);
    return hit ? { hit, corrected: !named } : null;
  };
  const exact = pick(corpus.map((p) => ({ url: p.url, text: normalizeForMatch(p.text) })), frags);
  if (exact) return { ok: true, evidence: { quote: q, source_url: exact.hit.url }, source_corrected: exact.corrected };
  const lf = looseFragments(q);
  if (lf.length === 0 || lf.some((f) => f.length < 4) || lf.join('').length < MIN_QUOTE_CHARS) return { ok: false, reason: 'quote_not_found' };
  const loose = pick(corpus.map((p) => ({ url: p.url, text: looseNormalize(p.text) })), lf);
  if (loose) return { ok: true, evidence: { quote: q, source_url: loose.hit.url }, source_corrected: loose.corrected, match: 'formatting_tolerant' };
  return { ok: false, reason: 'quote_not_found' };
}

function checkEvidenceExact(quote: string | null | undefined, sourceUrl: string | null | undefined, corpus: CorpusPage[]): EvidenceCheck {
  const q = (quote ?? '').trim();
  if (!q) return { ok: false, reason: 'no_evidence' };
  const frags = quoteFragments(q);
  if (frags.length === 0 || frags.some((f) => f.length < 4) || frags.join('').length < MIN_QUOTE_CHARS) {
    return { ok: false, reason: 'quote_too_short' };
  }
  const norm = corpus.map((p) => ({ url: p.url, text: normalizeForMatch(p.text) }));
  const wanted = sourceUrl ? normalizeUrl(sourceUrl) : null;
  const found = (p: { text: string }) => frags.every((f) => p.text.includes(f));
  // prefer the page the model named; otherwise any page that really contains the quote
  const named = wanted ? norm.find((p) => normalizeUrl(p.url) === wanted && found(p)) : undefined;
  const hit = named ?? norm.find(found);
  if (!hit) return { ok: false, reason: 'quote_not_found' };
  return { ok: true, evidence: { quote: q, source_url: hit.url }, source_corrected: !named };
}

export interface NormalizeOptions {
  mode: 'enforced' | 'none';
  corpus: CorpusPage[];
  /** v3: formatting-tolerant matching, and a `validation.rejected` log (claimed quote + best-matching snippet) for every forced claim */
  tolerant?: boolean;
}

export function normalizeVerdict(raw: RawVerdict, opts: NormalizeOptions): Verdict {
  const forced: string[] = [];
  const audit = { claims_with_quote: 0, quotes_found: 0 };
  const enforce = opts.mode === 'enforced';
  const tolerant = enforce && opts.tolerant === true;
  const rejected: RejectedQuote[] = [];

  /** Returns the claim meta, and whether the claimed value may stay. */
  function judge(path: string, hasClaim: boolean, quote?: string | null, url?: string | null): { keep: boolean; meta: ClaimMeta } {
    if (!enforce) {
      const q = (quote ?? '').trim();
      let found: boolean | undefined;
      if (q) {
        found = checkEvidence(q, url, opts.corpus).ok;
        audit.claims_with_quote += 1;
        if (found) audit.quotes_found += 1;
      }
      return {
        keep: true,
        meta: { status: 'unchecked', evidence: q ? { quote: q, source_url: url ?? '' } : null, ...(found !== undefined ? { quote_found: found } : {}) },
      };
    }
    if (!hasClaim) {
      return { keep: true, meta: { status: 'unverified', evidence: null, reason: 'reported_unknown' } };
    }
    const check = checkEvidence(quote, url, opts.corpus, { tolerant });
    if (check.ok && check.evidence) {
      return {
        keep: true,
        meta: { status: 'verified', evidence: check.evidence, ...(check.source_corrected ? { reason: 'source_url_corrected' } : {}), ...(check.match ? { match: check.match } : {}) },
      };
    }
    forced.push(path);
    if (tolerant) {
      const q = (quote ?? '').trim();
      rejected.push({ path, reason: check.reason ?? 'no_evidence', claimed_quote: q || null, claimed_source_url: url?.trim() || null, best_match: q ? bestMatchingSnippet(q, opts.corpus) : null });
    }
    return { keep: false, meta: { status: 'unverified', evidence: null, reason: check.reason ?? 'no_evidence' } };
  }

  const tri = (path: string, c: RawVerdict['eligible_country']): TriClaim => {
    const j = judge(path, c.value !== 'unknown', c.evidence_quote, c.source_url);
    return j.keep ? { value: c.value, ...j.meta } : { value: 'unknown', ...j.meta, claimed: c.value };
  };

  const cp = raw.cash_prize;
  const cpJ = judge('cash_prize', cp.kind !== 'unknown', cp.evidence_quote, cp.source_url);
  const cash_prize: Verdict['cash_prize'] = cpJ.keep
    ? { kind: cp.kind, total_usd: cp.total_usd ?? null, amounts_text: cp.amounts_text ?? null, ...cpJ.meta }
    : { kind: 'unknown', total_usd: null, amounts_text: null, ...cpJ.meta, claimed: { kind: cp.kind, total_usd: cp.total_usd ?? null } };

  const dl = raw.deadline;
  const dlHas = Boolean(dl.date || dl.time);
  const dlJ = judge('deadline', dlHas, dl.evidence_quote, dl.source_url);
  const deadline: Verdict['deadline'] = dlJ.keep
    ? { date: dl.date ?? null, time: dl.time ?? null, timezone: dl.timezone ?? null, ...dlJ.meta }
    : { date: null, time: null, timezone: null, ...dlJ.meta, claimed: { date: dl.date ?? null, time: dl.time ?? null, timezone: dl.timezone ?? null } };

  const ws = raw.what_to_submit;
  const wsJ = judge('what_to_submit', ws.items.length > 0, ws.evidence_quote, ws.source_url);
  const what_to_submit: Verdict['what_to_submit'] = wsJ.keep
    ? { items: ws.items, ...wsJ.meta }
    : { items: [], ...wsJ.meta, claimed: ws.items };

  const red_flags: Verdict['red_flags'] = raw.red_flags.map((f, i) => {
    const j = judge(`red_flags[${i}]`, true, f.evidence_quote, f.source_url);
    // a red flag without evidence stays visible (it is a warning) but is labelled unverified
    return { flag: f.flag, ...j.meta };
  });

  return {
    eligible_country: tri('eligible_country', raw.eligible_country),
    solo_allowed: tri('solo_allowed', raw.solo_allowed),
    students_only: tri('students_only', raw.students_only),
    cash_prize,
    deadline,
    what_to_submit,
    red_flags,
    summary: raw.summary ?? null,
    validation: { mode: opts.mode, forced_unverified: forced, ...(enforce ? {} : { audit }), ...(tolerant ? { matcher: 'formatting_tolerant' as const, rejected } : {}) },
  };
}

/**
 * v1 "validation": best-effort coercion, never rejects. Fields that do not parse become "unknown"/empty.
 */
export function coerceLoose(args: unknown): RawVerdict {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const fallbackTri = { value: 'unknown' as const };
  const pick = <T>(schema: z.ZodType<T>, key: string, fallback: T): T => {
    const r = schema.safeParse(a[key]);
    return r.success ? r.data : fallback;
  };
  const shape = RawVerdictSchema.shape;
  return {
    eligible_country: pick(shape.eligible_country, 'eligible_country', fallbackTri),
    solo_allowed: pick(shape.solo_allowed, 'solo_allowed', fallbackTri),
    students_only: pick(shape.students_only, 'students_only', fallbackTri),
    cash_prize: pick(shape.cash_prize, 'cash_prize', { kind: 'unknown' }),
    deadline: pick(shape.deadline, 'deadline', {}),
    what_to_submit: pick(shape.what_to_submit, 'what_to_submit', { items: [] }),
    red_flags: pick(shape.red_flags, 'red_flags', []),
    summary: typeof a.summary === 'string' ? a.summary : null,
  };
}
