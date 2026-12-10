import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { renderTable, rowFromRun } from '../src/eval/run.ts';
import { countResults, fieldStrip, scoreCase, type EvalCase, type Expected } from '../src/eval/score.ts';
import { normalizeVerdict, RawVerdictSchema } from '../src/verdict.ts';
import type { RunSummary } from '../src/agent/run.ts';

const URL_ = 'https://x.example/';
const verdictOf = (over: Record<string, unknown> = {}, mode: 'enforced' | 'none' = 'none') =>
  normalizeVerdict(
    RawVerdictSchema.parse({
      eligible_country: { value: 'unknown' },
      solo_allowed: { value: 'yes', evidence_quote: 'teams or individuals', source_url: URL_ },
      students_only: { value: 'unknown' },
      cash_prize: { kind: 'cash', total_usd: 3000, evidence_quote: '$1,000 x 3 in cash', source_url: URL_ },
      deadline: { date: '2026-12-27', evidence_quote: 'due Dec 27', source_url: URL_ },
      what_to_submit: { items: [] },
      red_flags: [],
      ...over,
    }),
    { mode, corpus: [{ url: URL_, text: 'teams or individuals. $1,000 x 3 in cash. due Dec 27' }] },
  );

describe('scoring', () => {
  const expected: Expected = { solo_allowed: 'yes', cash_prize_kind: 'cash', cash_prize_total_usd: 3000, deadline_date: '2026-12-27' };

  it('grades correct / wrong / unknown per field and ignores fields without an expectation', () => {
    const r = scoreCase(expected, verdictOf({ deadline: { date: '2026-12-28', evidence_quote: 'due Dec 27', source_url: URL_ } }));
    expect(r).toMatchObject({ solo_allowed: 'correct', cash_prize_kind: 'correct', cash_prize_total_usd: 'correct', deadline_date: 'wrong', eligible_country: 'n/a', students_only: 'n/a' });
    expect(countResults(r)).toEqual({ correct: 3, unknown: 0, wrong: 1, graded: 4 });
    expect(fieldStrip(r)).toBe('country:-- solo:ok students:-- cash:ok total:ok deadline:XX');
  });

  it('a claim forced to unverified by the evidence check counts as unknown, not wrong', () => {
    const v = verdictOf({ cash_prize: { kind: 'cash', total_usd: 9999, evidence_quote: 'made up quote about prizes', source_url: URL_ } }, 'enforced');
    const r = scoreCase(expected, v);
    expect(r.cash_prize_kind).toBe('unknown');
    expect(r.cash_prize_total_usd).toBe('unknown');
  });

  it('without a verdict every graded field is unknown; with expected=null nothing is graded', () => {
    expect(countResults(scoreCase(expected, null))).toEqual({ correct: 0, unknown: 4, wrong: 0, graded: 4 });
    expect(countResults(scoreCase(null, verdictOf())).graded).toBe(0);
  });
});

describe('eval cases file', () => {
  it('only carries expectations for verified cases, and every case has a URL and id', async () => {
    const file = JSON.parse(await readFile(new URL('../eval/cases.json', import.meta.url), 'utf8')) as { cases: EvalCase[] };
    expect(file.cases.length).toBeGreaterThanOrEqual(6);
    const ids = new Set<string>();
    for (const c of file.cases) {
      expect(() => new URL(c.url)).not.toThrow();
      expect(ids.has(c.id)).toBe(false);
      ids.add(c.id);
      if (!c.verified) expect(c.expected, c.id).toBeNull();
      else expect(c.expected, c.id).not.toBeNull();
    }
    expect(file.cases.filter((c) => c.verified).map((c) => c.id).sort()).toEqual(['dev-presage', 'dev-sentry', 'devpost-codegeist']);
  });
});

describe('table', () => {
  const run = (over: Partial<RunSummary['totals']> = {}): RunSummary =>
    ({
      schema: 'rules-scout.run/1', outcome: 'verdict', latency_ms: 12_345, trace_id: 'abc', verdict: verdictOf(),
      totals: { steps: 4, tool_calls: 5, tool_errors: 1, tokens_in: 12_000, tokens_out: 800, thinking_tokens: 0, cost_usd_estimate: 0.0252, page_bytes_raw: 1, tool_output_chars: 1, model_retries: 0, repeated_url_fetches: 0, ...over },
    }) as unknown as RunSummary;

  it('renders one row per case plus a total, with tokens, latency, cost and tool errors', () => {
    const c: EvalCase = { id: 'dev-sentry', url: URL_, label: 'x', verified: true, expected: { solo_allowed: 'yes', deadline_date: '2026-12-27' } };
    const u: EvalCase = { id: 'unverified-one', url: URL_, label: 'y', verified: false, expected: null };
    const t = renderTable([rowFromRun(c, run(), 'a.json'), rowFromRun(u, run({ tokens_in: 1000, cost_usd_estimate: null }), 'b.json')]);
    expect(t).toContain('dev-sentry');
    expect(t).toContain('12,000');
    expect(t).toContain('12.3 s');
    expect(t).toContain('$0.025');
    expect(t).toContain('1/5');
    expect(t).toContain('TOTAL');
    expect(t).toContain('n/a'); // total cost is unknown when one run has no price
    expect(t).toContain('(not graded: expected is null)');
    expect(t).toContain('solo:ok');
  });
});
