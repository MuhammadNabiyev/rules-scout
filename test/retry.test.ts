import { describe, expect, it } from 'vitest';
import { isNetworkError, LlmError, parseApiError, parseRetryDelayMs } from '../src/agent/llm.ts';
import { callWithRetry, computeWaitMs, describeError, isQuotaExhausted, isRetryable, ModelCallError, remainingBudgetMs, RETRY_LEGACY, RETRY_V3, type RetryPolicy } from '../src/agent/retry.ts';

// the body @google/genai puts into ApiError.message for a free-tier 429
const QUOTA_BODY = JSON.stringify({
  error: {
    code: 429,
    message: 'You exceeded your current quota, please check your plan and billing details. Please retry in 28.4s.',
    status: 'RESOURCE_EXHAUSTED',
    details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '28s' },
    ],
  },
});

describe('parseApiError', () => {
  it('extracts the API status, quota metric and the delay the server asked for', () => {
    expect(parseApiError(QUOTA_BODY)).toEqual({
      code: 'RESOURCE_EXHAUSTED',
      detail: expect.stringContaining('exceeded your current quota'),
      retryDelayMs: 28_000, // structured RetryInfo wins over the "28.4s" in the text
      quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
      quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
    });
  });

  it('copes with a plain-text message', () => {
    expect(parseApiError('upstream said: please retry in 3.5s')).toEqual({ code: null, detail: null, retryDelayMs: 3500, quotaMetric: null, quotaId: null });
    expect(parseRetryDelayMs('nothing useful')).toBeNull();
  });

  it('recognises transport failures', () => {
    expect(isNetworkError(new TypeError('fetch failed'))).toBe(true);
    expect(isNetworkError(Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }))).toBe(true);
    expect(isNetworkError(new Error('boom'))).toBe(false);
    expect(isNetworkError('nope')).toBe(false);
  });
});

describe('computeWaitMs', () => {
  it('legacy: exactly the old delays (server hint or 2 s * 2^n, capped at 45 s, no jitter)', () => {
    const r = () => 0.99;
    expect(computeWaitMs(RETRY_LEGACY, 0, null, r)).toBe(2000);
    expect(computeWaitMs(RETRY_LEGACY, 1, null, r)).toBe(4000);
    expect(computeWaitMs(RETRY_LEGACY, 2, 5000, r)).toBe(5000);
    expect(computeWaitMs(RETRY_LEGACY, 0, 120_000, r)).toBe(45_000);
  });

  it('v3: full jitter below the exponential ceiling; server hint honoured plus a small jitter', () => {
    expect(computeWaitMs(RETRY_V3, 0, null, () => 0)).toBe(0);
    expect(computeWaitMs(RETRY_V3, 0, null, () => 0.5)).toBe(500);
    expect(computeWaitMs(RETRY_V3, 2, null, () => 0.5)).toBe(2000);
    expect(computeWaitMs(RETRY_V3, 10, null, () => 0.999)).toBeLessThanOrEqual(RETRY_V3.maxDelayMs);
    expect(computeWaitMs(RETRY_V3, 0, 4000, () => 0)).toBe(4000);
    expect(computeWaitMs(RETRY_V3, 0, 4000, () => 0.5)).toBe(4400); // 4000 + 0.5 * min(1000, 800)
    expect(computeWaitMs(RETRY_V3, 0, 60_000, () => 1)).toBe(61_000); // the budget check, not this function, decides to give up
  });
});

describe('isRetryable / describeError', () => {
  it('retries 429/500/503/504, not 400/404; transport errors only when the policy says so', () => {
    const info = (status: number | null, code: string | null = null) => ({ status, code, quotaMetric: null, quotaId: null, serverDelayMs: null, message: '' });
    for (const s of [429, 500, 503, 504]) expect(isRetryable(info(s), RETRY_V3)).toBe(true);
    for (const s of [400, 401, 404]) expect(isRetryable(info(s), RETRY_V3)).toBe(false);
    expect(isRetryable(info(null, 'NETWORK_ERROR'), RETRY_V3)).toBe(true);
    expect(isRetryable(info(null, 'NETWORK_ERROR'), RETRY_LEGACY)).toBe(false);
    expect(isRetryable(info(null), RETRY_V3)).toBe(false);
  });

  it('reads status, code, quota and delay off an LlmError', () => {
    const e = new LlmError('raw', 429, 4000, { code: 'RESOURCE_EXHAUSTED', quotaMetric: 'm', detail: 'quota text' });
    expect(describeError(e)).toEqual({ status: 429, code: 'RESOURCE_EXHAUSTED', quotaMetric: 'm', quotaId: null, serverDelayMs: 4000, message: 'quota text' });
    expect(describeError(new Error('x'))).toMatchObject({ status: null, code: null, message: 'x' });
  });
});

describe('callWithRetry', () => {
  const quota = (delay: number | null = null) => new LlmError('quota', 429, delay, { code: 'RESOURCE_EXHAUSTED', quotaMetric: 'rpm' });
  function flaky(errors: Error[]) {
    let n = 0;
    return { calls: () => n, generate: async () => { if (n < errors.length) throw errors[n++]!; n++; return 'ok'; } };
  }

  it('returns a record per retry with what failed and what was waited', async () => {
    const f = flaky([quota(4000), new LlmError('busy', 503, null, { code: 'UNAVAILABLE' })]);
    const sleeps: number[] = [];
    const { result, retries } = await callWithRetry({ generate: f.generate, policy: RETRY_V3, sleep: async (ms) => void sleeps.push(ms), random: () => 0.5, step: 1 });
    expect(result).toBe('ok');
    expect(sleeps).toEqual([4400, 1000]);
    expect(retries).toMatchObject([
      { attempt: 1, status: 429, code: 'RESOURCE_EXHAUSTED', quota_metric: 'rpm', server_delay_ms: 4000, wait_ms: 4400 },
      { attempt: 2, status: 503, code: 'UNAVAILABLE', quota_metric: null, server_delay_ms: null, wait_ms: 1000 },
    ]);
  });

  it('gives up before sleeping when a jittered wait would blow the total retry budget', async () => {
    const policy: RetryPolicy = { ...RETRY_V3, maxTotalWaitMs: 2000 };
    const f = flaky(Array.from({ length: 5 }, () => new LlmError('busy', 503, null, { code: 'UNAVAILABLE' })));
    const sleeps: number[] = [];
    const err = await callWithRetry({ generate: f.generate, policy, sleep: async (ms) => void sleeps.push(ms), random: () => 0.999, step: 3 }).catch((e) => e);
    expect(err).toMatchObject({ reason: 'retry_budget_exhausted', lastStatus: 503 });
    expect(sleeps).toEqual([999]); // the second wait (1,998 ms, 2,997 ms in total) was never started
    expect(err.message).toContain('retry budget of 2000 ms');
  });

  it('stops after maxRetries and keeps every record on the error', async () => {
    const policy: RetryPolicy = { ...RETRY_V3, maxRetries: 2, maxTotalWaitMs: null };
    const f = flaky(Array.from({ length: 5 }, () => new LlmError('busy', 503, null, { code: 'UNAVAILABLE' })));
    const err = await callWithRetry({ generate: f.generate, policy, sleep: async () => undefined, random: () => 0, step: 1 }).catch((e) => e);
    expect(err).toMatchObject({ reason: 'retries_exhausted', lastStatus: 503 });
    expect(err.retries).toHaveLength(2);
    expect(f.calls()).toBe(3);
  });

  it('does not retry a 400 and wraps non-API errors too', async () => {
    const a = flaky([new LlmError('bad', 400, null, { code: 'INVALID_ARGUMENT' })]);
    expect(await callWithRetry({ generate: a.generate, policy: RETRY_V3, sleep: async () => undefined, random: () => 0, step: 1 }).catch((e) => e)).toMatchObject({ reason: 'non_retryable', lastStatus: 400, lastCode: 'INVALID_ARGUMENT' });
    expect(a.calls()).toBe(1);
    const b = flaky([new Error('kaboom')]);
    expect(await callWithRetry({ generate: b.generate, policy: RETRY_V3, sleep: async () => undefined, random: () => 0, step: 1 }).catch((e) => e)).toMatchObject({ reason: 'non_retryable' });
  });

  it('retries transport errors for v3 only', async () => {
    const net = () => new LlmError('fetch failed', null, null, { code: 'NETWORK_ERROR' });
    const v3 = flaky([net()]);
    expect((await callWithRetry({ generate: v3.generate, policy: RETRY_V3, sleep: async () => undefined, random: () => 0, step: 1 })).retries[0]).toMatchObject({ status: null, code: 'NETWORK_ERROR' });
    const legacy = flaky([net()]);
    expect(await callWithRetry({ generate: legacy.generate, policy: RETRY_LEGACY, sleep: async () => undefined, random: () => 0, step: 1 }).catch((e) => e)).toMatchObject({ reason: 'non_retryable' });
  });
});

describe('quota exhaustion (the same classifier for every policy)', () => {
  const FREE_TIER = 'generativelanguage.googleapis.com/generate_content_free_tier_requests';
  const quota = (delay: number | null, id: string | null = null) => new LlmError('raw', 429, delay, { code: 'RESOURCE_EXHAUSTED', quotaMetric: FREE_TIER, quotaId: id, detail: 'You exceeded your current quota' });
  const noWait = { sleep: async () => undefined, random: () => 0, step: 2 };
  function failing(errors: Error[]) {
    let n = 0;
    return { calls: () => n, generate: async () => { throw errors[Math.min(n++, errors.length - 1)]!; } };
  }

  it('classifies: 429 with a delay beyond the remaining budget, or a per-day quota; nothing else', () => {
    const base = { status: 429, code: 'RESOURCE_EXHAUSTED', quotaMetric: null, quotaId: null, serverDelayMs: null, message: '' };
    expect(isQuotaExhausted({ ...base, serverDelayMs: 37_000 }, 30_000)).toBe(true);
    expect(isQuotaExhausted({ ...base, serverDelayMs: 28_000 }, 30_000)).toBe(false);
    expect(isQuotaExhausted({ ...base, serverDelayMs: 3_600_000 }, 45_000)).toBe(true);
    expect(isQuotaExhausted({ ...base }, 30_000)).toBe(false); // no hint: ordinary backoff
    expect(isQuotaExhausted({ ...base, quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }, 30_000)).toBe(true);
    expect(isQuotaExhausted({ ...base, status: 503, serverDelayMs: 3_600_000 }, 30_000)).toBe(false);
  });

  it('budget: v3 has a total, the legacy policy one wait of its cap', () => {
    expect(remainingBudgetMs(RETRY_V3, 0)).toBe(30_000);
    expect(remainingBudgetMs(RETRY_V3, 28_000)).toBe(2_000);
    expect(remainingBudgetMs(RETRY_V3, 99_000)).toBe(0);
    expect(remainingBudgetMs(RETRY_LEGACY, 90_000)).toBe(45_000);
  });

  it('v3: a 37 s server delay is longer than the 30 s budget, so there is no retry at all', async () => {
    const f = failing([quota(37_000)]);
    const sleeps: number[] = [];
    const err = await callWithRetry({ ...noWait, generate: f.generate, policy: RETRY_V3, sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(err).toBeInstanceOf(ModelCallError);
    expect(err).toMatchObject({ reason: 'quota_exhausted', lastStatus: 429, lastCode: 'RESOURCE_EXHAUSTED', quota: { metric: FREE_TIER, server_delay_ms: 37_000, remaining_budget_ms: 30_000 } });
    expect(f.calls()).toBe(1);
    expect(sleeps).toEqual([]);
    expect(err.message).toContain('37 s delay, longer than the remaining retry budget of 30 s');
    expect(err.message).toContain(FREE_TIER);
  });

  it('legacy (v1/v2): waits out a 37 s hint, then stops at the ~1 hour one instead of three blind 45 s retries', async () => {
    const f = failing([quota(37_000), quota(3_780_000)]);
    const sleeps: number[] = [];
    const err = await callWithRetry({ ...noWait, generate: f.generate, policy: RETRY_LEGACY, sleep: async (ms) => void sleeps.push(ms) }).catch((e) => e);
    expect(err).toMatchObject({ reason: 'quota_exhausted', quota: { server_delay_ms: 3_780_000, remaining_budget_ms: 45_000 } });
    expect(sleeps).toEqual([37_000]);
    expect(f.calls()).toBe(2); // before: 4 calls and 37 s + 45 s + 45 s of waiting
    expect(err.retries).toHaveLength(1);
    expect(err.message).toContain('63 min');
  });

  it('a per-day quota stops at once even without a server delay', async () => {
    const f = failing([quota(null, 'GenerateRequestsPerDayPerProjectPerModel-FreeTier')]);
    const err = await callWithRetry({ ...noWait, generate: f.generate, policy: RETRY_V3 }).catch((e) => e);
    expect(err).toMatchObject({ reason: 'quota_exhausted', quota: { id: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', server_delay_ms: null } });
    expect(err.message).toContain('per-day quota');
    expect(f.calls()).toBe(1);
  });

  it('a short 429 hint is still an ordinary retry', async () => {
    const f = flakyOnce(quota(4_000));
    const { retries } = await callWithRetry({ ...noWait, generate: f.generate, policy: RETRY_V3 });
    expect(retries[0]).toMatchObject({ status: 429, quota_metric: FREE_TIER, server_delay_ms: 4000 });
    function flakyOnce(e: Error) {
      let n = 0;
      return { generate: async () => { if (n++ === 0) throw e; return 'ok'; } };
    }
  });
});
