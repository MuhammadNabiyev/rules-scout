// Retry policy for model calls, and the bookkeeping that makes every retry visible.
//
// Why this exists: in a live v2 run two model calls took 3.9 s and 59.2 s with `model_retries: 2` and the run JSON
// could not say why, because the old loop swallowed the error. Now each retry is a record in the run JSON
// (status, API error code, quota metric, delay the server asked for, time actually waited) AND its own span
// (`retry.backoff`) around the wait, so a latency spike on a `gen_ai.generate_content` sibling is attributable.
//
// Quota exhaustion: the live runs of 2026-12-10 hit the free-tier quota (429 RESOURCE_EXHAUSTED) and the server asked for
// a delay of 37 s and then of about an hour. The old loop capped every wait at 45 s and retried blindly three times
// (two minutes lost per run, then a model_error). Now every policy runs the same classifier: a 429 whose server delay is
// longer than the remaining retry budget is not retried at all, the run ends as `quota_exhausted` and says so.

import * as Sentry from '@sentry/node';
import { fmtDuration } from '../report.ts';
import { LlmError } from './llm.ts';

export interface RetryPolicy {
  maxRetries: number;
  /** first exponential step */
  baseMs: number;
  /** cap of the exponential part (and, for the legacy policy, of a server-provided delay too) */
  maxDelayMs: number;
  /** "none": the exact legacy delays. "full": random in [0, exp] for backoff, + small random on server hints. */
  jitter: 'none' | 'full';
  /** total time one model call may spend waiting across all its retries; null = unlimited */
  maxTotalWaitMs: number | null;
  retryStatuses: readonly number[];
  /** retry transport failures (ECONNRESET, "fetch failed" ...) */
  retryNetworkErrors: boolean;
}

/** v1 and v2: unchanged waits (up to 3 retries, server hint or 2 s * 2^n, capped at 45 s, no jitter). They have no total budget, so for the quota check their budget is one wait of `maxDelayMs`. */
export const RETRY_LEGACY: RetryPolicy = {
  maxRetries: 3,
  baseMs: 2000,
  maxDelayMs: 45_000,
  jitter: 'none',
  maxTotalWaitMs: null,
  retryStatuses: [429, 500, 503, 504],
  retryNetworkErrors: false,
};

/** v3: exponential backoff with full jitter, server hints honoured but bounded by a total wait budget (fail fast instead of a 59 s stall). */
export const RETRY_V3: RetryPolicy = {
  maxRetries: 4,
  baseMs: 1000,
  maxDelayMs: 20_000,
  jitter: 'full',
  maxTotalWaitMs: 30_000,
  retryStatuses: [429, 500, 503, 504],
  retryNetworkErrors: true,
};

export const MAX_MODEL_RETRIES = RETRY_LEGACY.maxRetries;

/** What is left to spend on waiting: v3 has a total budget; the legacy policy has none, so a single wait of maxDelayMs is its budget. */
export function remainingBudgetMs(policy: RetryPolicy, waitedTotalMs: number): number {
  return policy.maxTotalWaitMs !== null ? Math.max(0, policy.maxTotalWaitMs - waitedTotalMs) : policy.maxDelayMs;
}

export interface QuotaDetails {
  metric: string | null;
  id: string | null;
  /** the delay the server asked for (null when it gave none, e.g. a per-day quota) */
  server_delay_ms: number | null;
  /** budget that was left when we gave up */
  remaining_budget_ms: number;
}

export interface RetryRecord {
  /** 1-based retry number within this model call */
  attempt: number;
  /** HTTP status of the failed attempt (null for transport errors) */
  status: number | null;
  /** API status string (RESOURCE_EXHAUSTED, UNAVAILABLE ...) or NETWORK_ERROR */
  code: string | null;
  /** quota that was exceeded, when the API says so (tells RPM from TPM from RPD) */
  quota_metric: string | null;
  /** quota id, e.g. ...PerMinute... vs ...PerDay... */
  quota_id: string | null;
  /** the delay the server asked for (RetryInfo), if any */
  server_delay_ms: number | null;
  /** delay chosen by the policy */
  wait_ms: number;
  /** measured wait */
  waited_ms: number;
  /** API error text, first 300 chars */
  message: string;
}

export type ModelFailureReason = 'non_retryable' | 'retries_exhausted' | 'retry_budget_exhausted' | 'quota_exhausted';

export class ModelCallError extends Error {
  constructor(
    message: string,
    public readonly reason: ModelFailureReason,
    public readonly retries: RetryRecord[],
    public readonly lastStatus: number | null,
    public readonly lastCode: string | null,
    public override readonly cause: unknown,
    public readonly quota: QuotaDetails | null = null,
  ) {
    super(message);
    this.name = 'ModelCallError';
  }
}

export interface ErrorInfo {
  status: number | null;
  code: string | null;
  quotaMetric: string | null;
  quotaId: string | null;
  serverDelayMs: number | null;
  message: string;
}

export function describeError(e: unknown): ErrorInfo {
  if (e instanceof LlmError) {
    return { status: e.status, code: e.code, quotaMetric: e.quotaMetric, quotaId: e.quotaId, serverDelayMs: e.retryDelayMs, message: e.detail ?? e.message };
  }
  return { status: null, code: null, quotaMetric: null, quotaId: null, serverDelayMs: null, message: e instanceof Error ? e.message : String(e) };
}

export function isRetryable(info: ErrorInfo, policy: RetryPolicy): boolean {
  if (info.status !== null) return policy.retryStatuses.includes(info.status);
  return policy.retryNetworkErrors && info.code === 'NETWORK_ERROR';
}

/**
 * The one classifier all versions share. Waiting cannot fix an exhausted quota, so a 429 is "quota exhausted" when
 * the server asks for a delay longer than we are willing to wait, or when the quota is a per-day one.
 */
export function isQuotaExhausted(info: ErrorInfo, remainingMs: number): boolean {
  if (info.status !== 429) return false;
  if (info.serverDelayMs !== null && info.serverDelayMs > remainingMs) return true;
  return /PerDay/i.test(info.quotaId ?? '');
}

/** attempt is 0-based (0 = delay before the first retry). `random` returns [0, 1). */
export function computeWaitMs(policy: RetryPolicy, attempt: number, serverDelayMs: number | null, random: () => number): number {
  if (policy.jitter === 'none') {
    return Math.min(serverDelayMs ?? policy.baseMs * 2 ** attempt, policy.maxDelayMs);
  }
  if (serverDelayMs !== null) {
    // honour what the server asked for, plus a little jitter so parallel clients do not retry in lockstep
    return Math.round(serverDelayMs + random() * Math.min(1000, serverDelayMs * 0.2));
  }
  const exp = Math.min(policy.maxDelayMs, policy.baseMs * 2 ** attempt);
  return Math.round(random() * exp);
}

function label(info: ErrorInfo): string {
  return `${info.status ?? 'network'}${info.code ? ` ${info.code}` : ''}`;
}

/** The moment we stop retrying is a span too (status error), so "why did this run die" is one click from the failed model call. */
function recordGiveUp(err: ModelCallError, info: ErrorInfo, step: number, remainingMs: number): void {
  Sentry.startSpan(
    {
      op: 'retry.give_up',
      name: `retry_give_up (${err.reason}) after ${label(info)}`,
      attributes: {
        'scout.step': step,
        'scout.retry.give_up_reason': err.reason,
        'scout.retry.retries_so_far': err.retries.length,
        'scout.retry.remaining_budget_ms': remainingMs,
        ...(info.status !== null ? { 'scout.retry.status': info.status } : {}),
        ...(info.code ? { 'scout.retry.error_code': info.code } : {}),
        ...(info.quotaMetric ? { 'scout.retry.quota_metric': info.quotaMetric } : {}),
        ...(info.quotaId ? { 'scout.retry.quota_id': info.quotaId } : {}),
        ...(info.serverDelayMs !== null ? { 'scout.retry.server_delay_ms': info.serverDelayMs } : {}),
        'scout.retry.message': info.message.slice(0, 300),
        'error.type': err.reason === 'quota_exhausted' ? 'quota_exhausted' : (info.code ?? 'retry_failed'),
      },
    },
    (span) => {
      span.setStatus({ code: 2, message: err.reason });
    },
  );
}

export interface RetryArgs<T> {
  generate: () => Promise<T>;
  policy: RetryPolicy;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  step: number;
}

export async function callWithRetry<T>(a: RetryArgs<T>): Promise<{ result: T; retries: RetryRecord[] }> {
  const retries: RetryRecord[] = [];
  let waitedTotal = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return { result: await a.generate(), retries };
    } catch (e) {
      const info = describeError(e);
      const fail = (reason: ModelFailureReason, why: string) =>
        new ModelCallError(`${why}: ${label(info)}: ${info.message}`.slice(0, 600), reason, retries, info.status, info.code, e);
      const remaining = remainingBudgetMs(a.policy, waitedTotal);
      const giveUp = (err: ModelCallError) => {
        recordGiveUp(err, info, a.step, remaining);
        return err;
      };
      if (!isRetryable(info, a.policy)) throw fail('non_retryable', 'model call failed');
      if (isQuotaExhausted(info, remaining)) {
        const ask = info.serverDelayMs !== null ? `the server asked for a ${fmtDuration(info.serverDelayMs)} delay, longer than the remaining retry budget of ${fmtDuration(remaining)}` : 'this is a per-day quota';
        throw giveUp(
          new ModelCallError(
            `quota exhausted: ${label(info)}${info.quotaMetric ? ` on ${info.quotaMetric}` : ''}; ${ask}. Not retrying (${retries.length} retries so far).`.slice(0, 600),
            'quota_exhausted',
            retries,
            info.status,
            info.code,
            e,
            { metric: info.quotaMetric, id: info.quotaId, server_delay_ms: info.serverDelayMs, remaining_budget_ms: remaining },
          ),
        );
      }
      if (attempt >= a.policy.maxRetries) throw giveUp(fail('retries_exhausted', `model call failed after ${retries.length} retries`));

      const wait = computeWaitMs(a.policy, attempt, info.serverDelayMs, a.random);
      if (a.policy.maxTotalWaitMs !== null && waitedTotal + wait > a.policy.maxTotalWaitMs) {
        throw giveUp(fail('retry_budget_exhausted', `retry budget of ${a.policy.maxTotalWaitMs} ms would be exceeded by a ${wait} ms wait (${retries.length} retries so far)`));
      }

      const record: RetryRecord = {
        attempt: attempt + 1,
        status: info.status,
        code: info.code,
        quota_metric: info.quotaMetric,
        quota_id: info.quotaId,
        server_delay_ms: info.serverDelayMs,
        wait_ms: wait,
        waited_ms: 0,
        message: info.message.slice(0, 300),
      };
      // The wait gets its own span: a latency spike next to a failed gen_ai.generate_content span is now attributable.
      await Sentry.startSpan(
        {
          op: 'retry.backoff',
          name: `retry_backoff #${attempt + 1} after ${label(info)}`,
          attributes: {
            'scout.step': a.step,
            'scout.retry.attempt': attempt + 1,
            'scout.retry.wait_ms': wait,
            'scout.retry.policy_jitter': a.policy.jitter,
            ...(info.status !== null ? { 'scout.retry.status': info.status } : {}),
            ...(info.code ? { 'scout.retry.error_code': info.code } : {}),
            ...(info.quotaMetric ? { 'scout.retry.quota_metric': info.quotaMetric } : {}),
            ...(info.quotaId ? { 'scout.retry.quota_id': info.quotaId } : {}),
            ...(info.serverDelayMs !== null ? { 'scout.retry.server_delay_ms': info.serverDelayMs } : {}),
            'scout.retry.message': record.message,
            'error.type': info.code ?? (info.status !== null ? `http_${info.status}` : 'error'),
          },
        },
        async () => {
          const t0 = performance.now();
          await a.sleep(wait);
          record.waited_ms = Math.round(performance.now() - t0);
        },
      );
      waitedTotal += wait;
      retries.push(record);
    }
  }
}
