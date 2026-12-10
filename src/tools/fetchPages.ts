// v3: fetch_pages(urls[]). One model turn, many pages, downloaded in parallel.
// Each URL goes through exactly the v2 single-page logic (typed errors, block detection, no-retry rule).
import { z } from 'zod';
import { fetchPageV2 } from './fetchPage.ts';
import { normalizeUrlKey } from './pages.ts';
import type { Tool, ToolContext, ToolOutcome } from './types.ts';

export const MAX_BATCH_URLS = 6;

const Args = z.object({ urls: z.union([z.array(z.string()), z.string()]) });

/**
 * The model builds "<event url>/rules" by hand and a live run produced "https://x.devpost.com//rules": a wasted request
 * that came back as a 403 on a URL nobody asked for. Repeated slashes in the path are collapsed and the fragment dropped.
 */
export function cleanFetchUrl(raw: string): string {
  const t = raw.trim();
  try {
    const u = new URL(t);
    u.hash = '';
    u.pathname = u.pathname.replace(/\/{2,}/g, '/');
    return u.toString();
  } catch {
    return t;
  }
}

export function parseUrlList(raw: unknown): { urls: string[]; skipped: string[]; normalised: Array<{ from: string; to: string }> } | null {
  const parsed = Args.safeParse(raw);
  if (!parsed.success) return null;
  const list = Array.isArray(parsed.data.urls) ? parsed.data.urls : parsed.data.urls.split(/[\s,]+/);
  const seen = new Set<string>();
  const urls: string[] = [];
  const skipped: string[] = [];
  const normalised: Array<{ from: string; to: string }> = [];
  for (const given of list.map((x) => x.trim()).filter(Boolean)) {
    const u = cleanFetchUrl(given);
    if (u !== given && normalizeUrlKey(u) !== normalizeUrlKey(given)) normalised.push({ from: given, to: u });
    const key = normalizeUrlKey(u);
    if (seen.has(key)) continue;
    seen.add(key);
    (urls.length < MAX_BATCH_URLS ? urls : skipped).push(u);
  }
  return urls.length ? { urls, skipped, normalised } : null;
}

export async function fetchPagesExec(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const list = parseUrlList(args);
  if (!list) {
    return { ok: false, errorType: 'invalid_arguments', output: { error: { type: 'invalid_arguments', message: 'fetch_pages needs "urls": an array of 1-6 absolute http(s) URLs.' } } };
  }
  // all URLs in flight at once; the per-URL policy (blocked => never again) still applies
  const results = await Promise.all(list.urls.map((u) => fetchPageV2({ url: u }, ctx)));

  const pages: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  const errorTypes: string[] = [];
  let rawBytes = 0;
  let faultInjected = false;
  let httpStatus: number | undefined;
  for (const r of results) {
    rawBytes += r.rawBytes ?? 0;
    faultInjected ||= Boolean(r.faultInjected);
    if (r.ok) {
      const { next_step: _drop, ...page } = r.output as Record<string, unknown>;
      pages.push(page);
    } else {
      errors.push(((r.output as { error?: Record<string, unknown> }).error ?? { type: r.errorType ?? 'error' }) as Record<string, unknown>);
      errorTypes.push(r.errorType ?? 'error');
      httpStatus ??= r.httpStatus;
    }
  }
  const batch = { size: results.length, failed: errors.length, errorTypes };
  const common = { rawBytes, ...(faultInjected ? { faultInjected: true } : {}), batch };
  // make the typed fallback hard to miss: a blocked *.devpost.com page means "call devpost_listing next", not "give up"
  const fallback = errors.map((e) => (e.suggested_fallback as { tool?: string; query?: string } | undefined)).find((f) => f?.tool);
  const nextAction = fallback ? { next_action: { call: fallback.tool, with: { query: fallback.query }, why: 'the event page could not be fetched; this is the listed fallback, and it is not blocked' } } : {};

  if (pages.length === 0) {
    return {
      ok: false,
      errorType: errorTypes[0] ?? 'all_failed',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...common,
      output: { error: { type: 'all_fetches_failed', message: 'None of the URLs could be fetched. Do not request them again; follow each suggested_fallback.', errors, ...nextAction } },
    };
  }
  return {
    ok: true,
    ...common,
    output: {
      pages,
      ...(errors.length ? { errors, ...nextAction } : {}),
      ...(list.normalised.length ? { normalised_urls: list.normalised } : {}),
      ...(list.skipped.length ? { skipped_urls: list.skipped, note: `Only ${MAX_BATCH_URLS} URLs are fetched per call.` } : {}),
      next_step: 'Call extract_sections ONCE with all page_ids you need and many keywords. Page text is intentionally not returned here.',
    },
    digest: {
      digest: true,
      note: 'outline and links omitted after use; page ids stay valid for extract_sections',
      pages: pages.map((p) => ({ page_id: p.page_id, url: p.url, title: p.title, raw_bytes: p.raw_bytes })),
      ...(errors.length ? { errors: errors.map((e) => ({ url: e.url, type: e.type, http_status: e.http_status })) } : {}),
    },
  };
}

export const fetchPagesTool: Tool = {
  name: 'fetch_pages',
  description:
    'Fetch up to 6 web pages IN PARALLEL in one call and cache them. Returns, per page: page_id, title, size, headings outline and relevant links, NOT the text. ' +
    'Per-URL failures come back as typed errors with a suggested fallback; never request a URL that returned an error again. Put every page you need into one call.',
  parametersJsonSchema: {
    type: 'object',
    properties: { urls: { type: 'array', items: { type: 'string' }, description: 'Absolute http(s) URLs, 1 to 6' } },
    required: ['urls'],
  },
  execute: fetchPagesExec,
};
