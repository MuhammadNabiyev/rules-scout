import * as Sentry from '@sentry/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LlmError } from '../src/agent/llm.ts';
import { runScout, type RunSummary } from '../src/agent/run.ts';
import { evalLoop, quotaWaitMs, QUOTA_WAIT_MAX_MS, type EvalLoopDeps } from '../src/eval/run.ts';
import { sourceLabel } from '../src/report.ts';
import { extractAcross, extractSections } from '../src/sections.ts';
import { devpostListingV2, listingEvidenceVariants, listingUrl, mapListing } from '../src/tools/devpost.ts';
import { cleanFetchUrl, fetchPagesExec, parseUrlList } from '../src/tools/fetchPages.ts';
import { extractSectionsV3Exec } from '../src/tools/extractSectionsTool.ts';
import { checkEvidence } from '../src/verdict.ts';
import { makeCaptureStore } from './helpers/capture.ts';
import { fakeHttp, makeCtx, NO_SLEEP, scriptedLlm } from './helpers/fakes.ts';

const { transport } = makeCaptureStore();
beforeAll(() => {
  Sentry.init({ dsn: 'https://public@o0.ingest.sentry.io/0', transport, tracesSampleRate: 1.0, tracePropagationTargets: [] });
});
afterAll(async () => {
  await Sentry.close(2000);
});

describe('fetch_pages: URL hygiene (live bug: "https://x.devpost.com//rules")', () => {
  it('collapses repeated slashes in the path and drops the fragment, nothing else', () => {
    expect(cleanFetchUrl('https://zyrelyx-global-ai-hackathon.devpost.com//rules')).toBe('https://zyrelyx-global-ai-hackathon.devpost.com/rules');
    expect(cleanFetchUrl('https://a.example/x///y//z?q=1//2#frag')).toBe('https://a.example/x/y/z?q=1//2');
    expect(cleanFetchUrl('https://a.example/')).toBe('https://a.example/');
    expect(cleanFetchUrl('  not a url ')).toBe('not a url');
  });

  it('fetches the cleaned URL, dedupes against the clean one, and tells the model what it changed', async () => {
    const http = fakeHttp({ 'https://x.devpost.com/rules': { body: `<html><head><title>Rules</title></head><body><p>${'Eligibility and prizes. '.repeat(20)}</p></body></html>` } });
    const ctx = makeCtx('v3', http);
    const parsed = parseUrlList({ urls: ['https://x.devpost.com//rules', 'https://x.devpost.com/rules'] });
    expect(parsed?.urls).toEqual(['https://x.devpost.com/rules']);
    expect(parsed?.normalised).toEqual([{ from: 'https://x.devpost.com//rules', to: 'https://x.devpost.com/rules' }]);
    const out = await fetchPagesExec({ urls: ['https://x.devpost.com//rules'] }, ctx);
    expect(out.ok).toBe(true);
    expect(http.calls).toEqual(['https://x.devpost.com/rules']);
    expect((out.output as { normalised_urls: unknown[] }).normalised_urls).toHaveLength(1);
  });

  it('a blocked *.devpost.com page comes back with a concrete next_action: call devpost_listing', async () => {
    const ctx = makeCtx('v3', fakeHttp({ 'https://cloud9.devpost.com/': { status: 403, body: 'Forbidden' } }));
    const out = await fetchPagesExec({ urls: ['https://cloud9.devpost.com/'] }, ctx);
    expect(out.ok).toBe(false);
    const err = (out.output as { error: { next_action: { call: string; with: { query: string } } } }).error;
    expect(err.next_action).toMatchObject({ call: 'devpost_listing', with: { query: 'cloud9' } });
  });

  it('a page that is fine does not get a next_action', async () => {
    const ctx = makeCtx('v3', fakeHttp({ 'https://x.example/': { body: `<html><head><title>T</title></head><body><p>${'text '.repeat(80)}</p></body></html>` } }));
    expect(JSON.stringify((await fetchPagesExec({ urls: ['https://x.example/'] }, ctx)).output)).not.toContain('next_action');
  });
});

describe('devpost_listing evidence (live bug: real listing data forced to unverified)', () => {
  const LISTING = { hackathons: [{ title: 'Zyrelyx Global AI Hackathon', url: 'https://zyrelyx-global-ai-hackathon.devpost.com/', open_state: 'open', submission_period_dates: 'Nov 4, 2026 - Dec 31, 2026', prize_amount: '$<span data-currency-value>15,000</span>', prizes_counts: { cash: 3, other: 0 }, themes: [{ name: 'AI' }], organization_name: 'Zyrelyx' }] };
  const url = listingUrl('zyrelyx global ai hackathon');
  async function corpusFor(version: 'v2' | 'v3') {
    const ctx = makeCtx(version, fakeHttp({ [url]: { body: JSON.stringify(LISTING), contentType: 'application/json' } }));
    await devpostListingV2({ query: 'zyrelyx global ai hackathon' }, ctx);
    return ctx.pages.corpus();
  }
  // what a model quotes from the JSON it was shown
  const QUOTES = ['"prize_amount":"$15,000"', '"prize_amount": "$15,000"', 'prize_amount: $15,000', '"submission_period":"Nov 4, 2026 - Dec 31, 2026"', 'submission_period: Nov 4, 2026 - Dec 31, 2026', '"cash_prizes":3'];

  it('v3: quotes copied from the JSON the model saw verify, and the source is the listing API', async () => {
    const corpus = await corpusFor('v3');
    for (const q of QUOTES) {
      const r = checkEvidence(q, 'https://zyrelyx-global-ai-hackathon.devpost.com/', corpus);
      expect(r.ok, q).toBe(true);
      expect(r.evidence?.source_url).toBe(url);
    }
    expect(sourceLabel(url)).toBe(`devpost listing API (${url})`);
    expect(sourceLabel('https://dev.to/x')).toBe('https://dev.to/x');
  });

  it('v3: invented values still fail', async () => {
    const corpus = await corpusFor('v3');
    expect(checkEvidence('"prize_amount":"$150,000"', url, corpus).ok).toBe(false);
    expect(checkEvidence('Devpost hackathons standardly allow solo participants', url, corpus).ok).toBe(false);
  });

  it('v2 keeps its old corpus: the JSON-style quotes do NOT verify there (behaviour unchanged for the comparison)', async () => {
    const corpus = await corpusFor('v2');
    expect(checkEvidence('"prize_amount":"$15,000"', url, corpus).ok).toBe(false);
    expect(checkEvidence('Prize amount: $15,000', url, corpus).ok).toBe(true); // the old readable text still works
  });

  it('the extra renderings are not shown by extract_sections (no duplicate noise in the model context)', async () => {
    const ctx = makeCtx('v3', fakeHttp({ [url]: { body: JSON.stringify(LISTING), contentType: 'application/json' } }));
    await devpostListingV2({ query: 'zyrelyx global ai hackathon' }, ctx);
    const out = await extractSectionsV3Exec({ keywords: ['prize'] }, ctx);
    expect(JSON.stringify(out.output)).not.toContain('"prize_amount"');
    expect(listingEvidenceVariants(mapListing(LISTING)).length).toBeGreaterThan(3);
  });

  it('end to end: blocked event page -> devpost_listing -> finish, and the listing facts come out verified (v3) instead of forced to unverified', async () => {
    const A = 'https://zyrelyx-global-ai-hackathon.devpost.com/';
    const finish = {
      eligible_country: { value: 'unknown' },
      solo_allowed: { value: 'unknown' },
      students_only: { value: 'unknown' },
      cash_prize: { kind: 'cash', total_usd: 15000, amounts_text: '$15,000', evidence_quote: '"prize_amount":"$15,000"', source_url: A },
      deadline: { date: '2026-12-31', evidence_quote: 'submission_period: Nov 4, 2026 - Dec 31, 2026', source_url: A },
      what_to_submit: { items: [] },
      red_flags: [],
    };
    const script = (fetchTool: string, fetchArgs: Record<string, unknown>) => [
      { call: [{ name: fetchTool, args: fetchArgs }] },
      { call: [{ name: 'devpost_listing', args: { query: 'zyrelyx global ai hackathon' } }] },
      { call: [{ name: 'finish', args: finish }] },
    ];
    const routes = { [A]: { status: 403, body: 'Forbidden' }, [`${A}rules`]: { status: 403, body: 'Forbidden' }, [url]: { body: JSON.stringify(LISTING), contentType: 'application/json' } };
    const run3 = await runScout({ url: A, version: 'v3', model: 'gemini-3.5-flash', llm: scriptedLlm(script('fetch_pages', { urls: [A, `${A}/rules`] })), http: fakeHttp(routes), sleep: NO_SLEEP });
    expect(run3.outcome).toBe('verdict');
    expect(run3.verdict?.cash_prize).toMatchObject({ kind: 'cash', total_usd: 15000, status: 'verified' });
    expect(run3.verdict?.deadline).toMatchObject({ date: '2026-12-31', status: 'verified' });
    expect(run3.verdict?.cash_prize.evidence?.source_url).toBe(url);
    expect(run3.tool_calls[0]?.args.urls).toEqual([A, `${A}/rules`]); // the model's own (sloppy) args are kept in the record
    const run2 = await runScout({ url: A, version: 'v2', model: 'gemini-3.5-flash', llm: scriptedLlm(script('fetch_page', { url: A })), http: fakeHttp(routes), sleep: NO_SLEEP });
    expect(run2.verdict?.cash_prize.status).toBe('unverified'); // v2 is deliberately left as it was
  });
});

describe('v3 extraction keeps the prize and the deadline (live bug: presage came back unknown)', () => {
  // a long rules page: lots of keyword-rich boilerplate first, the prize and the deadline late on
  // (filler lines between paragraphs keep their windows apart, as on a real page)
  const boiler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: the official rules say that eligibility, team size, country, residents and students are described in section ${i}, and the contest rules apply.\n${[1, 2, 3, 4, 5].map((n) => `Padding line ${n} of block ${i} with no relevant words.`).join('\n')}`);
  const page = [...boiler, 'Top Prize', 'Four winners: $300 USD each', 'Padding after the prize block.', ...boiler.slice(0, 10), '- Submissions due:', 'December 27, 2026 11:59 PM PT'].join('\n');
  const kws = ['eligib', 'country', 'resident', 'student', 'team', 'prize', 'cash', 'deadline', 'due', 'submission', 'rules'];

  it('the old budget-in-page-order extraction drops them; the coverage-first one keeps both', () => {
    const old = JSON.stringify(extractSections(page, kws, { maxChars: 1500 }));
    expect(old).not.toContain('Four winners');
    expect(old).not.toContain('December 27');
    const across = extractAcross([{ id: 'p1', text: page }], kws, { maxChars: 1500 });
    const text = JSON.stringify(across.pages);
    expect(text).toContain('Four winners: $300 USD each');
    expect(text).toContain('December 27, 2026 11:59 PM PT');
    expect(across.pages[0]!.returned_chars).toBeLessThanOrEqual(1500);
    expect(across.pages[0]!.truncated).toBe(true);
  });

  it('the digest keeps the heading AND the value line below it, so pruning does not lose the prize', () => {
    const across = extractAcross([{ id: 'p1', text: page }], kws, { maxChars: 1500 });
    const lines = across.digest.flatMap((d) => d.lines);
    expect(lines).toContain('Top Prize / Four winners: $300 USD each');
    expect(lines.some((l) => l.includes('Submissions due:') && l.includes('December 27, 2026 11:59 PM PT'))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(10);
  });

  it('one budget for several pages, every page keeps its best window, output stays in page order', () => {
    const rules = ['Eligibility: open to individuals aged 18 or older.', ...boiler].join('\n');
    const out = extractAcross([{ id: 'p1', text: rules }, { id: 'p2', text: page }], kws, { maxChars: 3000 });
    expect(out.pages.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(out.pages.reduce((a, p) => a + p.returned_chars, 0)).toBeLessThanOrEqual(3000);
    expect(out.pages.every((p) => p.sections.length > 0)).toBe(true);
    const lines = out.pages[1]!.sections.map((s) => s.lines[0]);
    expect([...lines].sort((a, b) => a - b)).toEqual(lines);
  });

  it('keywords without any hit are reported, nothing is selected for an empty page', () => {
    const out = extractAcross([{ id: 'p1', text: 'nothing relevant here' }], ['prize', 'deadline']);
    expect(out.pages[0]).toMatchObject({ sections: [], truncated: false, keywords_without_hits: ['prize', 'deadline'] });
    expect(out.digest).toEqual([]);
  });

  it('through the tool: the first full result already contains both, and so does its digest', async () => {
    const html = `<html><head><title>Rules</title></head><body>${page.split('\n').map((l) => `<p>${l}</p>`).join('')}</body></html>`;
    const ctx = makeCtx('v3', fakeHttp({ 'https://x.example/': { body: html } }));
    await fetchPagesExec({ urls: ['https://x.example/'] }, ctx);
    const out = await extractSectionsV3Exec({ keywords: kws }, ctx);
    expect(JSON.stringify(out.output)).toContain('Four winners: $300 USD each');
    expect(JSON.stringify(out.digest)).toContain('Four winners: $300 USD each');
    expect(JSON.stringify(out.digest)).toContain('December 27, 2026 11:59 PM PT');
  });
});

describe('eval: a short per-minute quota is waited out once, a long or per-day one stops the batch', () => {
  const FREE = 'generativelanguage.googleapis.com/generate_content_free_tier_requests';
  const quota = (over: Partial<NonNullable<RunSummary['quota']>> = {}): NonNullable<RunSummary['quota']> => ({ metric: FREE, id: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', server_delay_ms: 59_000, remaining_budget_ms: 30_000, step: 1, code: 'RESOURCE_EXHAUSTED', ...over });
  const run = (outcome: RunSummary['outcome'], q: RunSummary['quota'] = null): RunSummary =>
    ({ outcome, quota: q, error: null, trace_id: null, latency_ms: 1000, verdict: null, totals: { steps: 1, tool_calls: 0, tool_errors: 0, tokens_in: 0, tokens_out: 0, cost_usd_estimate: 0 } }) as unknown as RunSummary;
  const cases = ['a', 'b', 'c'].map((id) => ({ id, url: `https://${id}.example/`, label: id, verified: false, expected: null }));

  function harness(outcomes: Array<RunSummary>) {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const logs: string[] = [];
    let i = 0;
    const deps: EvalLoopDeps = {
      cases,
      model: 'm',
      runCase: async (c) => {
        calls.push(c.id);
        return outcomes[Math.min(i++, outcomes.length - 1)]!;
      },
      persist: async () => 'file.json',
      sleep: async (ms) => void sleeps.push(ms),
      random: () => 0.5,
      delayMs: 0,
      log: (t) => logs.push(t),
    };
    return { deps, calls, sleeps, logs };
  }

  it('quotaWaitMs: only short, non-daily quotas, delay plus up to 10 % jitter', () => {
    expect(quotaWaitMs(quota(), () => 0)).toBe(59_000);
    expect(quotaWaitMs(quota(), () => 0.5)).toBe(61_950);
    expect(quotaWaitMs(quota({ server_delay_ms: QUOTA_WAIT_MAX_MS }), () => 0)).toBe(QUOTA_WAIT_MAX_MS);
    expect(quotaWaitMs(quota({ server_delay_ms: QUOTA_WAIT_MAX_MS + 1 }))).toBeNull();
    expect(quotaWaitMs(quota({ server_delay_ms: 3_780_000 }))).toBeNull();
    expect(quotaWaitMs(quota({ id: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', server_delay_ms: 30_000 }))).toBeNull();
    expect(quotaWaitMs(quota({ server_delay_ms: null }))).toBeNull();
    expect(quotaWaitMs(null)).toBeNull();
  });

  it('waits the server delay, logs it, re-runs that case once and carries on with the batch', async () => {
    const h = harness([run('quota_exhausted', quota()), run('verdict'), run('verdict'), run('verdict')]);
    const res = await evalLoop(h.deps);
    expect(h.calls).toEqual(['a', 'a', 'b', 'c']);
    expect(h.sleeps).toEqual([61_950]);
    expect(res.stopped).toBeNull();
    expect(res.rows.map((r) => [r.case_id, r.outcome])).toEqual([['a', 'verdict'], ['b', 'verdict'], ['c', 'verdict']]);
    expect(res.quota_waits).toEqual([{ case_id: 'a', waited_ms: 61_950, quota_metric: FREE }]);
    expect(h.logs.join('\n')).toContain('per-minute quota');
    expect(h.logs.join('\n')).toContain('waiting 62 s');
  });

  it('a second quota failure of the same case stops the batch (one re-run only)', async () => {
    const h = harness([run('quota_exhausted', quota()), run('quota_exhausted', quota())]);
    const res = await evalLoop(h.deps);
    expect(h.calls).toEqual(['a', 'a']);
    expect(res.stopped).toMatchObject({ case_id: 'a', not_run: ['b', 'c'] });
    expect(res.rows).toHaveLength(1);
    expect(h.logs.join('\n')).toContain('STOPPED');
  });

  it('a long delay or a per-day quota stops at once, with no waiting', async () => {
    for (const q of [quota({ server_delay_ms: 3_780_000 }), quota({ id: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', server_delay_ms: null })]) {
      const h = harness([run('verdict'), run('quota_exhausted', q)]);
      const res = await evalLoop(h.deps);
      expect(h.calls).toEqual(['a', 'b']);
      expect(h.sleeps).toEqual([]);
      expect(res.stopped).toMatchObject({ case_id: 'b', not_run: ['c'] });
      expect(res.quota_waits).toEqual([]);
    }
  });

  it('other failures are not retried and do not stop the batch', async () => {
    const h = harness([run('model_error'), run('verdict'), run('verdict')]);
    const res = await evalLoop(h.deps);
    expect(h.calls).toEqual(['a', 'b', 'c']);
    expect(res.stopped).toBeNull();
    expect(LlmError).toBeDefined();
  });
});
