import { describe, expect, it } from 'vitest';
import { finishV1, finishV2, finishToolV2 } from '../src/tools/finish.ts';
import { checkEvidence, coerceLoose, finishJsonSchema, normalizeVerdict, RawVerdictSchema, type RawVerdict } from '../src/verdict.ts';
import { fakeHttp, makeCtx } from './helpers/fakes.ts';

const URL_ = 'https://hack.example/';
const PAGE = {
  url: URL_,
  text: 'Eligibility\nThe contest is open to individuals, teams of up to 4, and organizations.\nStudents and non-students are both welcome.\nFirst place: $5,000 in cash\nSubmissions are due December 20, 2026 at 5:00 PM PT.',
};

function raw(over: Partial<RawVerdict> = {}): RawVerdict {
  return RawVerdictSchema.parse({
    eligible_country: { value: 'unknown' },
    solo_allowed: { value: 'yes', evidence_quote: 'The contest is open to individuals, teams of up to 4', source_url: URL_ },
    students_only: { value: 'no', evidence_quote: 'Students and non-students are both welcome.', source_url: URL_ },
    cash_prize: { kind: 'cash', total_usd: 5000, evidence_quote: 'First place: $5,000 in cash', source_url: URL_ },
    deadline: { date: '2026-12-20', time: '17:00', timezone: 'PT', evidence_quote: 'Submissions are due December 20, 2026 at 5:00 PM PT.', source_url: URL_ },
    what_to_submit: { items: [], },
    red_flags: [],
    ...over,
  });
}

describe('evidence enforcement (v2)', () => {
  it('keeps claims whose verbatim quote occurs in a fetched page', () => {
    const v = normalizeVerdict(raw(), { mode: 'enforced', corpus: [PAGE] });
    expect(v.solo_allowed).toMatchObject({ value: 'yes', status: 'verified' });
    expect(v.deadline).toMatchObject({ date: '2026-12-20', status: 'verified' });
    expect(v.validation.forced_unverified).toEqual([]);
  });

  it('forces a claim without evidence to unverified/unknown and keeps what the model claimed', () => {
    const v = normalizeVerdict(raw({ students_only: { value: 'yes' } }), { mode: 'enforced', corpus: [PAGE] });
    expect(v.students_only).toMatchObject({ value: 'unknown', status: 'unverified', reason: 'no_evidence', claimed: 'yes', evidence: null });
    expect(v.validation.forced_unverified).toContain('students_only');
  });

  it('forces a claim whose quote is not on any fetched page (fabricated evidence)', () => {
    const r = raw({ cash_prize: { kind: 'cash', total_usd: 50000, evidence_quote: 'The grand prize is $50,000 in cash', source_url: URL_ } });
    const v = normalizeVerdict(r, { mode: 'enforced', corpus: [PAGE] });
    expect(v.cash_prize).toMatchObject({ kind: 'unknown', total_usd: null, status: 'unverified', reason: 'quote_not_found' });
    expect(v.cash_prize.claimed).toEqual({ kind: 'cash', total_usd: 50000 });
  });

  it('blanks an unverified deadline and an unverified submission list', () => {
    const r = raw({
      deadline: { date: '2027-01-01', evidence_quote: 'due on January first', source_url: URL_ },
      what_to_submit: { items: ['video'], evidence_quote: '', source_url: URL_ },
    });
    const v = normalizeVerdict(r, { mode: 'enforced', corpus: [PAGE] });
    expect(v.deadline).toMatchObject({ date: null, time: null, timezone: null, status: 'unverified' });
    expect(v.what_to_submit).toMatchObject({ items: [], status: 'unverified' });
  });

  it('labels an unevidenced red flag as unverified but keeps it visible', () => {
    const v = normalizeVerdict(raw({ red_flags: [{ flag: 'IP assignment', evidence_quote: 'we own your code', source_url: URL_ }] }), { mode: 'enforced', corpus: [PAGE] });
    expect(v.red_flags).toHaveLength(1);
    expect(v.red_flags[0]).toMatchObject({ flag: 'IP assignment', status: 'unverified', reason: 'quote_not_found' });
  });

  it('normalises quotes, dashes, whitespace and case; supports elision with "..."', () => {
    const corpus = [{ url: URL_, text: 'Teams of up to 4 — or\nindividuals can “enter” freely.' }];
    expect(checkEvidence('teams of up to 4 - or individuals', URL_, corpus).ok).toBe(true);
    expect(checkEvidence('Teams of up to 4 ... can "enter" freely', URL_, corpus).ok).toBe(true);
    expect(checkEvidence('Teams of up to 9', URL_, corpus)).toMatchObject({ ok: false, reason: 'quote_not_found' });
    expect(checkEvidence('hi', URL_, corpus)).toMatchObject({ ok: false, reason: 'quote_too_short' });
    expect(checkEvidence('   ', URL_, corpus)).toMatchObject({ ok: false, reason: 'no_evidence' });
  });

  it('corrects a wrong source_url to the page that really contains the quote', () => {
    const other = { url: 'https://other.example/', text: 'Unrelated text' };
    const v = normalizeVerdict(raw({ solo_allowed: { value: 'yes', evidence_quote: 'teams of up to 4', source_url: 'https://other.example/' } }), { mode: 'enforced', corpus: [other, PAGE] });
    expect(v.solo_allowed.status).toBe('verified');
    expect(v.solo_allowed.evidence?.source_url).toBe(URL_);
    expect(v.solo_allowed.reason).toBe('source_url_corrected');
  });

  it('"unknown" answers need no evidence and are reported as unverified, not forced', () => {
    const v = normalizeVerdict(raw(), { mode: 'enforced', corpus: [PAGE] });
    expect(v.eligible_country).toMatchObject({ value: 'unknown', status: 'unverified', reason: 'reported_unknown' });
    expect(v.validation.forced_unverified).not.toContain('eligible_country');
  });
});

describe('no enforcement (v1)', () => {
  it('passes fabricated claims through as "unchecked" but audits the quotes', () => {
    const r = raw({ cash_prize: { kind: 'cash', total_usd: 50000, evidence_quote: 'The grand prize is $50,000 in cash', source_url: URL_ } });
    const v = normalizeVerdict(r, { mode: 'none', corpus: [PAGE] });
    expect(v.cash_prize).toMatchObject({ kind: 'cash', total_usd: 50000, status: 'unchecked', quote_found: false });
    expect(v.solo_allowed).toMatchObject({ status: 'unchecked', quote_found: true });
    expect(v.validation.mode).toBe('none');
    expect(v.validation.audit?.claims_with_quote).toBe(4);
    expect(v.validation.audit?.quotes_found).toBe(3);
  });

  it('coerceLoose never rejects: broken fields become unknown/empty', () => {
    const r = coerceLoose({ eligible_country: 'yes please', solo_allowed: { value: 'yes' }, cash_prize: 42, deadline: { date: 'tomorrow' } });
    expect(r.eligible_country.value).toBe('unknown');
    expect(r.solo_allowed.value).toBe('yes');
    expect(r.cash_prize.kind).toBe('unknown');
    expect(r.deadline).toEqual({});
    expect(r.red_flags).toEqual([]);
    expect(coerceLoose(null).what_to_submit.items).toEqual([]);
  });
});

describe('finish tool', () => {
  const noHttp = fakeHttp({});

  it('v2 bounces a schema-invalid verdict back to the model with the issues listed', async () => {
    const ctx = makeCtx('v2', noHttp);
    const out = await finishV2({ eligible_country: { value: 'maybe' } }, ctx);
    expect(out.ok).toBe(false);
    expect(out.errorType).toBe('invalid_verdict');
    expect(JSON.stringify(out.output)).toMatch(/eligible_country/);
    expect(ctx.state.invalidFinishCount).toBe(1);
    expect(ctx.state.rawVerdict).toBeNull();
  });

  it('v2 accepts a valid verdict; v1 accepts anything', async () => {
    const ctx2 = makeCtx('v2', noHttp);
    expect((await finishV2(raw() as unknown as Record<string, unknown>, ctx2)).ok).toBe(true);
    expect(ctx2.state.rawVerdict).not.toBeNull();
    const ctx1 = makeCtx('v1', noHttp);
    expect((await finishV1({ nonsense: true }, ctx1)).ok).toBe(true);
    expect(ctx1.state.rawVerdict?.eligible_country.value).toBe('unknown');
  });

  it('the model-facing JSON schema and the zod schema describe the same properties', () => {
    const schema = finishJsonSchema(true) as { properties: Record<string, { properties?: Record<string, unknown> }>; required: string[] };
    const zodKeys = Object.keys(RawVerdictSchema.shape);
    expect(Object.keys(schema.properties).sort()).toEqual([...zodKeys].sort());
    for (const k of ['eligible_country', 'solo_allowed', 'students_only', 'cash_prize', 'deadline', 'what_to_submit']) {
      const jsonProps = Object.keys(schema.properties[k]?.properties ?? {}).sort();
      const zodProps = Object.keys((RawVerdictSchema.shape as unknown as Record<string, { shape: Record<string, unknown> }>)[k]!.shape).sort();
      expect(jsonProps, k).toEqual(zodProps);
    }
    expect(finishToolV2.parametersJsonSchema).toEqual(schema);
    // v2 requires evidence on every claim; v1's schema does not
    expect((finishJsonSchema(true) as any).properties.solo_allowed.required).toContain('evidence_quote');
    expect((finishJsonSchema(false) as any).properties.solo_allowed.required).not.toContain('evidence_quote');
  });
});
