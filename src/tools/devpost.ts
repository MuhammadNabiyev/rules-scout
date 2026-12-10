import { z } from 'zod';
import { decodeEntities } from '../html.ts';
import { BROWSER_USER_AGENT, FetchFailure, type HttpResponse } from '../http.ts';
import type { Tool, ToolContext, ToolOutcome } from './types.ts';
import { V1_MAX_BODY_CHARS } from './fetchPage.ts';

const QueryArgs = z.object({ query: z.string().min(2).max(120) });

export function listingUrl(query: string): string {
  return `https://devpost.com/api/hackathons?search=${encodeURIComponent(query)}`;
}

interface RawListing {
  title?: string;
  url?: string;
  open_state?: string;
  time_left_to_submission?: string;
  submission_period_dates?: string;
  prize_amount?: string;
  prizes_counts?: { cash?: number; other?: number };
  themes?: Array<{ name?: string }>;
  displayed_location?: { location?: string };
  organization_name?: string;
  invite_only?: boolean;
  registrations_count?: number;
}

export interface ListingItem {
  title: string;
  url: string;
  open_state: string | null;
  submission_period: string | null;
  time_left: string | null;
  prize_amount: string | null;
  cash_prizes: number | null;
  non_cash_prizes: number | null;
  themes: string[];
  location: string | null;
  organizer: string | null;
  invite_only: boolean;
}

export function stripPrize(html: string | undefined): string | null {
  if (!html) return null;
  const t = decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
  return t || null;
}

export function mapListing(body: unknown, limit = 6): ListingItem[] {
  const items = (body as { hackathons?: RawListing[] } | null)?.hackathons;
  if (!Array.isArray(items)) return [];
  return items.slice(0, limit).map((h) => ({
    title: h.title ?? '',
    url: h.url ?? '',
    open_state: h.open_state ?? null,
    submission_period: h.submission_period_dates ?? null,
    time_left: h.time_left_to_submission ?? null,
    prize_amount: stripPrize(h.prize_amount),
    cash_prizes: h.prizes_counts?.cash ?? null,
    non_cash_prizes: h.prizes_counts?.other ?? null,
    themes: (h.themes ?? []).map((t) => t.name ?? '').filter(Boolean),
    location: h.displayed_location?.location ?? null,
    organizer: h.organization_name ?? null,
    invite_only: Boolean(h.invite_only),
  }));
}

/**
 * What the v3 model sees is JSON (`prize_amount`, `submission_period` ...), but the stored text reads "Prize amount: ...",
 * so a quote copied from the JSON never matched and real listing data (cash $15,000, a deadline) was forced to
 * "unverified" in a live run. These are the renderings quotes are matched against: compact JSON, spaced JSON and
 * `key: value` lines, all with the field names the model saw.
 */
export function listingEvidenceVariants(items: ListingItem[]): string[] {
  const kv = items.map((i) =>
    Object.entries(i)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v === null ? 'null' : String(v)}`)
      .join('\n'),
  );
  return [JSON.stringify(items), JSON.stringify(items, null, 2), ...items.map((i) => JSON.stringify(i)), ...kv];
}

/** Plain-text rendering of the listing; it is the text evidence quotes are checked against. */
export function listingToText(items: ListingItem[]): string {
  return items
    .map((i) =>
      [
        `Title: ${i.title}`,
        `URL: ${i.url}`,
        `Open state: ${i.open_state ?? 'n/a'}`,
        `Submission period: ${i.submission_period ?? 'n/a'}`,
        `Time left: ${i.time_left ?? 'n/a'}`,
        `Prize amount: ${i.prize_amount ?? 'n/a'}`,
        `Cash prizes: ${i.cash_prizes ?? 'n/a'}; other prizes: ${i.non_cash_prizes ?? 'n/a'}`,
        `Themes: ${i.themes.join(', ') || 'n/a'}`,
        `Location: ${i.location ?? 'n/a'}`,
        `Organizer: ${i.organizer ?? 'n/a'}`,
        `Invite only: ${i.invite_only}`,
      ].join('\n'),
    )
    .join('\n\n');
}

async function fetchListing(query: string, ctx: ToolContext): Promise<{ res: HttpResponse } | { fail: ToolOutcome }> {
  try {
    const res = await ctx.http(listingUrl(query), { headers: { 'user-agent': BROWSER_USER_AGENT, accept: 'application/json' }, injectBlock: ctx.injectBlock });
    return { res };
  } catch (e) {
    const f = e instanceof FetchFailure ? e : new FetchFailure('network', (e as Error).message);
    return { fail: { ok: false, errorType: f.type, output: { error: { type: f.type, message: f.message } } } };
  }
}

export async function devpostListingV1(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const query = typeof args.query === 'string' ? args.query : '';
  const r = await fetchListing(query, ctx);
  if ('fail' in r) return r.fail;
  const { res } = r;
  // raw JSON body, as returned by the API (thumbnails, analytics ids and all)
  const body = res.body.length > V1_MAX_BODY_CHARS ? res.body.slice(0, V1_MAX_BODY_CHARS) : res.body;
  try {
    const items = mapListing(JSON.parse(res.body), 20);
    if (items.length) ctx.pages.add({ url: listingUrl(query), finalUrl: listingUrl(query), title: `Devpost listing: ${query}`, text: listingToText(items), rawBytes: res.rawBytes, outline: [], kind: 'listing' }, 'l');
  } catch {
    /* audit corpus only; ignore */
  }
  return {
    ok: res.status < 400,
    ...(res.status >= 400 ? { errorType: `http_${res.status}` } : {}),
    httpStatus: res.status,
    rawBytes: res.rawBytes,
    output: { url: listingUrl(query), status: res.status, body },
  };
}

export async function devpostListingV2(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = QueryArgs.safeParse(args);
  if (!parsed.success) {
    return { ok: false, errorType: 'invalid_query', output: { error: { type: 'invalid_query', message: 'devpost_listing needs a "query" string (2-120 chars).' } } };
  }
  const query = parsed.data.query.trim();
  const r = await fetchListing(query, ctx);
  if ('fail' in r) return r.fail;
  const { res } = r;
  if (res.status >= 400) {
    return {
      ok: false,
      errorType: res.status === 403 || res.status === 401 ? 'blocked' : `http_${res.status}`,
      httpStatus: res.status,
      rawBytes: res.rawBytes,
      faultInjected: res.faultInjected,
      output: { error: { type: res.status === 403 || res.status === 401 ? 'blocked' : 'http_error', http_status: res.status, message: `Devpost listing API returned HTTP ${res.status}.`, retryable: false } },
    };
  }
  let items: ListingItem[];
  try {
    items = mapListing(JSON.parse(res.body));
  } catch {
    return { ok: false, errorType: 'bad_json', httpStatus: res.status, rawBytes: res.rawBytes, output: { error: { type: 'bad_json', message: 'The listing API did not return JSON.' } } };
  }
  const url = listingUrl(query);
  const text = listingToText(items);
  const page = ctx.pages.add(
    { url, finalUrl: url, title: `Devpost listing: ${query}`, text, rawBytes: res.rawBytes, outline: [], kind: 'listing', ...(ctx.version === 'v3' ? { evidenceExtra: listingEvidenceVariants(items) } : {}) },
    'l',
  );
  return {
    ok: true,
    httpStatus: res.status,
    rawBytes: res.rawBytes,
    output: {
      source_url: page.url,
      note: 'Quote value strings exactly as shown (e.g. the prize amount, the submission period). The listing has no eligibility/country rules: use fetch_page on the event URL for those.',
      count: items.length,
      results: items,
    },
    // v3 context pruning: the quotable values stay, the instruction text goes
    digest: { source_url: page.url, count: items.length, results: items.slice(0, 5) },
  };
}

const schema = {
  type: 'object',
  properties: { query: { type: 'string', description: 'Search words, e.g. the hackathon name or the subdomain slug' } },
  required: ['query'],
};

export const devpostListingToolV1: Tool = {
  name: 'devpost_listing',
  description: 'Search Devpost hackathons via the public JSON API. Returns the API response.',
  parametersJsonSchema: schema,
  execute: devpostListingV1,
};

export const devpostListingToolV2: Tool = {
  name: 'devpost_listing',
  description:
    'Search the public Devpost hackathon listing API (not blocked, unlike some event sub-pages). Returns title, url, submission period, prize amount, number of cash/other prizes, themes. ' +
    'Use it as the fallback when fetch_page is blocked on a *.devpost.com URL. It does not contain eligibility rules.',
  parametersJsonSchema: schema,
  execute: devpostListingV2,
};
