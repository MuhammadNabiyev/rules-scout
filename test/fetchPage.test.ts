import { describe, expect, it } from 'vitest';
import { assertPublicUrl, httpGet, FetchFailure, isPrivateAddress } from '../src/http.ts';
import { classifyResponse, fetchPageV1, fetchPageV2, suggestFallback, V1_MAX_BODY_CHARS } from '../src/tools/fetchPage.ts';
import { SITE_HTML } from './helpers/servers.ts';
import { fakeHttp, makeCtx } from './helpers/fakes.ts';

const URL_OK = 'https://hack.example/';
const URL_RULES = 'https://cool-hack.devpost.com/rules';

describe('fetch_page v2: reduced output', () => {
  it('returns page_id, title, size and outline but not the page text', async () => {
    const http = fakeHttp({ [URL_OK]: { body: SITE_HTML } });
    const out = await fetchPageV2({ url: URL_OK }, makeCtx('v2', http));
    expect(out.ok).toBe(true);
    const o = out.output as Record<string, unknown>;
    expect(o.page_id).toBe('p1');
    expect(o.title).toBe('Mock Hack 2026');
    expect(o.outline).toContain('H2: Eligibility');
    expect(JSON.stringify(o)).not.toContain('open to individuals');
    expect(JSON.stringify(o).length).toBeLessThan(SITE_HTML.length);
  });

  it('reuses an already fetched page without a second request', async () => {
    const http = fakeHttp({ [URL_OK]: { body: SITE_HTML } });
    const ctx = makeCtx('v2', http);
    await fetchPageV2({ url: URL_OK }, ctx);
    const again = await fetchPageV2({ url: URL_OK }, ctx);
    expect(again.ok).toBe(true);
    expect(http.calls).toHaveLength(1);
    expect((again.output as { note: string }).note).toMatch(/Already fetched/);
  });
});

describe('fetch_page v2: 403 detection and the no-retry rule', () => {
  it('turns a 403 into a typed "blocked" error that suggests devpost_listing', async () => {
    const http = fakeHttp({ [URL_RULES]: { status: 403, body: '<h1>Forbidden</h1>' } });
    const out = await fetchPageV2({ url: URL_RULES }, makeCtx('v2', http));
    expect(out.ok).toBe(false);
    expect(out.errorType).toBe('blocked');
    expect(out.httpStatus).toBe(403);
    const err = (out.output as { error: Record<string, any> }).error;
    expect(err.type).toBe('blocked');
    expect(err.retryable).toBe(false);
    expect(err.suggested_fallback).toMatchObject({ tool: 'devpost_listing', query: 'cool hack' });
  });

  it('never requests a blocked URL a second time', async () => {
    const http = fakeHttp({ [URL_RULES]: { status: 403, body: 'no' } });
    const ctx = makeCtx('v2', http);
    await fetchPageV2({ url: URL_RULES }, ctx);
    const second = await fetchPageV2({ url: URL_RULES }, ctx);
    const third = await fetchPageV2({ url: `${URL_RULES}#frag` }, ctx);
    expect(http.calls).toHaveLength(1);
    expect(second.errorType).toBe('repeat_blocked');
    expect(third.errorType).toBe('repeat_blocked');
  });

  it('allows exactly one retry for a transient failure, then stops', async () => {
    const http = fakeHttp({ [URL_OK]: { status: 503, body: 'busy' } });
    const ctx = makeCtx('v2', http);
    const a = await fetchPageV2({ url: URL_OK }, ctx);
    expect(a.errorType).toBe('server_error');
    expect((a.output as { error: { retryable: boolean } }).error.retryable).toBe(true);
    const b = await fetchPageV2({ url: URL_OK }, ctx);
    expect(b.errorType).toBe('server_error');
    expect((b.output as { error: { retryable: boolean } }).error.retryable).toBe(false);
    const c = await fetchPageV2({ url: URL_OK }, ctx);
    expect(c.errorType).toBe('retry_limit_reached');
    expect(http.calls).toHaveLength(2);
  });

  it('detects a bot-protection wall served with HTTP 200', async () => {
    const wall = '<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>';
    const out = await fetchPageV2({ url: URL_OK }, makeCtx('v2', fakeHttp({ [URL_OK]: { body: wall } })));
    expect(out.errorType).toBe('blocked');
  });

  it('flags injected faults and keeps them out of the real-server statistics', async () => {
    const http = fakeHttp({ [URL_RULES]: { status: 403, body: 'x', faultInjected: true } });
    const out = await fetchPageV2({ url: URL_RULES }, makeCtx('v2', http, ['devpost.com']));
    expect(out.faultInjected).toBe(true);
  });

  it('classifyResponse covers the status families', () => {
    const c = (status: number, body = '', contentType = 'text/html') => classifyResponse({ status, body, contentType })?.type ?? null;
    expect(c(401)).toBe('blocked');
    expect(c(404)).toBe('not_found');
    expect(c(429)).toBe('rate_limited');
    expect(c(502)).toBe('server_error');
    expect(c(200, '<html>fine</html>')).toBeNull();
    expect(c(200, '%PDF-', 'application/pdf')).toBe('unsupported_content');
  });

  it('suggestFallback only knows devpost subdomains', () => {
    expect(suggestFallback('https://zyrelyx-global-ai-hackathon.devpost.com/rules')).toEqual({ tool: 'devpost_listing', query: 'zyrelyx global ai hackathon' });
    expect(suggestFallback('https://dev.to/challenges/x')).toBeNull();
  });
});

describe('fetch_page v1 (naive): what the traces will show', () => {
  it('pushes raw HTML into the model context, truncated at 200k chars', async () => {
    const huge = `<html><body>${'<div class="a">filler</div>'.repeat(20_000)}</body></html>`;
    const out = await fetchPageV1({ url: URL_OK }, makeCtx('v1', fakeHttp({ [URL_OK]: { body: huge } })));
    const o = out.output as { body: string; truncated: boolean };
    expect(huge.length).toBeGreaterThan(V1_MAX_BODY_CHARS);
    expect(o.body.length).toBe(V1_MAX_BODY_CHARS);
    expect(o.truncated).toBe(true);
    expect(o.body.startsWith('<html>')).toBe(true);
  });

  it('returns a 403 as plain text with no typed error and no retry cap', async () => {
    const http = fakeHttp({ [URL_RULES]: { status: 403, body: '<h1>Access denied</h1>' } });
    const ctx = makeCtx('v1', http);
    const out = await fetchPageV1({ url: URL_RULES }, ctx);
    expect(out.ok).toBe(false);
    expect(out.errorType).toBe('http_403');
    expect((out.output as { body: string }).body).toContain('Access denied');
    expect(JSON.stringify(out.output)).not.toContain('suggested_fallback');
    await fetchPageV1({ url: URL_RULES }, ctx);
    await fetchPageV1({ url: URL_RULES }, ctx);
    expect(http.calls).toHaveLength(3);
  });

  it('returns network errors as a bare string', async () => {
    const out = await fetchPageV1({ url: URL_OK }, makeCtx('v1', fakeHttp({ [URL_OK]: new FetchFailure('network', 'boom') })));
    expect(out.ok).toBe(false);
    expect(out.output).toEqual({ error: 'fetch failed: boom' });
  });
});

describe('http layer', () => {
  it('blocks non-http schemes, localhost and private addresses (prompt-injection SSRF guard)', async () => {
    const pub = async () => ['93.184.216.34'];
    for (const bad of ['file:///etc/passwd', 'http://localhost:4317/', 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/', 'http://[::1]/', 'http://printer.local/']) {
      await expect(assertPublicUrl(bad, pub), bad).rejects.toMatchObject({ type: 'blocked_url' });
    }
    await expect(assertPublicUrl('https://evil.example/', async () => ['192.168.1.10'])).rejects.toMatchObject({ type: 'blocked_url' });
    await expect(assertPublicUrl('https://ok.example/', pub)).resolves.toBeInstanceOf(URL);
    expect(isPrivateAddress('172.16.0.1')).toBe(true);
    expect(isPrivateAddress('172.32.0.1')).toBe(false);
    expect(isPrivateAddress('::ffff:10.1.2.3')).toBe(true);
  });

  it('fault injector: synthetic 403 on sub-pages of the configured host only, without touching the network', async () => {
    let fetched = 0;
    const fetchImpl = (async () => {
      fetched++;
      return new Response('<html>real</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }) as typeof fetch;
    const base = { fetchImpl, lookupImpl: async () => ['93.184.216.34'], injectBlock: ['devpost.com'] };
    const sub = await httpGet('https://x.devpost.com/rules', base);
    expect(sub).toMatchObject({ status: 403, faultInjected: true });
    expect(fetched).toBe(0);
    const root = await httpGet('https://x.devpost.com/', base);
    expect(root).toMatchObject({ status: 200, faultInjected: false });
    const other = await httpGet('https://dev.to/challenges/x', base);
    expect(other.status).toBe(200);
    expect(fetched).toBe(2);
  });

  it('follows redirects manually and re-checks every hop', async () => {
    const seen: string[] = [];
    const fetchImpl = (async (u: string) => {
      seen.push(u);
      if (u === 'https://a.example/') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      return new Response('secret', { status: 200 });
    }) as unknown as typeof fetch;
    await expect(httpGet('https://a.example/', { fetchImpl, lookupImpl: async (h) => (h === 'a.example' ? ['93.184.216.34'] : ['127.0.0.1']) })).rejects.toMatchObject({ type: 'blocked_url' });
    expect(seen).toEqual(['https://a.example/']);
  });
});
