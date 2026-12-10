import * as Sentry from '@sentry/node';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createGeminiClient, LlmError, parseRetryDelayMs } from '../src/agent/llm.ts';
import { MAX_MODEL_RETRIES, runScout } from '../src/agent/run.ts';
import { httpGet } from '../src/http.ts';
import { makeCaptureStore, type CapturedSpan } from './helpers/capture.ts';
import { fakeHttp, NO_SLEEP, scriptedLlm } from './helpers/fakes.ts';
import { geminiCall, SITE_HTML, startMockGemini, startMockSite } from './helpers/servers.ts';

const { store, transport } = makeCaptureStore();
const URL_ = 'https://hack.example/';

beforeAll(() => {
  Sentry.init({
    dsn: 'https://public@o0.ingest.sentry.io/0',
    transport,
    environment: 'v2',
    tracesSampleRate: 1.0,
    tracePropagationTargets: [],
    // the googleGenAIIntegration needs the --import hook; unit tests use the explicit client wrapper instead
  });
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
  solo_allowed: { value: 'yes', evidence_quote: 'The contest is open to individuals, teams of up to 4', source_url: URL_ },
  students_only: { value: 'no', evidence_quote: 'Students and non-students are both welcome.', source_url: URL_ },
  cash_prize: { kind: 'cash', total_usd: 7000, amounts_text: '$5,000 + $2,000', evidence_quote: 'First place: $5,000 in cash', source_url: URL_ },
  deadline: { date: '2026-12-20', time: '17:00', timezone: 'PT', evidence_quote: 'Submissions are due December 20, 2026 at 5:00 PM PT.', source_url: URL_ },
  what_to_submit: { items: ['public repository', 'demo video'], evidence_quote: 'A public repository, a 3 minute demo video and a written description.', source_url: URL_ },
  red_flags: [],
};

describe('fake two-step agent loop: span tree', () => {
  it('emits invoke_agent -> execute_tool spans with the documented attributes', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: URL_ } }], usage: { in: 400, out: 30 } },
      { call: [{ name: 'finish', args: FINISH_OK }], usage: { in: 900, out: 250, thoughts: 50 } },
    ]);
    const http = fakeHttp({ [URL_]: { body: SITE_HTML } });
    const run = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm, http, sleep: NO_SLEEP, conversationId: 'conv-test-1' });

    expect(run.outcome).toBe('verdict');
    expect(run.totals).toMatchObject({ steps: 2, tool_calls: 2, tool_errors: 0, tokens_in: 1300, tokens_out: 330, thinking_tokens: 50 });
    expect(run.totals.cost_usd_estimate).toBeCloseTo((1300 * 1.5 + 330 * 9.0) / 1e6, 10);
    expect(run.verdict?.validation.forced_unverified).toEqual([]);
    expect(run.verdict?.deadline.status).toBe('verified');

    const spans = await spansOf(run.trace_id);
    const agents = byOp(spans, 'gen_ai.invoke_agent');
    const tools = byOp(spans, 'gen_ai.execute_tool');
    expect(agents).toHaveLength(1);
    expect(tools.map((t) => t.name).sort()).toEqual(['execute_tool fetch_page', 'execute_tool finish']);
    const agent = agents[0]!;
    expect(agent.name).toBe('invoke_agent Rules Scout v2');
    expect(agent.data).toMatchObject({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'Rules Scout v2',
      'gen_ai.request.model': 'gemini-3.5-flash',
      'gen_ai.conversation.id': 'conv-test-1',
      'scout.version': 'v2',
      'scout.url': URL_,
      'scout.steps': 2,
      'scout.tokens_in': 1300,
      'scout.tokens_out': 330,
      'scout.outcome': 'verdict',
    });
    expect(agent.data['scout.cost_usd_estimate']).toBeCloseTo(0.00492, 5);
    for (const t of tools) {
      expect(t.parent_span_id).toBe(agent.span_id);
      expect(t.data['gen_ai.operation.name']).toBe('execute_tool');
      expect(t.data['gen_ai.agent.name']).toBe('Rules Scout v2');
      expect(t.data['gen_ai.conversation.id']).toBe('conv-test-1');
      expect(isError(t)).toBe(false);
    }
    const fetchSpan = tools.find((t) => t.data['gen_ai.tool.name'] === 'fetch_page')!;
    expect(JSON.parse(fetchSpan.data['gen_ai.tool.call.arguments'] as string)).toEqual({ url: URL_ });
    expect(fetchSpan.data['scout.tool.raw_bytes']).toBe(Buffer.byteLength(SITE_HTML));
    expect(fetchSpan.data['scout.tool.output_chars']).toBeGreaterThan(100);
    expect(fetchSpan.data['scout.tool.output_chars']).toBeLessThan(SITE_HTML.length);
  });

  it('marks failed tool calls as errors (403) while the run itself still succeeds', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: 'https://cool.devpost.com/rules' } }] },
      { call: [{ name: 'finish', args: { ...FINISH_OK, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] } } }] },
    ]);
    const http = fakeHttp({ 'https://cool.devpost.com/rules': { status: 403, body: 'denied' } });
    const run = await runScout({ url: 'https://cool.devpost.com/', version: 'v2', model: 'gemini-3.5-flash', llm, http, sleep: NO_SLEEP });
    expect(run.outcome).toBe('verdict');
    expect(run.totals.tool_errors).toBe(1);
    expect(run.tool_calls[0]).toMatchObject({ name: 'fetch_page', ok: false, error_type: 'blocked', http_status: 403 });
    const spans = await spansOf(run.trace_id);
    const failed = byOp(spans, 'gen_ai.execute_tool').filter(isError);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data['error.type']).toBe('blocked');
    expect(failed[0]!.data['scout.http_status']).toBe(403);
    expect(isError(byOp(spans, 'gen_ai.invoke_agent')[0]!)).toBe(false);
  });
});

describe('v2 guard rails', () => {
  it('never requests a blocked URL twice, even if the model insists', async () => {
    const blocked = 'https://cool.devpost.com/rules';
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: blocked } }] },
      { call: [{ name: 'fetch_page', args: { url: blocked } }] },
      { call: [{ name: 'finish', args: { ...FINISH_OK, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] } } }] },
    ]);
    const http = fakeHttp({ [blocked]: { status: 403, body: 'denied' } });
    const run = await runScout({ url: blocked, version: 'v2', model: 'gemini-3.5-flash', llm, http, sleep: NO_SLEEP });
    expect(http.calls).toEqual([blocked]);
    expect(run.tool_calls.map((c) => c.error_type)).toEqual(['blocked', 'repeat_blocked', null]);
    expect(run.totals.repeated_url_fetches).toBe(1);
  });

  it('forces finish on the last allowed step and caps output tokens; v1 does neither', async () => {
    const mk = () =>
      scriptedLlm([
        { call: [{ name: 'fetch_page', args: { url: URL_ } }] },
        { call: [{ name: 'fetch_page', args: { url: 'https://hack.example/rules' } }] },
        { call: [{ name: 'finish', args: FINISH_OK }] },
      ]);
    const http = () => fakeHttp({ [URL_]: { body: SITE_HTML }, 'https://hack.example/rules': { body: SITE_HTML } });
    const l2 = mk();
    const r2 = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm: l2, http: http(), maxSteps: 3, sleep: NO_SLEEP });
    expect(r2.outcome).toBe('verdict');
    expect(l2.requests.map((r) => r.allowedFunctionNames)).toEqual([undefined, undefined, ['finish']]);
    expect(l2.requests.every((r) => r.maxOutputTokens === 4096)).toBe(true);
    expect(l2.requests[0]!.tools.map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'extract_sections', 'finish']);

    const l1 = mk();
    await runScout({ url: URL_, version: 'v1', model: 'gemini-3.5-flash', llm: l1, http: http(), maxSteps: 3, sleep: NO_SLEEP });
    expect(l1.requests.every((r) => r.allowedFunctionNames === undefined && r.maxOutputTokens === undefined)).toBe(true);
    expect(l1.requests[0]!.tools.map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'finish']);
  });

  it('ends with max_steps and an error status when the model never finishes', async () => {
    const llm = scriptedLlm([{ call: [{ name: 'fetch_page', args: { url: URL_ } }] }]);
    const run = await runScout({ url: URL_, version: 'v1', model: 'gemini-3.5-flash', llm, http: fakeHttp({ [URL_]: { body: SITE_HTML } }), maxSteps: 3, sleep: NO_SLEEP });
    expect(run.outcome).toBe('max_steps');
    expect(run.totals.steps).toBe(3);
    expect(run.totals.repeated_url_fetches).toBe(2);
    expect(run.verdict).toBeNull();
    const agent = byOp(await spansOf(run.trace_id), 'gen_ai.invoke_agent')[0]!;
    expect(isError(agent)).toBe(true);
    expect(agent.data['scout.outcome']).toBe('max_steps');
  });

  it('stops after the schema rejects finish more than twice', async () => {
    const llm = scriptedLlm([{ call: [{ name: 'finish', args: { eligible_country: { value: 'perhaps' } } }] }]);
    const run = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: NO_SLEEP });
    expect(run.outcome).toBe('invalid_verdict');
    expect(run.totals.steps).toBe(3);
    expect(run.totals.tool_errors).toBe(3);
  });
});

describe('model errors', () => {
  it('retries 429/503 with the delay the API asked for, and records the retries', async () => {
    const sleeps: number[] = [];
    const llm = scriptedLlm([{ error: new LlmError('quota', 429, 5000) }, { error: new LlmError('busy', 503, null) }, { call: [{ name: 'finish', args: FINISH_OK }] }]);
    const run = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: async (ms) => void sleeps.push(ms) });
    expect(sleeps).toEqual([5000, 4000]);
    expect(run.steps[0]?.model_retries).toBe(2);
    expect(run.totals.model_retries).toBe(2);
  });

  it('gives up after the retry budget and reports model_error', async () => {
    const llm = scriptedLlm([{ error: new LlmError('quota', 429, 1000) }]);
    const run = await runScout({ url: URL_, version: 'v1', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: NO_SLEEP });
    expect(run.outcome).toBe('model_error');
    expect(llm.requests).toHaveLength(MAX_MODEL_RETRIES + 1);
    expect(isError(byOp(await spansOf(run.trace_id), 'gen_ai.invoke_agent')[0]!)).toBe(true);
  });

  it('does not retry client errors (400)', async () => {
    const llm = scriptedLlm([{ error: new LlmError('bad request', 400, null) }]);
    const run = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: NO_SLEEP });
    expect(run.outcome).toBe('model_error');
    expect(llm.requests).toHaveLength(1);
  });
});

describe('what the model sees: v1 raw HTML vs v2 reduced output', () => {
  const lastToolResult = (llm: ReturnType<typeof scriptedLlm>) => JSON.stringify(llm.requests[1]!.contents.at(-1));
  const big = `<html><head><title>Big</title></head><body>${'<div class="row"><span>noise</span></div>'.repeat(4000)}<h2>Prizes</h2><p>Prize: $100 in cash for the best project. The contest is open to individuals and teams in every country, and the submission deadline is announced on the rules page below. Judges look at originality, technical depth and the clarity of the write-up, and every winner is paid out in cash within thirty days.</p></body></html>`;

  it('v1 feeds raw HTML to the model; v2 feeds a page_id and outline only', async () => {
    const script = [{ call: [{ name: 'fetch_page', args: { url: URL_ } }] }, { call: [{ name: 'finish', args: FINISH_OK }] }];
    const l1 = scriptedLlm(script);
    const r1 = await runScout({ url: URL_, version: 'v1', model: 'gemini-3.5-flash', llm: l1, http: fakeHttp({ [URL_]: { body: big } }), sleep: NO_SLEEP });
    const l2 = scriptedLlm(script);
    const r2 = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm: l2, http: fakeHttp({ [URL_]: { body: big } }), sleep: NO_SLEEP });
    expect(lastToolResult(l1)).toContain('<div class=');
    expect(lastToolResult(l1).length).toBeGreaterThan(150_000);
    expect(lastToolResult(l2)).not.toContain('<div');
    expect(lastToolResult(l2)).toContain('page_id');
    expect(lastToolResult(l2).length).toBeLessThan(2_000);
    expect(r1.totals.tool_output_chars).toBeGreaterThan(50 * r2.totals.tool_output_chars);
  });
});

describe('retry delay parsing', () => {
  it('prefers RetryInfo, falls back to message text, else null', () => {
    expect(parseRetryDelayMs('{"error":{"message":"Please retry in 3.5s.","details":[{"retryDelay":"4s"}]}}')).toBe(4000);
    expect(parseRetryDelayMs('Quota exceeded. Please retry in 3.5s.')).toBe(3500);
    expect(parseRetryDelayMs('boom')).toBeNull();
  });
});

describe('real @google/genai SDK against a local mock server', () => {
  it('produces gen_ai.generate_content spans with model + token usage under the agent span', async () => {
    const site = await startMockSite({ '/': { body: SITE_HTML } });
    const pageUrl = `${site.baseUrl}/`;
    const gemini = await startMockGemini((_req, i) => {
      if (i === 0) return { json: geminiCall('fetch_page', { url: pageUrl }, { prompt: 300, out: 20, thoughts: 0 }) };
      if (i === 1) return { json: geminiCall('extract_sections', { page_id: 'p1', keywords: ['eligib'] }, { prompt: 700, out: 30, thoughts: 12 }) };
      return { json: geminiCall('finish', { ...FINISH_OK, solo_allowed: { ...FINISH_OK.solo_allowed, source_url: pageUrl } }, { prompt: 1100, out: 200, thoughts: 50 }) };
    });
    try {
      const llm = createGeminiClient({ apiKey: 'mock', baseUrl: gemini.baseUrl, manualSentryWrap: true });
      const run = await runScout({ url: pageUrl, version: 'v2', model: 'gemini-3.5-flash', llm, http: (u, o) => httpGet(u, { ...o, allowPrivateHosts: true }) });
      expect(run.outcome).toBe('verdict');
      expect(run.totals).toMatchObject({ steps: 3, tokens_in: 2100, tokens_out: 312 });
      expect(gemini.requests[0]!.body.generationConfig).toMatchObject({ maxOutputTokens: 4096 });
      expect(gemini.requests[0]!.body.toolConfig.functionCallingConfig.mode).toBe('ANY');

      const spans = await spansOf(run.trace_id);
      const agent = byOp(spans, 'gen_ai.invoke_agent')[0]!;
      const chats = byOp(spans, 'gen_ai.generate_content');
      expect(chats).toHaveLength(3);
      expect(chats.map((c) => c.data['gen_ai.usage.input_tokens'])).toEqual([300, 700, 1100]);
      expect(chats.map((c) => c.data['gen_ai.usage.output_tokens'])).toEqual([20, 42, 250]);
      for (const c of chats) {
        expect(c.parent_span_id).toBe(agent.span_id);
        expect(c.data['gen_ai.request.model']).toBe('gemini-3.5-flash');
        expect(c.data['gen_ai.conversation.id']).toBe(run.conversation_id);
      }
      expect(byOp(spans, 'gen_ai.execute_tool')).toHaveLength(3);
    } finally {
      await gemini.close();
      await site.close();
    }
  });

  it('maps a real 429 (RetryInfo) from the API to a retry that waits as long as the server asked', async () => {
    const quota = { error: { code: 429, message: 'Quota exceeded for metric generate_content_free_tier_requests. Please retry in 3.5s.', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '4s' }] } };
    const gemini = await startMockGemini((_req, i) => (i === 0 ? { status: 429, json: quota } : { json: geminiCall('finish', FINISH_OK, { prompt: 50, out: 5 }) }));
    const sleeps: number[] = [];
    try {
      const llm = createGeminiClient({ apiKey: 'mock', baseUrl: gemini.baseUrl, manualSentryWrap: true });
      const run = await runScout({ url: URL_, version: 'v2', model: 'gemini-3.5-flash', llm, http: fakeHttp({}), sleep: async (ms) => void sleeps.push(ms) });
      expect(sleeps).toEqual([4000]);
      expect(run.steps[0]?.model_retries).toBe(1);
      expect(run.outcome).toBe('verdict');
      const spans = await spansOf(run.trace_id);
      const chats = byOp(spans, 'gen_ai.generate_content');
      expect(chats).toHaveLength(2);
      expect(chats.filter(isError)).toHaveLength(1); // the failed attempt is visible in the trace
    } finally {
      await gemini.close();
    }
  });
});
