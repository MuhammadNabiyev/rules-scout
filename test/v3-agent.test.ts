import * as Sentry from '@sentry/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGeminiClient, LlmError } from '../src/agent/llm.ts';
import { runScout } from '../src/agent/run.ts';
import { renderReport } from '../src/report.ts';
import { makeCaptureStore, type CapturedSpan } from './helpers/capture.ts';
import { fakeHttp, NO_SLEEP, scriptedLlm, type ScriptStep } from './helpers/fakes.ts';
import { geminiCall, SITE_HTML, startMockGemini } from './helpers/servers.ts';

const { store, transport } = makeCaptureStore();
const A = 'https://hack.example/';
const B = 'https://hack.example/rules';
const RULES_HTML = `<html><head><title>Official rules</title></head><body><h2>Eligibility</h2><p>Employees of the sponsor are not eligible to win a prize. Entrants must be residents of a country where the contest is not prohibited by law, and must be at least eighteen years old at the time of entry. The sponsor may disqualify any entry that violates these official rules.</p></body></html>`;

beforeAll(() => {
  Sentry.init({ dsn: 'https://public@o0.ingest.sentry.io/0', transport, environment: 'v3', tracesSampleRate: 1.0, tracePropagationTargets: [] });
});
afterAll(async () => {
  await Sentry.close(2000);
});
beforeEach(() => store.clear());

async function spansOf(traceId: string | null): Promise<CapturedSpan[]> {
  await Sentry.flush(3000);
  return store.spans().filter((s) => s.trace_id === traceId);
}
const byOp = (spans: CapturedSpan[], op: string) => spans.filter((s) => s.op === op);
const isError = (s: CapturedSpan) => s.status !== undefined && s.status !== 'ok' && s.status !== 'unset';

const FINISH_OK = {
  eligible_country: { value: 'unknown' },
  solo_allowed: { value: 'yes', evidence_quote: 'The contest is open to individuals, teams of up to 4', source_url: A },
  students_only: { value: 'no', evidence_quote: 'Students and non-students are both welcome.', source_url: A },
  cash_prize: { kind: 'cash', total_usd: 7000, amounts_text: '$5,000 + $2,000', evidence_quote: 'First place: $5,000 in cash', source_url: A },
  deadline: { date: '2026-12-20', time: '17:00', timezone: 'PT', evidence_quote: 'Submissions are due December 20, 2026 at 5:00 PM PT.', source_url: A },
  what_to_submit: { items: ['public repository'], evidence_quote: 'A public repository, a 3 minute demo video and a written description.', source_url: A },
  red_flags: [],
};
const KEYWORDS = ['eligib', 'prize', 'deadline', 'due', 'team', 'student'];
const scoutV3 = (llm: ReturnType<typeof scriptedLlm>, extra: Partial<Parameters<typeof runScout>[0]> = {}) =>
  runScout({ url: A, version: 'v3', model: 'gemini-3.5-flash', llm, http: fakeHttp({ [A]: { body: SITE_HTML }, [B]: { body: RULES_HTML } }), sleep: NO_SLEEP, random: () => 0.5, ...extra });
const lastResponses = (req: { contents: Array<{ parts?: Array<{ functionResponse?: { name?: string; response?: Record<string, any> } }> }> }) =>
  (req.contents.at(-1)?.parts ?? []).map((p) => p.functionResponse).filter(Boolean) as Array<{ name?: string; response?: Record<string, any> }>;

describe('v3 loop: batch tools, three model calls', () => {
  it('fetches both pages in one call, extracts once, finishes: 3 model calls', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A, B] } }], usage: { in: 500, out: 30 } },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }], usage: { in: 900, out: 60 } },
      { call: [{ name: 'finish', args: FINISH_OK }], usage: { in: 2600, out: 300 } },
    ]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('verdict');
    expect(run.version).toBe('v3');
    expect(run.agent_name).toBe('Rules Scout v3');
    expect(run.totals).toMatchObject({ steps: 3, tool_calls: 3, tool_errors: 0, partial_tool_failures: 0, repeated_url_fetches: 0, model_retries: 0 });
    expect(run.tool_calls[0]).toMatchObject({ name: 'fetch_pages', batch_size: 2, batch_failed: 0 });
    expect(run.verdict?.validation.forced_unverified).toEqual([]);
    expect(run.verdict?.cash_prize.status).toBe('verified');
    expect(llm.requests[0]!.tools.map((t) => t.name)).toEqual(['fetch_pages', 'devpost_listing', 'extract_sections', 'finish']);
  });

  it('fetch_pages and extract_sections in the same turn: the extraction sees the pages fetched in that turn (3 calls end to end)', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      // round 2: fetch the linked rules page AND extract over every cached page, in one turn; the model could not know the new page id yet
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }, { name: 'fetch_pages', args: { urls: [B] } }] },
      { call: [{ name: 'finish', args: FINISH_OK }] },
    ]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('verdict');
    expect(run.totals).toMatchObject({ steps: 3, tool_calls: 4, tool_errors: 0 });
    const [extract, fetched] = lastResponses(llm.requests[2]!);
    expect(fetched?.name).toBe('fetch_pages'); // answers keep the order of the calls, even though fetch ran first
    expect(extract?.name).toBe('extract_sections');
    const sources = (extract?.response?.output.results as Array<{ source_url: string }>).map((r) => r.source_url);
    expect(sources).toEqual([A, B]);
    // the same two calls in v2/v1 order would have raced; here the fetch span finished before the extract span started
    const spans = byOp(await spansOf(run.trace_id), 'gen_ai.execute_tool');
    const fetchB = spans.find((x) => String(x.data['gen_ai.tool.call.arguments']).includes('/rules'))!;
    const extractSpan = spans.find((x) => x.data['gen_ai.tool.name'] === 'extract_sections')!;
    expect(fetchB.timestamp!).toBeLessThanOrEqual(extractSpan.start_timestamp!);
  });

  it('tells the model its budget: in the first prompt and in every tool result', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }] },
      { call: [{ name: 'finish', args: FINISH_OK }] },
    ]);
    await scoutV3(llm);
    expect(JSON.stringify(llm.requests[0]!.contents[0])).toContain('at most 6 model calls');
    expect(lastResponses(llm.requests[1]!)[0]?.response?.budget).toMatchObject({ model_calls_used: 1, model_calls_remaining: 5, model_calls_max: 6, target_finish_by_call: 5 });
    expect(lastResponses(llm.requests[2]!)[0]?.response?.budget).toMatchObject({ model_calls_used: 2, model_calls_remaining: 4 });
    expect(llm.requests[0]!.systemInstruction).toContain('ROUNDS');
  });

  it('v1 and v2 get neither a budget nor pruning', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: A } }] },
      { call: [{ name: 'extract_sections', args: { page_id: 'p1', keywords: ['prize'] } }] },
      { call: [{ name: 'finish', args: FINISH_OK }] },
    ]);
    const run = await runScout({ url: A, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({ [A]: { body: SITE_HTML } }), sleep: NO_SLEEP });
    expect(JSON.stringify(llm.requests)).not.toContain('budget');
    expect(run.steps.map((s) => s.digested_turns)).toEqual([0, 0, 0]);
    expect(run.steps[0]).toMatchObject({ retries: [], retry_wait_ms: 0, failure: null });
  });

  it('runs on the last allowed step with only `finish` allowed, and says so', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: ['prize'] } }] }, // repeated until the cap
    ]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('max_steps');
    expect(llm.requests).toHaveLength(6);
    expect(llm.requests[4]!.allowedFunctionNames).toBeUndefined();
    expect(llm.requests[5]!.allowedFunctionNames).toEqual(['finish']);
    expect(run.steps.at(-1)?.forced_finish).toBe(true);
    expect(lastResponses(llm.requests[5]!)[0]?.response?.budget).toMatchObject({ model_calls_remaining: 1 });
    expect(lastResponses(llm.requests[5]!)[0]?.response?.budget.instruction).toMatch(/LAST model call/);
  });

  it('enforces evidence like v2: an invented quote is forced to unverified', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }] },
      { call: [{ name: 'finish', args: { ...FINISH_OK, cash_prize: { ...FINISH_OK.cash_prize, evidence_quote: 'Grand prize: one million dollars in cash' } } }] },
    ]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('verdict');
    expect(run.verdict?.validation.forced_unverified).toContain('cash_prize');
    expect(run.verdict?.cash_prize).toMatchObject({ kind: 'unknown', status: 'unverified' });
    expect(run.verdict?.deadline.status).toBe('verified');
  });
});

describe('v3 loop: context pruning keeps tokens per call flat', () => {
  const TOPICS = ['prize', 'eligibility', 'deadline', 'team', 'student', 'country'];
  // 6 topics x 14 distinct paragraphs: one extract_sections call with all six keywords overflows the output cap
  const BIG = `<html><head><title>Big</title></head><body><h2>Rules</h2>${TOPICS.flatMap((t) => Array.from({ length: 14 }, (_, i) => `<p>Rule ${t}-${i}: for the ${t} requirement, entrants must follow clause ${i * 7 + 3} of the official terms, which explains in detail how the ${t} condition is checked and by whom.</p>`)).join('')}</body></html>`;
  const ALL = ['prize', 'eligib', 'deadline', 'team', 'student', 'country'];
  const emptyFinish = { ...FINISH_OK, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] } };

  it('old tool results become digests; v2 on the same page keeps growing', async () => {
    const v3 = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: ALL } }] },
      { call: [{ name: 'extract_sections', args: { keywords: [...ALL, 'clause'] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: [...ALL, 'terms'] } }] },
      { call: [{ name: 'finish', args: emptyFinish }] },
    ]);
    const v2 = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: A } }] },
      { call: [{ name: 'extract_sections', args: { page_id: 'p1', keywords: ALL } }] },
      { call: [{ name: 'extract_sections', args: { page_id: 'p1', keywords: [...ALL, 'clause'] } }] },
      { call: [{ name: 'extract_sections', args: { page_id: 'p1', keywords: [...ALL, 'terms'] } }] },
      { call: [{ name: 'finish', args: emptyFinish }] },
    ]);
    const http = fakeHttp({ [A]: { body: BIG } });
    const r3 = await scoutV3(v3, { http });
    const r2 = await runScout({ url: A, version: 'v2', model: 'gemini-3.5-flash', llm: v2, http: fakeHttp({ [A]: { body: BIG } }), sleep: NO_SLEEP });

    expect(r3.steps.map((s) => s.digested_turns)).toEqual([0, 0, 1, 2, 3]);
    expect(r2.steps.map((s) => s.digested_turns)).toEqual([0, 0, 0, 0, 0]);

    // the third call: the first extraction is only a digest, the second is still complete
    const third = JSON.stringify(v3.requests[3]!.contents);
    expect(third).toContain('"digest":true');
    expect(third).toContain('hit_lines');

    const c3 = r3.steps.map((s) => s.context_chars);
    const c2 = r2.steps.map((s) => s.context_chars);
    // v3's first extraction is larger (8,000 chars shared across pages, coverage-first), so it starts
    // above v2; what pruning buys is the slope: later calls grow by about half as much, and by call 5 it is smaller.
    expect(c3[2]!).toBeGreaterThan(c2[2]!);
    expect(c3[4]!).toBeLessThan(c2[4]! * 0.85);
    expect(c3[4]! - c3[2]!).toBeLessThan((c2[4]! - c2[2]!) * 0.65);
    expect(c3[4]! - c3[3]!).toBeLessThan((c2[4]! - c2[3]!) * 0.65);
    expect(r3.totals.context_chars_max).toBe(Math.max(...c3));
  });

  it('what the model needs later survives: page ids stay, and quotes still verify against the page store', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }] },
      { call: [{ name: 'extract_sections', args: { keywords: ['submit'] } }] },
      { call: [{ name: 'finish', args: FINISH_OK }] },
    ]);
    const run = await scoutV3(llm);
    const fetchTurn = JSON.stringify(llm.requests[3]!.contents[2]);
    expect(fetchTurn).toContain('"page_id":"p1"');
    expect(fetchTurn).toContain(A);
    expect(run.verdict?.validation.forced_unverified).toEqual([]); // evidence is checked against the page store, not the prompt
  });
});

describe('v3 loop: parallel function calls and partial failures', () => {
  const delayed = (http: ReturnType<typeof fakeHttp>) =>
    Object.assign(
      async (url: string, opts?: never) => {
        await new Promise((r) => setTimeout(r, 30));
        return http(url, opts);
      },
      { calls: http.calls },
    );

  it('several function calls in one turn run concurrently and are answered in order', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }, { name: 'fetch_pages', args: { urls: [B] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }, { name: 'finish', args: FINISH_OK }] },
    ]);
    const run = await scoutV3(llm, { http: delayed(fakeHttp({ [A]: { body: SITE_HTML }, [B]: { body: RULES_HTML } })) as never });
    expect(run.totals).toMatchObject({ steps: 2, tool_calls: 4, max_calls_per_turn: 2 });
    expect(run.outcome).toBe('verdict');
    expect(run.verdict?.validation.forced_unverified).toEqual([]);
    const responses = lastResponses(llm.requests[1]!);
    expect(responses.map((r) => r.name)).toEqual(['fetch_pages', 'fetch_pages']);

    const spans = byOp(await spansOf(run.trace_id), 'gen_ai.execute_tool').filter((s) => s.data['gen_ai.tool.name'] === 'fetch_pages');
    expect(spans).toHaveLength(2);
    const [x, y] = spans as [CapturedSpan, CapturedSpan];
    expect(x.start_timestamp!).toBeLessThan(y.timestamp!);
    expect(y.start_timestamp!).toBeLessThan(x.timestamp!); // they overlap in time
  });

  it('a batch where one URL fails is a successful call with a counted partial failure', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A, 'https://hack.example/missing'] } }] },
      { call: [{ name: 'extract_sections', args: { keywords: KEYWORDS } }] },
      { call: [{ name: 'finish', args: FINISH_OK }] },
    ]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('verdict');
    expect(run.totals).toMatchObject({ tool_errors: 0, partial_tool_failures: 1 });
    expect(run.tool_calls[0]).toMatchObject({ ok: true, batch_size: 2, batch_failed: 1 });
    const fetchSpan = byOp(await spansOf(run.trace_id), 'gen_ai.execute_tool').find((s) => s.data['gen_ai.tool.name'] === 'fetch_pages')!;
    expect(isError(fetchSpan)).toBe(false);
    expect(fetchSpan.data).toMatchObject({ 'scout.tool.batch_size': 2, 'scout.tool.batch_failed': 1 });
    const agent = byOp(await spansOf(run.trace_id), 'gen_ai.invoke_agent')[0]!;
    expect(agent.data['scout.partial_tool_failures']).toBe(1);
  });

  it('counts a URL that is fetched twice across fetch_pages calls', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [A] } }] },
      { call: [{ name: 'fetch_pages', args: { urls: [A, B] } }] },
      { call: [{ name: 'finish', args: { ...FINISH_OK, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] } } }] },
    ]);
    const run = await scoutV3(llm);
    expect(run.totals.repeated_url_fetches).toBe(1);
  });
});

describe('v3 loop: retries are visible', () => {
  const quota = (delay: number | null) =>
    new LlmError('raw', 429, delay, { code: 'RESOURCE_EXHAUSTED', quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', detail: 'You exceeded your current quota' });
  const ok = (name: string, args: Record<string, unknown>): ScriptStep => ({ call: [{ name, args }] });

  it('records status, code, quota and waits in the run JSON, and as retry.backoff spans next to the failed attempts', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([
      { error: quota(4000) },
      { error: new LlmError('busy', 503, null, { code: 'UNAVAILABLE', detail: 'The model is overloaded' }) },
      ok('fetch_pages', { urls: [A] }),
      ok('extract_sections', { keywords: KEYWORDS }),
      ok('finish', FINISH_OK),
    ]);
    const run = await scoutV3(llm, { sleep: async (ms) => void sleeps.push(ms) });
    expect(run.outcome).toBe('verdict');
    expect(sleeps).toEqual([4400, 1000]); // 4000 + 0.5*min(1000, 800), then 0.5 * (1000 * 2^1)
    expect(run.steps[0]?.retries).toMatchObject([
      { attempt: 1, status: 429, code: 'RESOURCE_EXHAUSTED', quota_metric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', server_delay_ms: 4000, wait_ms: 4400, message: 'You exceeded your current quota' },
      { attempt: 2, status: 503, code: 'UNAVAILABLE', server_delay_ms: null, wait_ms: 1000, message: 'The model is overloaded' },
    ]);
    expect(run.steps[0]?.model_retries).toBe(2);
    expect(run.totals.model_retries).toBe(2);

    const spans = await spansOf(run.trace_id);
    const agent = byOp(spans, 'gen_ai.invoke_agent')[0]!;
    const backoffs = byOp(spans, 'retry.backoff').sort((a, b) => a.start_timestamp! - b.start_timestamp!);
    expect(backoffs).toHaveLength(2);
    expect(backoffs.map((s) => s.name)).toEqual(['retry_backoff #1 after 429 RESOURCE_EXHAUSTED', 'retry_backoff #2 after 503 UNAVAILABLE']);
    expect(backoffs[0]!.parent_span_id).toBe(agent.span_id);
    expect(backoffs[0]!.data).toMatchObject({
      'scout.step': 1,
      'scout.retry.attempt': 1,
      'scout.retry.status': 429,
      'scout.retry.error_code': 'RESOURCE_EXHAUSTED',
      'scout.retry.quota_metric': 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      'scout.retry.server_delay_ms': 4000,
      'scout.retry.wait_ms': 4400,
      'scout.retry.policy_jitter': 'full',
      'error.type': 'RESOURCE_EXHAUSTED',
    });
    expect(agent.data).toMatchObject({ 'scout.model_retries': 2, 'scout.retry_policy': 'v3_jitter_budgeted' });
  });

  it('stops on the second long wait instead of burning the budget on blind retries', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([ok('fetch_pages', { urls: [A] }), { error: quota(28_000) }]);
    const run = await scoutV3(llm, { sleep: async (ms) => void sleeps.push(ms), random: () => 0 });
    expect(run.outcome).toBe('quota_exhausted');
    expect(sleeps).toEqual([28_000]); // first wait fits the 30 s budget, the second would not
    expect(run.error).toContain('quota exhausted');
    const failed = run.steps.at(-1)!;
    expect(failed).toMatchObject({ n: 2, model_retries: 1, failure: { reason: 'quota_exhausted', status: 429, code: 'RESOURCE_EXHAUSTED', server_delay_ms: 28_000 } });
    expect(failed.retries[0]).toMatchObject({ server_delay_ms: 28_000, quota_metric: expect.stringContaining('free_tier') });
    expect(run.totals.model_retries).toBe(1);
  });

  it('quota_exhausted: no retry for a 37 s hint, recorded in the run JSON and as a span error', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([{ error: quota(37_000) }]);
    const run = await scoutV3(llm, { sleep: async (ms) => void sleeps.push(ms) });
    expect(run.outcome).toBe('quota_exhausted');
    expect(sleeps).toEqual([]);
    expect(llm.requests).toHaveLength(1);
    expect(run.quota).toEqual({ metric: expect.stringContaining('free_tier_requests'), id: null, server_delay_ms: 37_000, remaining_budget_ms: 30_000, step: 1, code: 'RESOURCE_EXHAUSTED' });
    expect(run.steps[0]).toMatchObject({ model_retries: 0, failure: { reason: 'quota_exhausted', status: 429 } });

    const spans = await spansOf(run.trace_id);
    const giveUp = byOp(spans, 'retry.give_up');
    expect(giveUp).toHaveLength(1);
    expect(isError(giveUp[0]!)).toBe(true);
    expect(giveUp[0]!.name).toBe('retry_give_up (quota_exhausted) after 429 RESOURCE_EXHAUSTED');
    expect(giveUp[0]!.data).toMatchObject({ 'error.type': 'quota_exhausted', 'scout.retry.server_delay_ms': 37_000, 'scout.retry.remaining_budget_ms': 30_000, 'scout.retry.status': 429 });
    expect(giveUp[0]!.parent_span_id).toBe(byOp(spans, 'gen_ai.invoke_agent')[0]!.span_id);
    const agent = byOp(spans, 'gen_ai.invoke_agent')[0]!;
    expect(isError(agent)).toBe(true);
    expect(agent.data).toMatchObject({ 'scout.outcome': 'quota_exhausted', 'scout.quota_exhausted': true, 'scout.quota_server_delay_ms': 37_000 });
    expect(byOp(spans, 'retry.backoff')).toHaveLength(0);
  });

  it('v1 replay of the live failure: waits the 37 s it was asked for, then stops at the ~1 h delay (2 requests, not 4)', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([{ error: quota(37_000) }, { error: quota(3_780_000) }]);
    const run = await runScout({ url: A, version: 'v1', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: async (ms) => void sleeps.push(ms) });
    expect(run.outcome).toBe('quota_exhausted');
    expect(sleeps).toEqual([37_000]);
    expect(llm.requests).toHaveLength(2);
    expect(run.quota).toMatchObject({ server_delay_ms: 3_780_000, remaining_budget_ms: 45_000 });
    expect(renderReport(run)).toMatch(/Quota exhausted at step 1: .*free_tier_requests; the server asked for a 63 min delay/);
  });

  it('v2 keeps its delays but now also records why it retried', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([{ error: quota(28_000) }, { call: [{ name: 'finish', args: FINISH_OK }] }]);
    const run = await runScout({ url: A, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({ [A]: { body: SITE_HTML } }), sleep: async (ms) => void sleeps.push(ms) });
    expect(sleeps).toEqual([28_000]); // legacy: waits as long as the server asked, no budget, no jitter
    expect(run.steps[0]?.retries[0]).toMatchObject({ status: 429, code: 'RESOURCE_EXHAUSTED', server_delay_ms: 28_000, wait_ms: 28_000 });
  });

  it('a real SDK 429 (QuotaFailure + RetryInfo body) shows up with its cause in the run and the text report', async () => {
    const body = {
      error: {
        code: 429,
        message: 'You exceeded your current quota. Please retry in 4.2s.',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count', quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier' }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '4s' },
        ],
      },
    };
    const gemini = await startMockGemini((_r, i) => (i === 0 ? { status: 429, json: body } : { json: geminiCall('finish', FINISH_OK, { prompt: 50, out: 5 }) }));
    const sleeps: number[] = [];
    try {
      const llm = createGeminiClient({ apiKey: 'mock', baseUrl: gemini.baseUrl, manualSentryWrap: true });
      const run = await runScout({ url: A, version: 'v3', model: 'gemini-3.5-flash', llm, http: fakeHttp({ [A]: { body: SITE_HTML } }), sleep: async (ms) => void sleeps.push(ms), random: () => 0 });
      expect(run.outcome).toBe('verdict');
      expect(sleeps).toEqual([4000]);
      expect(run.steps[0]?.retries[0]).toMatchObject({
        status: 429,
        code: 'RESOURCE_EXHAUSTED',
        quota_metric: 'generativelanguage.googleapis.com/generate_content_free_tier_input_token_count',
        server_delay_ms: 4000,
      });
      const report = renderReport(run);
      expect(report).toContain('Retry: step 1 attempt 1 after 429 RESOURCE_EXHAUSTED');
      expect(report).toContain('generate_content_free_tier_input_token_count');
      const spans = await spansOf(run.trace_id);
      expect(byOp(spans, 'gen_ai.generate_content').filter(isError)).toHaveLength(1);
      expect(byOp(spans, 'retry.backoff')).toHaveLength(1);
    } finally {
      await gemini.close();
    }
  });

  it('retries a dropped connection (v3) with jitter', async () => {
    const llm = scriptedLlm([{ error: new LlmError('fetch failed', null, null, { code: 'NETWORK_ERROR' }) }, ok('fetch_pages', { urls: [A] }), ok('extract_sections', { keywords: KEYWORDS }), ok('finish', FINISH_OK)]);
    const run = await scoutV3(llm);
    expect(run.outcome).toBe('verdict');
    expect(run.steps[0]?.retries[0]).toMatchObject({ status: null, code: 'NETWORK_ERROR', wait_ms: 500 });
  });
});
