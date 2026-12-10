// The agent loop, instrumented with Sentry Agent Tracing.
//
// Span tree produced per run (op -> name):
//   gen_ai.invoke_agent  "invoke_agent Rules Scout v3"        manual (this file)
//     gen_ai.generate_content "generate_content <model>"       automatic (googleGenAIIntegration), one per model attempt
//       http.client POST generativelanguage.googleapis.com     automatic (fetch instrumentation)
//     retry.backoff "retry_backoff #1 after 429 RESOURCE_EXHAUSTED"   manual (retry.ts), one per wait between attempts
//     gen_ai.execute_tool  "execute_tool fetch_pages"          manual (this file), one per tool call (parallel calls overlap)
//       http.client GET <page url>                             automatic

import * as Sentry from '@sentry/node';
import type { Part } from '@google/genai';
import { agentName, DEFAULT_PROFILE, profileToText, sentryTraceUrl, type EntrantProfile, type Version } from '../config.ts';
import { httpGet, type HttpGet } from '../http.ts';
import { estimateCostUsd, sumCosts } from '../pricing.ts';
import { toolsFor, FetchPolicy, PageStore, type AgentState, type Tool, type ToolContext, type ToolOutcome } from '../tools/index.ts';
import { MAX_INVALID_FINISH } from '../tools/finish.ts';
import { normalizeVerdict, type Verdict } from '../verdict.ts';
import type { LlmClient, LlmResult } from './llm.ts';
import { buildView, contextChars, genericDigest, type Turn } from './history.ts';
import { systemPrompt, userPrompt } from './prompts.ts';
import { callWithRetry, ModelCallError, RETRY_LEGACY, RETRY_V3, type QuotaDetails, type RetryPolicy, type RetryRecord } from './retry.ts';

export { MAX_MODEL_RETRIES } from './retry.ts';

export interface VersionConfig {
  /** hard stop on model calls. v1: a safety fuse only (the naive agent has no real budget). v2: a design limit. */
  maxSteps: number;
  maxOutputTokens: number | undefined;
  enforceEvidence: boolean;
  /** on the last allowed step, restrict the model to `finish` */
  forceFinishOnLastStep: boolean;
  /** how failed model calls are retried (v1/v2 keep the original delays; v3 uses jittered backoff with a total wait cap) */
  retry: RetryPolicy;
  /** v3: replace older tool outputs in the history with their digest */
  pruneHistory: boolean;
  /** v3: within one model turn, run fetches first, then extract_sections (so it sees pages fetched in the same turn), then finish */
  phasedTools: boolean;
  /** v3: how many of the most recent tool turns stay in full when pruning */
  keepRecentToolTurns: number;
  /** v3: tell the model its remaining budget on every turn; the number is the call count it should aim to finish by */
  budgetAim: number | null;
}

export const VERSION_CONFIG: Record<Version, VersionConfig> = {
  v1: { maxSteps: 30, maxOutputTokens: undefined, enforceEvidence: false, forceFinishOnLastStep: false, retry: RETRY_LEGACY, pruneHistory: false, phasedTools: false, keepRecentToolTurns: 0, budgetAim: null },
  v2: { maxSteps: 10, maxOutputTokens: 4096, enforceEvidence: true, forceFinishOnLastStep: true, retry: RETRY_LEGACY, pruneHistory: false, phasedTools: false, keepRecentToolTurns: 0, budgetAim: null },
  v3: { maxSteps: 6, maxOutputTokens: 4096, enforceEvidence: true, forceFinishOnLastStep: true, retry: RETRY_V3, pruneHistory: true, phasedTools: true, keepRecentToolTurns: 1, budgetAim: 5 },
};

const SPAN_TEXT_LIMIT = 2000;

/** quota_exhausted: the model API said "out of quota, come back later" (429 with a delay we would not wait for); retrying cannot help */
export type Outcome = 'verdict' | 'max_steps' | 'model_error' | 'quota_exhausted' | 'no_verdict' | 'invalid_verdict';

export interface StepSummary {
  n: number;
  latency_ms: number;
  tokens_in: number;
  tokens_out: number;
  thinking_tokens: number;
  cost_usd: number | null;
  finish_reason: string | null;
  tool_calls: string[];
  model_retries: number;
  /** one record per retry: status, API error code, quota metric, server delay, wait. Empty when the call went through first time. */
  retries: RetryRecord[];
  /** time spent sleeping between attempts (part of latency_ms) */
  retry_wait_ms: number;
  /** size of the history sent to the model for this call, in JSON characters */
  context_chars: number;
  /** how many older tool turns were sent as digests instead of in full (v3 pruning) */
  digested_turns: number;
  /** set when the call failed for good: why, and with which status/code */
  failure: { reason: string; status: number | null; code: string | null; quota_metric?: string | null; quota_id?: string | null; server_delay_ms?: number | null } | null;
  forced_finish: boolean;
}

export interface ToolCallSummary {
  step: number;
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  error_type: string | null;
  http_status: number | null;
  latency_ms: number;
  /** characters of tool output handed to the model */
  output_chars: number;
  /** bytes downloaded from the network for this call */
  raw_bytes: number;
  fault_injected: boolean;
  /** batch tools (v3): items requested / items that failed; null for single-item tools */
  batch_size: number | null;
  batch_failed: number | null;
}

export interface RunTotals {
  steps: number;
  tool_calls: number;
  tool_errors: number;
  tokens_in: number;
  tokens_out: number;
  thinking_tokens: number;
  cost_usd_estimate: number | null;
  page_bytes_raw: number;
  tool_output_chars: number;
  model_retries: number;
  /** total time spent waiting between model-call attempts */
  retry_wait_ms: number;
  repeated_url_fetches: number;
  /** batch items that failed inside a call that still succeeded overall (v3 partial failure) */
  partial_tool_failures: number;
  /** most function calls the model issued in a single turn (parallel calling) */
  max_calls_per_turn: number;
  /** largest history sent to the model in one call, in JSON characters */
  context_chars_max: number;
}

export interface RunSummary {
  schema: 'rules-scout.run/1';
  run_id: string;
  started_at: string;
  finished_at: string;
  version: Version;
  agent_name: string;
  model: string;
  url: string;
  profile: EntrantProfile;
  conversation_id: string;
  trace_id: string | null;
  sentry_trace_url: string | null;
  outcome: Outcome;
  error: string | null;
  latency_ms: number;
  totals: RunTotals;
  steps: StepSummary[];
  tool_calls: ToolCallSummary[];
  verdict: Verdict | null;
  fault_injection: string[];
  /** set when outcome is quota_exhausted: which quota, what the server asked for, what we were willing to wait */
  quota: (QuotaDetails & { step: number; code: string | null }) | null;
}

export interface RunInput {
  url: string;
  version: Version;
  model: string;
  llm: LlmClient;
  profile?: EntrantProfile;
  http?: HttpGet;
  injectBlock?: string[];
  conversationId?: string;
  runId?: string;
  maxSteps?: number;
  userId?: string;
  /** test hook: replaces the real sleep between model retries */
  sleep?: (ms: number) => Promise<void>;
  /** test hook: replaces Math.random for retry jitter */
  random?: () => number;
  now?: () => Date;
}

/** Gemini wants an object: {output: ...} on success, {error: ...} on failure (tool errors already carry an "error" key). */
export function functionResponseBody(o: ToolOutcome): Record<string, unknown> {
  if (o.ok) return { output: o.output };
  const out = o.output;
  return out && typeof out === 'object' && 'error' in out ? (out as Record<string, unknown>) : { error: out };
}

function truncate(s: string, n = SPAN_TEXT_LIMIT): string {
  return s.length <= n ? s : `${s.slice(0, n)}...[truncated, ${s.length} chars total]`;
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? 'null';
  } catch {
    return '"[unserialisable]"';
  }
}

export function newRunId(now: Date = new Date()): string {
  const ts = now.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\.\d+Z$/, '');
  return `${ts}-${Math.random().toString(36).slice(2, 7)}`;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function executeToolSpan(
  call: { name: string; args: Record<string, unknown> },
  tool: Tool | undefined,
  ctx: ToolContext,
  meta: { step: number; agent: string; conversationId: string; version: Version },
): Promise<{ outcome: ToolOutcome; summary: ToolCallSummary }> {
  return Sentry.startSpan(
    {
      op: 'gen_ai.execute_tool',
      name: `execute_tool ${call.name}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.agent.name': meta.agent,
        'gen_ai.tool.name': call.name,
        ...(tool ? { 'gen_ai.tool.description': tool.description.slice(0, 300) } : {}),
        'gen_ai.tool.call.arguments': truncate(safeJson(call.args)),
        'gen_ai.conversation.id': meta.conversationId,
        'scout.version': meta.version,
        'scout.step': meta.step,
      },
    },
    async (span) => {
      const t0 = performance.now();
      let outcome: ToolOutcome;
      if (!tool) {
        outcome = { ok: false, errorType: 'unknown_tool', output: { error: { type: 'unknown_tool', message: `No tool named "${call.name}".` } } };
      } else {
        try {
          outcome = await tool.execute(call.args, ctx);
        } catch (e) {
          Sentry.captureException(e);
          outcome = { ok: false, errorType: 'exception', output: { error: { type: 'exception', message: (e as Error).message } } };
        }
      }
      const latency = performance.now() - t0;
      const outputJson = safeJson(outcome.output);
      span.setAttributes({
        'gen_ai.tool.call.result': truncate(outputJson),
        'scout.tool.output_chars': outputJson.length,
        'scout.tool.raw_bytes': outcome.rawBytes ?? 0,
        'scout.tool.ok': outcome.ok,
        ...(outcome.httpStatus !== undefined ? { 'scout.http_status': outcome.httpStatus } : {}),
        ...(outcome.faultInjected ? { 'scout.fault_injected': true } : {}),
        ...(outcome.batch
          ? {
              'scout.tool.batch_size': outcome.batch.size,
              'scout.tool.batch_failed': outcome.batch.failed,
              ...(outcome.batch.errorTypes.length ? { 'scout.tool.batch_error_types': outcome.batch.errorTypes.join(',') } : {}),
            }
          : {}),
      });
      if (!outcome.ok) {
        span.setStatus({ code: 2, message: outcome.errorType ?? 'tool_error' });
        span.setAttribute('error.type', outcome.errorType ?? 'tool_error');
      }
      return {
        outcome,
        summary: {
          step: meta.step,
          name: call.name,
          args: call.args,
          ok: outcome.ok,
          error_type: outcome.ok ? null : (outcome.errorType ?? 'tool_error'),
          http_status: outcome.httpStatus ?? null,
          latency_ms: Math.round(latency),
          output_chars: outputJson.length,
          raw_bytes: outcome.rawBytes ?? 0,
          fault_injected: Boolean(outcome.faultInjected),
          batch_size: outcome.batch?.size ?? null,
          batch_failed: outcome.batch?.failed ?? null,
        },
      };
    },
  );
}

export async function runScout(input: RunInput): Promise<RunSummary> {
  const now = input.now ?? (() => new Date());
  const started = now();
  const cfg = VERSION_CONFIG[input.version];
  const maxSteps = input.maxSteps ?? cfg.maxSteps;
  const profile = input.profile ?? DEFAULT_PROFILE;
  const runId = input.runId ?? newRunId(started);
  const conversationId = input.conversationId ?? `scout-${runId}`;
  const agent = agentName(input.version);
  const tools = toolsFor(input.version);
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const state: AgentState = { rawVerdict: null, invalidFinishCount: 0 };
  const ctx: ToolContext = {
    version: input.version,
    pages: new PageStore(),
    policy: new FetchPolicy(),
    http: input.http ?? httpGet,
    injectBlock: input.injectBlock ?? [],
    state,
    // v3 only: fetch_pages accepts the input URL and links seen on fetched pages, nothing the model made up
    ...(input.version === 'v3' ? { startUrl: input.url } : {}),
  };
  const budgetAim = cfg.budgetAim === null ? null : Math.min(cfg.budgetAim, maxSteps);
  const prompt = userPrompt(input.url, profile, started.toISOString().slice(0, 10), budgetAim === null ? undefined : { maxSteps, aim: budgetAim });
  const sleep = input.sleep ?? realSleep;
  const random = input.random ?? Math.random;
  const system = systemPrompt(input.version);

  const steps: StepSummary[] = [];
  const toolCalls: ToolCallSummary[] = [];
  // History as full/digest pairs; what is sent each step is a view of it (see history.ts). v1/v2 always send everything.
  const turns: Turn[] = [{ full: { role: 'user', parts: [{ text: prompt }] } }];
  // mutable run state, written from inside the span callback
  const rs: { outcome: Outcome; error: string | null; traceId: string | null; verdict: Verdict | null; totals: RunTotals; quota: RunSummary['quota'] } = {
    outcome: 'no_verdict',
    error: null,
    quota: null,
    traceId: null,
    verdict: null,
    totals: computeTotals([], []),
  };
  const t0 = performance.now();

  await Sentry.withIsolationScope(async () => {
    // Conversations view: every AI span of this run shares one conversation id.
    Sentry.setConversationId(conversationId);
    Sentry.setUser({ id: input.userId ?? 'rules-scout-cli' });
    Sentry.setTag('scout.version', input.version);
    Sentry.setTag('scout.model', input.model);

    await Sentry.startSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: `invoke_agent ${agent}`,
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': agent,
          'gen_ai.request.model': input.model,
          'gen_ai.system_instructions': truncate(safeJson([{ type: 'text', content: system }]), 4000),
          'gen_ai.input.messages': safeJson([{ role: 'user', parts: [{ type: 'text', content: prompt }] }]),
          'gen_ai.conversation.id': conversationId,
          'scout.version': input.version,
          'scout.url': input.url,
          'scout.profile': profileToText(profile),
          'scout.max_steps': maxSteps,
          'scout.retry_policy': cfg.retry === RETRY_V3 ? 'v3_jitter_budgeted' : 'legacy',
          'scout.history_pruning': cfg.pruneHistory,
          ...(budgetAim !== null ? { 'scout.budget_aim': budgetAim } : {}),
          ...(input.injectBlock?.length ? { 'scout.fault_injection': input.injectBlock.join(',') } : {}),
        },
      },
      async (agentSpan) => {
        rs.traceId = agentSpan.spanContext().traceId;
        try {
          for (let step = 1; step <= maxSteps; step++) {
            const forceFinish = cfg.forceFinishOnLastStep && step === maxSteps;
            const stepT0 = performance.now();
            const view = buildView(turns, {
              prune: cfg.pruneHistory,
              keepRecent: cfg.keepRecentToolTurns,
              budget: budgetAim === null ? undefined : { maxSteps, step, aim: budgetAim },
            });
            const ctxChars = contextChars(view.contents);
            let res: LlmResult;
            let retries: RetryRecord[] = [];
            try {
              ({ result: res, retries } = await callWithRetry({
                policy: cfg.retry,
                sleep,
                random,
                step,
                generate: () =>
                  input.llm.generate({
                    model: input.model,
                    contents: view.contents,
                    systemInstruction: system,
                    tools: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parametersJsonSchema })),
                    ...(cfg.maxOutputTokens ? { maxOutputTokens: cfg.maxOutputTokens } : {}),
                    ...(forceFinish ? { allowedFunctionNames: ['finish'] } : {}),
                  }),
              }));
            } catch (e) {
              const failed = e instanceof ModelCallError ? e : null;
              const failedRetries = failed?.retries ?? [];
              rs.outcome = failed?.reason === 'quota_exhausted' ? 'quota_exhausted' : 'model_error';
              rs.error = (e as Error).message;
              if (failed?.quota) rs.quota = { ...failed.quota, step, code: failed.lastCode };
              Sentry.captureException(e, { tags: { 'scout.model_failure': failed?.reason ?? 'unexpected' } });
              steps.push({
                n: step,
                latency_ms: Math.round(performance.now() - stepT0),
                tokens_in: 0,
                tokens_out: 0,
                thinking_tokens: 0,
                cost_usd: 0,
                finish_reason: null,
                tool_calls: [],
                model_retries: failedRetries.length,
                retries: failedRetries,
                retry_wait_ms: sumWaited(failedRetries),
                context_chars: ctxChars,
                digested_turns: view.digestedTurns,
                failure: {
                  reason: failed?.reason ?? 'unexpected',
                  status: failed?.lastStatus ?? null,
                  code: failed?.lastCode ?? null,
                  ...(failed?.quota ? { quota_metric: failed.quota.metric, quota_id: failed.quota.id, server_delay_ms: failed.quota.server_delay_ms } : {}),
                },
                forced_finish: forceFinish,
              });
              return;
            }

            const tokensIn = res.usage.promptTokens;
            const tokensOut = res.usage.candidateTokens + res.usage.thinkingTokens;
            const cost = estimateCostUsd(input.model, { tokensIn, tokensOut }, started).usd;
            steps.push({
              n: step,
              latency_ms: Math.round(performance.now() - stepT0),
              tokens_in: tokensIn,
              tokens_out: tokensOut,
              thinking_tokens: res.usage.thinkingTokens,
              cost_usd: cost,
              finish_reason: res.finishReason,
              tool_calls: res.functionCalls.map((c) => c.name),
              model_retries: retries.length,
              retries,
              retry_wait_ms: sumWaited(retries),
              context_chars: ctxChars,
              digested_turns: view.digestedTurns,
              failure: null,
              forced_finish: forceFinish,
            });

            if (res.content) turns.push({ full: res.content });
            if (res.functionCalls.length === 0) {
              rs.outcome = 'no_verdict';
              rs.error = `model returned no function call (finish_reason=${res.finishReason ?? 'n/a'}${res.text ? `, text="${truncate(res.text, 200)}"` : ''})`;
              return;
            }

            // run non-finish tools concurrently (in phases for v3), then finish (so evidence from this very step is in the corpus)
            const calls = res.functionCalls;
            const results = new Map<number, { outcome: ToolOutcome; summary: ToolCallSummary }>();
            const meta = { step, agent, conversationId, version: input.version };
            // v1/v2: every non-finish call at once. v3: fetches first, then extract_sections, so a same-turn fetch_pages + extract_sections works.
            const groups: number[][] = cfg.phasedTools
              ? [
                  calls.flatMap((c, i) => (c.name !== 'finish' && c.name !== 'extract_sections' ? [i] : [])),
                  calls.flatMap((c, i) => (c.name === 'extract_sections' ? [i] : [])),
                ]
              : [calls.flatMap((c, i) => (c.name !== 'finish' ? [i] : []))];
            for (const group of groups) {
              await Promise.all(
                group.map(async (i) => {
                  const c = calls[i] as (typeof calls)[number];
                  results.set(i, await executeToolSpan(c, toolByName.get(c.name), ctx, meta));
                }),
              );
            }
            for (const [i, c] of calls.entries()) {
              if (c.name !== 'finish') continue;
              results.set(i, await executeToolSpan(c, toolByName.get(c.name), ctx, meta));
            }

            const parts: Part[] = [];
            const digestParts: Part[] = [];
            calls.forEach((c, i) => {
              const r = results.get(i) as { outcome: ToolOutcome; summary: ToolCallSummary };
              toolCalls.push(r.summary);
              const id = c.id ? { id: c.id } : {};
              parts.push({ functionResponse: { ...id, name: c.name, response: functionResponseBody(r.outcome) } });
              // the digest replaces the full output once the model has seen it (only used when the version prunes)
              digestParts.push({
                functionResponse: {
                  ...id,
                  name: c.name,
                  response: r.outcome.ok ? { output: r.outcome.digest ?? genericDigest(r.outcome.output) } : functionResponseBody(r.outcome),
                },
              });
            });
            turns.push({ full: { role: 'user', parts }, digest: { role: 'user', parts: digestParts } });

            if (state.rawVerdict) {
              rs.outcome = 'verdict';
              return;
            }
            if (state.invalidFinishCount > MAX_INVALID_FINISH) {
              rs.outcome = 'invalid_verdict';
              rs.error = `finish rejected ${state.invalidFinishCount} times by schema validation`;
              return;
            }
            if (step === maxSteps) rs.outcome = 'max_steps';
          }
        } finally {
          const totals = computeTotals(steps, toolCalls);
          const verdict = state.rawVerdict ? normalizeVerdict(state.rawVerdict, { mode: cfg.enforceEvidence ? 'enforced' : 'none', corpus: ctx.pages.corpus(), tolerant: input.version === 'v3' }) : null;
          rs.totals = totals;
          rs.verdict = verdict;
          agentSpan.setAttributes({
            'scout.outcome': rs.outcome,
            'scout.steps': totals.steps,
            'scout.tool_calls': totals.tool_calls,
            'scout.tool_errors': totals.tool_errors,
            'scout.tokens_in': totals.tokens_in,
            'scout.tokens_out': totals.tokens_out,
            'scout.tokens_total': totals.tokens_in + totals.tokens_out,
            'scout.thinking_tokens': totals.thinking_tokens,
            'scout.page_bytes_raw': totals.page_bytes_raw,
            'scout.tool_output_chars': totals.tool_output_chars,
            'scout.model_retries': totals.model_retries,
            'scout.retry_wait_ms': totals.retry_wait_ms,
            'scout.repeated_url_fetches': totals.repeated_url_fetches,
            'scout.partial_tool_failures': totals.partial_tool_failures,
            'scout.max_calls_per_turn': totals.max_calls_per_turn,
            'scout.context_chars_max': totals.context_chars_max,
            ...(totals.cost_usd_estimate !== null ? { 'scout.cost_usd_estimate': Number(totals.cost_usd_estimate.toFixed(6)) } : {}),
            ...(rs.quota
              ? {
                  'scout.quota_exhausted': true,
                  ...(rs.quota.server_delay_ms !== null ? { 'scout.quota_server_delay_ms': rs.quota.server_delay_ms } : {}),
                  ...(rs.quota.metric ? { 'scout.quota_metric': rs.quota.metric } : {}),
                }
              : {}),
            ...(verdict ? { 'scout.forced_unverified': verdict.validation.forced_unverified.length } : {}),
            'gen_ai.output.messages': safeJson([{ role: 'assistant', parts: [{ type: 'text', content: truncate(safeJson(verdict ?? { outcome: rs.outcome, error: rs.error }), 4000) }] }]),
          });
          if (rs.outcome !== 'verdict') agentSpan.setStatus({ code: 2, message: rs.outcome });
        }
      },
    );
  });

  const finished = now();
  return {
    schema: 'rules-scout.run/1',
    run_id: runId,
    started_at: started.toISOString(),
    finished_at: finished.toISOString(),
    version: input.version,
    agent_name: agent,
    model: input.model,
    url: input.url,
    profile,
    conversation_id: conversationId,
    trace_id: rs.traceId,
    sentry_trace_url: rs.traceId ? sentryTraceUrl(rs.traceId) : null,
    outcome: rs.outcome,
    error: rs.error,
    latency_ms: Math.round(performance.now() - t0),
    totals: rs.totals,
    steps,
    tool_calls: toolCalls,
    verdict: rs.verdict,
    fault_injection: input.injectBlock ?? [],
    quota: rs.quota,
  };
}

function sumWaited(rs: RetryRecord[]): number {
  return rs.reduce((a, r) => a + r.waited_ms, 0);
}

/** URLs a fetch call asked for: fetch_page has `url`, fetch_pages has `urls` (array or delimited string). */
function fetchedUrls(c: ToolCallSummary): string[] {
  if (c.name === 'fetch_page') return [String(c.args.url ?? '')];
  if (c.name !== 'fetch_pages') return [];
  const raw = c.args.urls;
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  return [...new Set(list.map((u) => String(u).trim()).filter(Boolean))];
}

export function computeTotals(steps: StepSummary[], calls: ToolCallSummary[]): RunTotals {
  const fetched = new Map<string, number>();
  for (const c of calls) {
    for (const u of fetchedUrls(c)) fetched.set(u, (fetched.get(u) ?? 0) + 1);
  }
  let repeated = 0;
  for (const n of fetched.values()) if (n > 1) repeated += n - 1;
  const tokensIn = steps.reduce((a, s) => a + s.tokens_in, 0);
  const tokensOut = steps.reduce((a, s) => a + s.tokens_out, 0);
  return {
    steps: steps.length,
    tool_calls: calls.length,
    tool_errors: calls.filter((c) => !c.ok).length,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    thinking_tokens: steps.reduce((a, s) => a + s.thinking_tokens, 0),
    cost_usd_estimate: sumCosts(steps.map((s) => s.cost_usd)),
    page_bytes_raw: calls.reduce((a, c) => a + c.raw_bytes, 0),
    tool_output_chars: calls.reduce((a, c) => a + c.output_chars, 0),
    model_retries: steps.reduce((a, s) => a + s.model_retries, 0),
    retry_wait_ms: steps.reduce((a, s) => a + s.retry_wait_ms, 0),
    repeated_url_fetches: repeated,
    partial_tool_failures: calls.reduce((a, c) => a + (c.ok ? (c.batch_failed ?? 0) : 0), 0),
    max_calls_per_turn: steps.reduce((a, s) => Math.max(a, s.tool_calls.length), 0),
    context_chars_max: steps.reduce((a, s) => Math.max(a, s.context_chars), 0),
  };
}
