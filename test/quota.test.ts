import { describe, expect, it } from 'vitest';
import { resolveModel } from '../src/config.ts';
import { renderQuotaStop } from '../src/eval/run.ts';
import { failureReason } from '../src/runs.ts';
import { renderReport } from '../src/report.ts';
import type { RunSummary } from '../src/agent/run.ts';

const step = (failure: RunSummary['steps'][number]['failure']) => ({ n: 1, failure }) as RunSummary['steps'][number];
const FREE = 'generativelanguage.googleapis.com/generate_content_free_tier_requests';

describe('failureReason (the "failed" column of the compare table)', () => {
  it('is null for a verdict', () => {
    expect(failureReason({ outcome: 'verdict', error: null, steps: [] })).toBeNull();
  });

  it('names a quota failure, also in run files written before outcome quota_exhausted existed', () => {
    // shape of runs/20261210-0656*-v1.json: model_error, 3 retries, 429 RESOURCE_EXHAUSTED
    const old = { outcome: 'model_error' as const, error: 'model call failed after 3 retries: 429 RESOURCE_EXHAUSTED: You exceeded your current quota', steps: [step({ reason: 'retries_exhausted', status: 429, code: 'RESOURCE_EXHAUSTED' })] };
    expect(failureReason(old)).toBe('429 quota');
    expect(failureReason({ outcome: 'quota_exhausted', error: 'quota exhausted: ...', steps: [] })).toBe('429 quota');
  });

  it('names other failures plainly', () => {
    expect(failureReason({ outcome: 'model_error', error: 'x', steps: [step({ reason: 'retries_exhausted', status: 503, code: 'UNAVAILABLE' })] })).toBe('503 unavailable');
    expect(failureReason({ outcome: 'model_error', error: 'x', steps: [step({ reason: 'non_retryable', status: 429, code: null })] })).toBe('429 rate limit');
    expect(failureReason({ outcome: 'model_error', error: 'x', steps: [step({ reason: 'non_retryable', status: null, code: 'NETWORK_ERROR' })] })).toBe('network error');
    expect(failureReason({ outcome: 'model_error', error: 'HTTP 503 from upstream', steps: [] })).toBe('503 error'); // oldest files: status from the text
    expect(failureReason({ outcome: 'model_error', error: 'weird', steps: [] })).toBe('model error');
    expect(failureReason({ outcome: 'max_steps', error: null, steps: [] })).toBe('step cap');
    expect(failureReason({ outcome: 'no_verdict', error: null, steps: [] })).toBe('no verdict');
    expect(failureReason({ outcome: 'invalid_verdict', error: null, steps: [] })).toBe('invalid verdict');
  });
});

describe('eval: batch stop on quota exhaustion', () => {
  const run = { error: 'x', quota: { metric: FREE, id: null, server_delay_ms: 3_780_000, remaining_budget_ms: 45_000, step: 2, code: 'RESOURCE_EXHAUSTED' } };

  it('says what happened, what finished, what did not, and what to do', () => {
    const text = renderQuotaStop(run, ['dev-sentry'], ['dev-presage', 'devpost-codegeist'], 'gemini-3.5-flash');
    expect(text).toContain('STOPPED: the Gemini quota is exhausted (RESOURCE_EXHAUSTED on ' + FREE);
    expect(text).toContain('the server asked for a 63 min delay');
    expect(text).toContain('Finished: dev-sentry');
    expect(text).toContain('Not completed: dev-presage, devpost-codegeist');
    expect(text).toContain('--model <name>, now gemini-3.5-flash');
  });

  it('copes with a per-day quota and nothing finished', () => {
    const text = renderQuotaStop({ error: null, quota: { ...run.quota, server_delay_ms: null } }, [], ['a'], 'm');
    expect(text).toContain('a per-day quota');
    expect(text).toContain('Finished: (none)');
  });
});

describe('--model', () => {
  it('the flag wins over GEMINI_MODEL, which wins over the default', () => {
    expect(resolveModel('gemini-3.5-flash-lite', { GEMINI_MODEL: 'gemini-3.8-flash' })).toBe('gemini-3.5-flash-lite');
    expect(resolveModel(undefined, { GEMINI_MODEL: 'gemini-3.8-flash' })).toBe('gemini-3.8-flash');
    expect(resolveModel('  ', { GEMINI_MODEL: 'gemini-3.8-flash' })).toBe('gemini-3.8-flash');
    expect(resolveModel(undefined, {})).toBe('gemini-3.5-flash');
  });
});

describe('report', () => {
  it('prints the retries and the quota stop of a run', () => {
    const r = {
      agent_name: 'Rules Scout v1', model: 'm', url: 'u', outcome: 'quota_exhausted', error: 'quota exhausted: ...', profile: { country: 'X' }, verdict: null, fault_injection: [], conversation_id: 'c', trace_id: null, sentry_trace_url: null, latency_ms: 40_000,
      totals: { steps: 1, tool_calls: 0, tool_errors: 0, tokens_in: 0, tokens_out: 0, cost_usd_estimate: 0 },
      steps: [{ n: 1, retries: [{ attempt: 1, status: 429, code: 'RESOURCE_EXHAUSTED', quota_metric: FREE, server_delay_ms: 37_000, waited_ms: 37_012 }], failure: { reason: 'quota_exhausted', status: 429, code: 'RESOURCE_EXHAUSTED' } }],
      quota: { metric: FREE, id: null, server_delay_ms: 3_780_000, remaining_budget_ms: 45_000, step: 1, code: 'RESOURCE_EXHAUSTED' },
    } as unknown as RunSummary;
    const text = renderReport(r);
    expect(text).toContain('Retry: step 1 attempt 1 after 429 RESOURCE_EXHAUSTED');
    expect(text).toContain('Quota exhausted at step 1:');
    expect(text).toContain('Not retried');
    expect(text).not.toContain('Model call failed at step 1'); // not reported twice
  });
});
