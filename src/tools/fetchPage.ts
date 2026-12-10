import { z } from 'zod';
import { reduceHtml } from '../html.ts';
import { FetchFailure, type HttpResponse } from '../http.ts';
import type { Tool, ToolContext, ToolOutcome } from './types.ts';

/** v1 truncation limit: the naive agent pushes this much raw HTML into the model context per fetch. */
export const V1_MAX_BODY_CHARS = 200_000;

const UrlArgs = z.object({ url: z.string().min(4) });

// ------------------------------------------------------------------------------------------------
// Block / failure classification (v2)

export type FetchErrorType =
  | 'blocked'
  | 'rate_limited'
  | 'not_found'
  | 'server_error'
  | 'network'
  | 'timeout'
  | 'unsupported_content'
  | 'empty_page'
  | 'invalid_url'
  | 'url_not_allowed'
  | 'repeat_blocked'
  | 'retry_limit_reached'
  | 'http_error';

const BLOCK_TITLE = /(just a moment|attention required|access denied|verify you are human|are you a robot|robot or human|security check|403 forbidden)/i;
const BLOCK_BODY = /(cf-chl|enable javascript and cookies to continue|verify you are (a )?human|unusual traffic|captcha|access denied)/i;

export function looksLikeBotWall(res: Pick<HttpResponse, 'body' | 'status'>): boolean {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(res.body)?.[1] ?? '';
  if (BLOCK_TITLE.test(title)) return true;
  return res.body.length < 15_000 && BLOCK_BODY.test(res.body);
}

export interface Classified {
  type: FetchErrorType;
  retryable: boolean;
  message: string;
}

/** Returns null when the response is a usable page. */
export function classifyResponse(res: Pick<HttpResponse, 'status' | 'body' | 'contentType'>): Classified | null {
  const s = res.status;
  if (s === 401 || s === 403 || s === 451) return { type: 'blocked', retryable: false, message: `The server refused the request (HTTP ${s}). Retrying the same URL will not help.` };
  if (s === 404 || s === 410) return { type: 'not_found', retryable: false, message: `HTTP ${s}: the page does not exist at this URL.` };
  if (s === 429) return { type: 'rate_limited', retryable: true, message: 'HTTP 429: rate limited.' };
  if (s >= 500) return { type: 'server_error', retryable: true, message: `HTTP ${s}: server error.` };
  if (s >= 400) return { type: 'http_error', retryable: false, message: `HTTP ${s}.` };
  if (looksLikeBotWall(res)) return { type: 'blocked', retryable: false, message: 'HTTP 200 but the body is a bot-protection / challenge page, not the real content.' };
  const ct = res.contentType.toLowerCase();
  if (ct && !/(html|xml|text\/plain|json)/.test(ct)) return { type: 'unsupported_content', retryable: false, message: `Content type "${res.contentType}" cannot be read by this agent.` };
  return null;
}

/** Suggest a guess for the devpost_listing query from a *.devpost.com host. */
export function suggestFallback(url: string): { tool: string; query: string } | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.endsWith('.devpost.com') && host !== 'www.devpost.com') {
      const slug = host.replace(/\.devpost\.com$/, '');
      return { tool: 'devpost_listing', query: slug.replace(/-/g, ' ') };
    }
  } catch {
    /* ignore */
  }
  return null;
}

function typedError(type: FetchErrorType, message: string, url: string, extra: { httpStatus?: number; retryable?: boolean; rawBytes?: number; faultInjected?: boolean } = {}): ToolOutcome {
  const fallback = suggestFallback(url);
  return {
    ok: false,
    errorType: type,
    ...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
    ...(extra.rawBytes !== undefined ? { rawBytes: extra.rawBytes } : {}),
    ...(extra.faultInjected ? { faultInjected: true } : {}),
    output: {
      error: {
        type,
        message,
        url,
        ...(extra.httpStatus !== undefined ? { http_status: extra.httpStatus } : {}),
        retryable: extra.retryable ?? false,
        suggested_fallback: fallback
          ? { ...fallback, note: 'The listing API is a different endpoint and is not blocked. Search for the event title/slug.' }
          : { note: 'Try another page of the same event or a different source. Do not request this URL again.' },
      },
    },
  };
}

// ------------------------------------------------------------------------------------------------
// v2

function summarisePage(page: { id: string; url: string; finalUrl: string; title: string; text: string; rawBytes: number; outline: string[] }, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    page_id: page.id,
    url: page.url,
    ...(page.finalUrl !== page.url ? { final_url: page.finalUrl } : {}),
    title: page.title,
    raw_bytes: page.rawBytes,
    text_chars: page.text.length,
    outline: page.outline.slice(0, 30),
    next_step: 'Call extract_sections(page_id, keywords) to read the relevant paragraphs. The full text is intentionally not returned.',
    ...extra,
  };
}

export async function fetchPageV2(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = UrlArgs.safeParse(args);
  if (!parsed.success) return typedError('invalid_url', 'fetch_page needs a "url" string.', String(args.url ?? ''));
  const url = parsed.data.url.trim();

  const existing = ctx.pages.findByUrl(url);
  if (existing) {
    return { ok: true, output: summarisePage(existing, { note: 'Already fetched; reuse this page_id. No network request was made.' }), rawBytes: 0 };
  }

  const decision = ctx.policy.check(url);
  if (!decision.allowed) {
    return typedError(
      decision.reason,
      decision.reason === 'repeat_blocked'
        ? 'This URL was already refused by the server. It is not requested again.'
        : `This URL already failed ${decision.attempts} times. It is not requested again.`,
      url,
    );
  }

  let res: HttpResponse;
  try {
    res = await ctx.http(url, { injectBlock: ctx.injectBlock });
  } catch (e) {
    const f = e instanceof FetchFailure ? e : new FetchFailure('network', (e as Error).message);
    if (f.type === 'blocked_url' || f.type === 'invalid_url') return typedError(f.type === 'invalid_url' ? 'invalid_url' : 'url_not_allowed', f.message, url);
    ctx.policy.recordFailure(url, false);
    return typedError(f.type === 'timeout' ? 'timeout' : 'network', f.message, url, { retryable: ctx.policy.check(url).allowed });
  }

  const bad = classifyResponse(res);
  if (bad) {
    ctx.policy.recordFailure(url, bad.type === 'blocked');
    return typedError(bad.type, bad.message, url, {
      httpStatus: res.status,
      retryable: bad.retryable && ctx.policy.check(url).allowed,
      rawBytes: res.rawBytes,
      faultInjected: res.faultInjected,
    });
  }

  const reduced = reduceHtml(res.body, res.finalUrl);
  if (reduced.text.length < 200) {
    ctx.policy.recordFailure(url, false);
    return typedError('empty_page', 'The page has almost no readable text (likely rendered by JavaScript).', url, { httpStatus: res.status, rawBytes: res.rawBytes });
  }
  const page = ctx.pages.add({ url, finalUrl: res.finalUrl, title: reduced.title, text: reduced.text, rawBytes: res.rawBytes, outline: reduced.outline, kind: 'html', anchors: reduced.anchors });
  return {
    ok: true,
    httpStatus: res.status,
    rawBytes: res.rawBytes,
    output: summarisePage(page, {
      http_status: res.status,
      ...(reduced.description ? { description: reduced.description.slice(0, 300) } : {}),
      ...(reduced.relevantLinks.length ? { relevant_links: reduced.relevantLinks.slice(0, 8) } : {}),
    }),
  };
}

// ------------------------------------------------------------------------------------------------
// v1: naive. Raw HTML straight into the context, HTTP errors returned as plain text, no retry bookkeeping.

export async function fetchPageV1(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  let res: HttpResponse;
  try {
    res = await ctx.http(url, { injectBlock: ctx.injectBlock });
  } catch (e) {
    const f = e instanceof FetchFailure ? e : new FetchFailure('network', (e as Error).message);
    return { ok: false, errorType: f.type, output: { error: `fetch failed: ${f.message}` } };
  }
  // The evidence audit needs the readable text, but the model never sees it: v1 only gets raw HTML.
  if (res.status < 400) {
    const reduced = reduceHtml(res.body, res.finalUrl);
    ctx.pages.add({ url, finalUrl: res.finalUrl, title: reduced.title, text: reduced.text, rawBytes: res.rawBytes, outline: reduced.outline, kind: 'html' });
  }
  const body = res.body.length > V1_MAX_BODY_CHARS ? res.body.slice(0, V1_MAX_BODY_CHARS) : res.body;
  return {
    ok: res.status < 400,
    ...(res.status >= 400 ? { errorType: `http_${res.status}` } : {}),
    httpStatus: res.status,
    rawBytes: res.rawBytes,
    faultInjected: res.faultInjected,
    output: { url, status: res.status, content_type: res.contentType, truncated: res.body.length > V1_MAX_BODY_CHARS, body },
  };
}

// ------------------------------------------------------------------------------------------------

export const fetchPageToolV1: Tool = {
  name: 'fetch_page',
  description: 'Fetch a web page by URL (HTTP GET) and return its content.',
  parametersJsonSchema: {
    type: 'object',
    properties: { url: { type: 'string', description: 'Absolute http(s) URL' } },
    required: ['url'],
  },
  execute: fetchPageV1,
};

export const fetchPageToolV2: Tool = {
  name: 'fetch_page',
  description:
    'Fetch a web page and cache it. Returns page_id, title, size, headings outline and relevant links, NOT the page text. ' +
    'Use extract_sections(page_id, keywords) to read specific parts. On failure returns a typed error with a suggested fallback; never call fetch_page again with a URL that returned an error.',
  parametersJsonSchema: {
    type: 'object',
    properties: { url: { type: 'string', description: 'Absolute http(s) URL' } },
    required: ['url'],
  },
  execute: fetchPageV2,
};
