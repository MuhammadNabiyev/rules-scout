import { describe, expect, it } from 'vitest';
import { runScout } from '../src/agent/run.ts';
import { renderVerdict } from '../src/report.ts';
import { bestMatchingSnippet, checkEvidence, looseNormalize, normalizeVerdict, RawVerdictSchema, type CorpusPage } from '../src/verdict.ts';
import { fakeHttp, NO_SLEEP, scriptedLlm } from './helpers/fakes.ts';

const URL_A = 'https://dev.to/challenges/sentry-2026-12-02';
const page = (text: string, url = URL_A): CorpusPage[] => [{ url, text: `Title\n${text}` }];
const strict = (q: string, c: CorpusPage[]) => checkEvidence(q, URL_A, c).ok;
const tolerant = (q: string, c: CorpusPage[]) => checkEvidence(q, URL_A, c, { tolerant: true });

describe('v3 matcher: formatting only', () => {
  const PAGE = page('Top Prize\nThree winners: $1000 USD each\n- Submissions due:\nDecember 27, 2026 11:59 PM PT\nYou’re welcome to enter – no purchase necessary.\n**Prize**: $1,000 per winner\n> Open to individuals aged 18 or older.\n1. Submit a public repository');

  it.each([
    ['" / " joining two lines (what the digest shows)', 'Top Prize / Three winners: $1000 USD each'],
    ['list bullet plus " / "', '- Submissions due: / December 27, 2026'],
    ['bullet dropped', 'Submissions due: December 27, 2026 11:59 PM PT'],
    ['case and line breaks', 'THREE WINNERS:\n$1000 usd EACH'],
    ['curly vs straight quote, en dash vs hyphen', "You're welcome to enter - no purchase necessary."],
    ['markdown emphasis', '**Prize**: $1,000 per winner'],
    ['markdown emphasis dropped', 'Prize: $1,000 per winner'],
    ['blockquote marker', 'Open to individuals aged 18 or older.'],
    ['numbered list marker', '1. Submit a public repository'],
    ['numbered list marker dropped', 'Submit a public repository'],
    ['ellipsis, fragments in order', 'Three winners: ... each'],
    ['unicode ellipsis, fragments in order', 'Top Prize … $1000 USD each'],
    ['bracketed ellipsis, fragments in order', 'Submissions due: [...] 11:59 PM PT'],
  ])('%s: rejected by the exact matcher, found by the tolerant one', (_label, quote) => {
    const t = tolerant(quote, PAGE);
    expect(t.ok).toBe(true);
    // a quote that already matches exactly is not flagged
    if (!strict(quote, PAGE)) expect(t.match).toBe('formatting_tolerant');
  });

  it('JSON-style quoting and HTML inside a value: prize_amount: "$25,000" vs "prize_amount":"$<span ...>25,000</span>"', () => {
    const listing = page('{"hackathons":[{"title":"Cloud9","prize_amount":"$<span data-currency-value>25,000</span>","submission_period_dates":"Nov 17, 2026 - Jan 12, 2027"}]}', 'https://devpost.com/api/hackathons?search=cloud9');
    expect(checkEvidence('prize_amount: "$25,000"', 'https://devpost.com/api/hackathons?search=cloud9', listing).ok).toBe(false);
    const t = checkEvidence('prize_amount: "$25,000"', 'https://devpost.com/api/hackathons?search=cloud9', listing, { tolerant: true });
    expect(t).toMatchObject({ ok: true, match: 'formatting_tolerant', source_corrected: false });
    expect(checkEvidence('submission_period_dates: "Nov 17, 2026 - Jan 12, 2027"', 'https://wrong.example/', listing, { tolerant: true })).toMatchObject({ ok: true, source_corrected: true });
  });

  it('an exact match is still reported as exact (no flag), and v2 behaviour is the unchanged exact check', () => {
    expect(tolerant('Three winners: $1000 USD each', PAGE)).toMatchObject({ ok: true });
    expect(tolerant('Three winners: $1000 USD each', PAGE).match).toBeUndefined();
    expect(checkEvidence('Top Prize / Three winners: $1000 USD each', URL_A, PAGE)).toMatchObject({ ok: false, reason: 'quote_not_found' });
  });
});

describe('v3 matcher: nothing beyond formatting is accepted', () => {
  const PAGE = page('Top Prize\nThree winners: $1000 USD each\nSubmissions due: December 27, 2026 11:59 PM PT\nEntrants must be 18 or older.');

  it.each([
    ['a paraphrase', 'Three people win one thousand dollars each'],
    ['a different number', 'Three winners: $100 USD each'],
    ['a different date', 'Submissions due: December 28, 2026'],
    ['a statement about the fetch, not about the page', 'The Devpost event page was blocked (HTTP 403), so submission requirements could not be fetched.'],
    ['an extra word in the middle', 'Three winners: $1000 USD each, plus travel'],
    ['fragments in the wrong order', '11:59 PM PT ... Submissions due'],
    ['fragments in the wrong order (exact text)', 'USD each ... Three winners'],
    ['too short after normalising', '**$**'],
  ])('%s stays rejected', (_label, quote) => {
    expect(tolerant(quote, PAGE).ok).toBe(false);
  });

  it('looseNormalize is applied to both sides and keeps words, digits and snake_case intact', () => {
    expect(looseNormalize('- Submissions due: / December 27, 2026')).toBe('submissions due:december 27, 2026');
    expect(looseNormalize('prize_amount: "$25,000"')).toBe('prize_amount:$25,000');
    expect(looseNormalize('"prize_amount":"$<span data-currency-value>25,000</span>"')).toBe('prize_amount:$25,000');
  });
});

describe('v3: rejected claims are logged with the claimed quote and the best-matching page snippet', () => {
  const CORPUS = page('Top Prize\nThree winners: $1000 USD each\nSubmissions due:\nDecember 27, 2026 11:59 PM PT');
  const raw = RawVerdictSchema.parse({
    eligible_country: { value: 'unknown' },
    solo_allowed: { value: 'unknown' },
    students_only: { value: 'unknown' },
    cash_prize: { kind: 'cash', total_usd: 3000, evidence_quote: 'Three winners get $1000 each, three thousand dollars in total', source_url: URL_A },
    deadline: { date: '2026-12-27', evidence_quote: '- Submissions due: / December 27, 2026', source_url: URL_A },
    what_to_submit: { items: ['a repo'], evidence_quote: 'The event page was blocked, so nothing could be fetched.', source_url: URL_A },
    red_flags: [{ flag: 'x' }],
  });

  it('v3 options: tolerant pass, a rejected list with snippets, flagged matches', () => {
    const v = normalizeVerdict(raw, { mode: 'enforced', corpus: CORPUS, tolerant: true });
    expect(v.deadline).toMatchObject({ status: 'verified', match: 'formatting_tolerant', date: '2026-12-27' });
    expect(v.cash_prize.status).toBe('unverified');
    expect(v.validation.matcher).toBe('formatting_tolerant');
    expect(v.validation.forced_unverified).toEqual(['cash_prize', 'what_to_submit', 'red_flags[0]']);
    const rej = v.validation.rejected!;
    expect(rej.map((r) => r.path)).toEqual(['cash_prize', 'what_to_submit', 'red_flags[0]']);
    expect(rej[0]).toMatchObject({ reason: 'quote_not_found', claimed_quote: 'Three winners get $1000 each, three thousand dollars in total', claimed_source_url: URL_A });
    expect(rej[0]!.best_match).toMatchObject({ url: URL_A });
    expect(rej[0]!.best_match!.snippet).toContain('Three winners: $1000 USD each');
    expect(rej[0]!.best_match!.overlap).toBeGreaterThan(0.25);
    expect(rej[1]!.best_match).toBeNull(); // nothing on the page resembles it
    expect(rej[2]).toMatchObject({ reason: 'no_evidence', claimed_quote: null, best_match: null });
  });

  it('the CLI report prints the claimed quote and the closest page text for each rejected claim', () => {
    const text = renderVerdict(normalizeVerdict(raw, { mode: 'enforced', corpus: CORPUS, tolerant: true }));
    expect(text).toContain('rejected cash_prize: quoted "Three winners get $1000 each');
    expect(text).toMatch(/closest page text \(\d+% of the words, [^)]*\): "[^"]*Three winners: \$1000 USD each/);
    expect(text).toContain('nothing on the fetched pages resembles it');
  });

  it('v2 options: no tolerant matching, no rejected list, same forced list as before', () => {
    const v = normalizeVerdict(raw, { mode: 'enforced', corpus: CORPUS });
    expect(v.validation).toEqual({ mode: 'enforced', forced_unverified: ['cash_prize', 'deadline', 'what_to_submit', 'red_flags[0]'] });
    expect(v.deadline.status).toBe('unverified');
  });

  it('bestMatchingSnippet: shows the closest lines, and nothing when nothing is close', () => {
    expect(bestMatchingSnippet('Submissions due on December 27, 2026', CORPUS)?.snippet).toContain('December 27, 2026');
    expect(bestMatchingSnippet('completely unrelated sentence about penguins', CORPUS)).toBeNull();
    const long = page(`${'filler words here. '.repeat(40)} the grand prize pool is $9,999 for everyone ${'more filler. '.repeat(40)}`);
    const snip = bestMatchingSnippet('the grand prize pool is $9,999', long)!;
    expect(snip.snippet.length).toBeLessThanOrEqual(310);
    expect(snip.snippet).toContain('$9,999');
  });
});

describe('v3 run: the matcher is wired in, v2 is not', () => {
  const body = `<html><head><title>Challenge</title></head><body><h2>Prizes</h2><p>Top Prize</p><p>Three winners: $1000 USD each</p><ul><li>Submissions due:</li></ul><p>December 27, 2026 11:59 PM PT</p><p>${'Padding text for the page. '.repeat(15)}</p></body></html>`;
  const finish = {
    eligible_country: { value: 'unknown' },
    solo_allowed: { value: 'unknown' },
    students_only: { value: 'unknown' },
    cash_prize: { kind: 'cash', total_usd: 3000, evidence_quote: 'Top Prize / Three winners: $1000 USD each', source_url: URL_A },
    deadline: { date: '2026-12-27', time: '23:59', timezone: 'PT', evidence_quote: '- Submissions due: / December 27, 2026', source_url: URL_A },
    what_to_submit: { items: [] },
    red_flags: [],
  };

  it('v3 verifies digest-style quotes and records the match mode; v2 forces them unverified', async () => {
    const http = () => fakeHttp({ [URL_A]: { body } });
    const r3 = await runScout({ url: URL_A, version: 'v3', model: 'gemini-3.5-flash', llm: scriptedLlm([{ call: [{ name: 'fetch_pages', args: { urls: [URL_A] } }] }, { call: [{ name: 'finish', args: finish }] }]), http: http(), sleep: NO_SLEEP });
    expect(r3.verdict?.cash_prize).toMatchObject({ status: 'verified', match: 'formatting_tolerant' });
    expect(r3.verdict?.deadline).toMatchObject({ status: 'verified', match: 'formatting_tolerant' });
    expect(r3.verdict?.validation).toMatchObject({ matcher: 'formatting_tolerant', forced_unverified: [], rejected: [] });
    const r2 = await runScout({ url: URL_A, version: 'v2', model: 'gemini-3.5-flash', llm: scriptedLlm([{ call: [{ name: 'fetch_page', args: { url: URL_A } }] }, { call: [{ name: 'finish', args: finish }] }]), http: http(), sleep: NO_SLEEP });
    expect(r2.verdict?.validation.forced_unverified).toEqual(['cash_prize', 'deadline']);
    expect(r2.verdict?.validation).not.toHaveProperty('matcher');
    expect(r2.verdict?.validation).not.toHaveProperty('rejected');
  });
});
