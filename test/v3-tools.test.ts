import { describe, expect, it } from 'vitest';
import { buildView, budgetNotice, contextChars, genericDigest, type Turn } from '../src/agent/history.ts';
import { fetchPagesExec, MAX_BATCH_URLS, parseUrlList } from '../src/tools/fetchPages.ts';
import { extractSectionsV3Exec } from '../src/tools/extractSectionsTool.ts';
import { toolsFor } from '../src/tools/index.ts';
import { fakeHttp, makeCtx } from './helpers/fakes.ts';
import { SITE_HTML } from './helpers/servers.ts';

const A = 'https://hack.example/';
const B = 'https://hack.example/rules';
const RULES_HTML = `<html><head><title>Official rules</title></head><body><h1>Official rules</h1><h2>Eligibility</h2><p>Entrants must be residents of a country where the contest is not prohibited. Employees of the sponsor are not eligible to win a prize.</p><h2>Taxes</h2><p>Winners are responsible for all taxes on a prize.</p></body></html>`;

describe('toolsFor', () => {
  it('v3 exposes the batch tools; v1 and v2 keep theirs', () => {
    expect(toolsFor('v3').map((t) => t.name)).toEqual(['fetch_pages', 'devpost_listing', 'extract_sections', 'finish']);
    expect(toolsFor('v2').map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'extract_sections', 'finish']);
    expect(toolsFor('v1').map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'finish']);
  });
});

describe('fetch_pages', () => {
  it('downloads all URLs at the same time (not one after another)', async () => {
    let inFlight = 0;
    let peak = 0;
    const http = fakeHttp({ [A]: { body: SITE_HTML }, [B]: { body: RULES_HTML } });
    // wrap the stub so that overlapping requests become observable
    const timed = Object.assign(
      async (url: string, opts?: never) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        return http(url, opts);
      },
      { calls: http.calls },
    );
    const ctx = makeCtx('v3', timed as never);
    const out = await fetchPagesExec({ urls: [A, B] }, ctx);
    expect(out.ok).toBe(true);
    expect(peak).toBe(2);
    const pages = (out.output as { pages: Array<{ page_id: string; url: string }> }).pages;
    expect(pages.map((p) => p.page_id)).toEqual(['p1', 'p2']);
    expect(ctx.pages.ids()).toEqual(['p1', 'p2']);
    expect(out.batch).toEqual({ size: 2, failed: 0, errorTypes: [] });
  });

  it('does not put page text into the result (the model asks for it via extract_sections)', async () => {
    const ctx = makeCtx('v3', fakeHttp({ [A]: { body: SITE_HTML } }));
    const out = await fetchPagesExec({ urls: [A] }, ctx);
    const json = JSON.stringify(out.output);
    expect(json).not.toContain('First place: $5,000');
    expect(json).toContain('extract_sections');
  });

  it('a failing URL is a typed error inside an otherwise successful call', async () => {
    const http = fakeHttp({ [A]: { body: SITE_HTML }, [B]: { status: 403, body: 'Forbidden' } });
    const ctx = makeCtx('v3', http);
    const out = await fetchPagesExec({ urls: [A, B] }, ctx);
    expect(out.ok).toBe(true);
    expect(out.batch).toMatchObject({ size: 2, failed: 1 });
    const o = out.output as { pages: unknown[]; errors: Array<{ type: string; url?: string }> };
    expect(o.pages).toHaveLength(1);
    expect(o.errors).toHaveLength(1);
    expect(o.errors[0]?.type).toBe(out.batch?.errorTypes[0]);
    // the v2 no-retry rule still applies per URL
    const again = await fetchPagesExec({ urls: [B] }, ctx);
    expect(again.ok).toBe(false);
    expect(http.calls.filter((u) => u === B)).toHaveLength(1);
  });

  it('is an error (and ok=false) only when every URL failed', async () => {
    const out = await fetchPagesExec({ urls: [A, B] }, makeCtx('v3', fakeHttp({})));
    expect(out.ok).toBe(false);
    expect(out.batch).toMatchObject({ size: 2, failed: 2 });
    expect((out.output as { error: { type: string } }).error.type).toBe('all_fetches_failed');
  });

  it('dedupes, caps the batch and tolerates a comma separated string', () => {
    expect(parseUrlList({ urls: [A, `${A}#frag`, B] })?.urls).toEqual([A, B]);
    const many = Array.from({ length: MAX_BATCH_URLS + 2 }, (_, i) => `https://x.example/${i}`);
    const parsed = parseUrlList({ urls: many });
    expect(parsed?.urls).toHaveLength(MAX_BATCH_URLS);
    expect(parsed?.skipped).toHaveLength(2);
    expect(parseUrlList({ urls: `${A}, ${B}` })?.urls).toEqual([A, B]);
    expect(parseUrlList({ urls: [] })).toBeNull();
    expect(parseUrlList({})).toBeNull();
  });

  it('rejects bad arguments with a typed error', async () => {
    const out = await fetchPagesExec({ urls: 5 }, makeCtx('v3', fakeHttp({})));
    expect(out).toMatchObject({ ok: false, errorType: 'invalid_arguments' });
  });
});

describe('extract_sections (v3: many pages, many keywords, one call)', () => {
  async function ctxWithTwoPages() {
    const ctx = makeCtx('v3', fakeHttp({ [A]: { body: SITE_HTML }, [B]: { body: RULES_HTML } }));
    await fetchPagesExec({ urls: [A, B] }, ctx);
    return ctx;
  }

  it('searches every cached page by default and reports per page', async () => {
    const ctx = await ctxWithTwoPages();
    const out = await extractSectionsV3Exec({ keywords: ['prize', 'eligib', 'deadline', 'due'] }, ctx);
    expect(out.ok).toBe(true);
    const results = (out.output as { results: Array<{ page_id: string; source_url: string; sections: Array<{ text: string }> }> }).results;
    expect(results.map((r) => r.page_id)).toEqual(['p1', 'p2']);
    expect(results[0]?.source_url).toBe(A);
    expect(JSON.stringify(results[0])).toContain('First place: $5,000 in cash');
    expect(JSON.stringify(results[0])).toContain('December 20, 2026');
    expect(JSON.stringify(results[1])).toContain('residents of a country');
  });

  it('honours page_ids and treats an unknown id as a partial failure', async () => {
    const ctx = await ctxWithTwoPages();
    const out = await extractSectionsV3Exec({ page_ids: ['p2', 'p9'], keywords: ['prize'] }, ctx);
    expect(out.ok).toBe(true);
    expect(out.batch).toEqual({ size: 2, failed: 1, errorTypes: ['unknown_page_id'] });
    const o = out.output as { results: Array<{ page_id: string }>; errors: Array<{ page_id: string; known_page_ids: string[] }> };
    expect(o.results.map((r) => r.page_id)).toEqual(['p2']);
    expect(o.errors[0]).toMatchObject({ page_id: 'p9', known_page_ids: ['p1', 'p2'] });
  });

  it('fails clearly with nothing cached, bad arguments or only unknown ids', async () => {
    const empty = makeCtx('v3', fakeHttp({}));
    expect(await extractSectionsV3Exec({ keywords: ['x'] }, empty)).toMatchObject({ ok: false, errorType: 'no_pages' });
    const ctx = await ctxWithTwoPages();
    expect(await extractSectionsV3Exec({}, ctx)).toMatchObject({ ok: false, errorType: 'invalid_arguments' });
    expect(await extractSectionsV3Exec({ page_ids: ['p7'], keywords: ['x'] }, ctx)).toMatchObject({ ok: false, errorType: 'unknown_page_id' });
  });

  it('gives the history a digest of key lines (hit line plus the line after it), cut at 260 characters', async () => {
    const long = `<html><body><p>${'The prize pool is large. '.repeat(40)}</p><h2>Top Prize</h2><p>Four winners: $300 USD each</p><p>Unrelated paragraph.</p></body></html>`;
    const ctx = makeCtx('v3', fakeHttp({ [A]: { body: long } }));
    await fetchPagesExec({ urls: [A] }, ctx);
    const out = await extractSectionsV3Exec({ keywords: ['prize'] }, ctx);
    const digest = out.digest as { results: Array<{ page_id: string; hit_lines: string[] }> };
    expect(digest.results[0]?.hit_lines.length).toBeGreaterThan(0);
    for (const l of digest.results[0]!.hit_lines) expect(l.length).toBeLessThanOrEqual(260);
    expect(digest.results[0]!.hit_lines).toContain('Top Prize / Four winners: $300 USD each'); // the value sits on the line AFTER the heading
    expect(JSON.stringify(out.digest).length).toBeLessThan(JSON.stringify(out.output).length);
  });
});

describe('history view (context pruning and budget notice)', () => {
  const user = (text: string) => ({ role: 'user', parts: [{ text }] });
  const model = (name: string) => ({ role: 'model', parts: [{ functionCall: { name, args: {} } }] });
  const tool = (name: string, full: string, digest: string): Turn => ({
    full: { role: 'user', parts: [{ functionResponse: { name, response: { output: full } } }] },
    digest: { role: 'user', parts: [{ functionResponse: { name, response: { output: digest } } }] },
  });
  const turns = (): Turn[] => [
    { full: user('task') },
    { full: model('fetch_pages') },
    tool('fetch_pages', 'F'.repeat(500), 'f-digest'),
    { full: model('extract_sections') },
    tool('extract_sections', 'E'.repeat(3000), 'e-digest'),
    { full: model('extract_sections') },
    tool('extract_sections', 'G'.repeat(3000), 'g-digest'),
  ];

  it('without pruning (v1/v2) sends the history untouched', () => {
    const t = turns();
    const v = buildView(t, { prune: false, keepRecent: 1 });
    expect(v.digestedTurns).toBe(0);
    expect(v.contents).toEqual(t.map((x) => x.full));
  });

  it('with pruning keeps only the most recent tool turn in full', () => {
    const t = turns();
    const v = buildView(t, { prune: true, keepRecent: 1 });
    expect(v.digestedTurns).toBe(2);
    const json = JSON.stringify(v.contents);
    expect(json).toContain('f-digest');
    expect(json).toContain('e-digest');
    expect(json).not.toContain('EEEE');
    expect(json).toContain('GGGG');
    expect(json).not.toContain('g-digest');
    // model turns and the task are never touched
    expect(v.contents[0]).toEqual(t[0]!.full);
    expect(v.contents[3]).toEqual(t[3]!.full);
    expect(contextChars(v.contents)).toBeLessThan(contextChars(t.map((x) => x.full)));
  });

  it('keepRecent controls how many stay in full, and is not mutating the source turns', () => {
    const t = turns();
    const before = structuredClone(t);
    expect(buildView(t, { prune: true, keepRecent: 2 }).digestedTurns).toBe(1);
    expect(buildView(t, { prune: true, keepRecent: 0 }).digestedTurns).toBe(3);
    expect(t).toEqual(before);
  });

  it('puts the remaining budget into the last function response, without touching the stored turn', () => {
    const t = turns();
    const before = structuredClone(t);
    const v = buildView(t, { prune: true, keepRecent: 1, budget: { maxSteps: 6, step: 4, aim: 5 } });
    const last = v.contents.at(-1)!.parts![0]!.functionResponse!.response as { output: string; budget: Record<string, unknown> };
    expect(last.output).toBe('G'.repeat(3000));
    expect(last.budget).toMatchObject({ model_calls_used: 3, model_calls_remaining: 3, model_calls_max: 6, target_finish_by_call: 5 });
    expect(t).toEqual(before);
  });

  it('budget notice escalates: one round, then finish, then last call', () => {
    expect(budgetNotice({ maxSteps: 6, step: 2, aim: 5 }).instruction).toMatch(/ONE round/);
    expect(budgetNotice({ maxSteps: 6, step: 5, aim: 5 })).toMatchObject({ model_calls_remaining: 2 });
    expect(budgetNotice({ maxSteps: 6, step: 5, aim: 5 }).instruction).toMatch(/finish now/i);
    expect(budgetNotice({ maxSteps: 6, step: 6, aim: 5 })).toMatchObject({ model_calls_remaining: 1 });
    expect(budgetNotice({ maxSteps: 6, step: 6, aim: 5 }).instruction).toMatch(/LAST model call/);
  });

  it('generic digest leaves small outputs alone and shrinks big ones', () => {
    expect(genericDigest({ a: 1 })).toEqual({ a: 1 });
    const d = genericDigest({ blob: 'x'.repeat(5000) }) as { digest: boolean; preview: string };
    expect(d.digest).toBe(true);
    expect(d.preview.length).toBe(400);
  });
});
