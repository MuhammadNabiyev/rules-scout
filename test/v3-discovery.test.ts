import { describe, expect, it } from 'vitest';
import { runScout } from '../src/agent/run.ts';
import { systemPrompt } from '../src/agent/prompts.ts';
import { fetchPagesExec } from '../src/tools/fetchPages.ts';
import { rulesLinks } from '../src/tools/links.ts';
import { fakeHttp, makeCtx, NO_SLEEP, scriptedLlm } from './helpers/fakes.ts';

const START = 'https://dev.to/challenges/sentry-2026-12-02';
const RULES = 'https://dev.to/page/sentry-2026-12-02-contest-rules';
const OFFICIAL = 'https://dev.to/page/official-hackathon-rules';
const para = (t: string) => `<p>${t.repeat(12)}</p>`;
const START_HTML = `<html><head><title>Sentry challenge</title></head><body>
  <nav><a href="/about">About</a> <a href="/faq">FAQ</a> <a href="https://github.com/forem">GitHub</a></nav>
  ${para('Build an agent and trace it with Sentry. ')}
  <a href="https://docs.sentry.io/concepts/key-terms/agent-tracing/">docs.sentry.io</a>
  <a href="${OFFICIAL}">official challenge rules</a>
  <a href="${RULES}">Sentry Agent Tracing Challenge Contest Rules</a>
  <a href="/devteam/join-the-challenge-3000-in-prizes-across-three-winners-45a4">View Launch Post</a>
  <a href="/terms">Terms of Use</a>
  <a href="/new?prefill=${'x'.repeat(300)}">Submission Template</a>
  <a href="/community-picks">Community picks</a>
  </body></html>`;
const RULES_HTML = `<html><head><title>Contest rules</title></head><body>${para('Entrants must be eighteen or older and eligible to receive a prize. ')}</body></html>`;

function world(extra: Record<string, { body: string; status?: number }> = {}) {
  return fakeHttp({
    [START]: { body: START_HTML },
    [RULES]: { body: RULES_HTML },
    [OFFICIAL]: { body: RULES_HTML },
    'https://dev.to/about': { body: RULES_HTML },
    'https://dev.to/community-picks': { body: RULES_HTML },
    ...extra,
  });
}
const ctxFor = (http: ReturnType<typeof world>) => Object.assign(makeCtx('v3', http), { startUrl: START });
type Out = { rules_links?: Array<{ text: string; url: string; found_on: string }>; pages?: Array<Record<string, unknown>>; errors?: Array<Record<string, any>>; error?: Record<string, any> };

describe('fetch_pages: rules_links at the top of the result', () => {
  it('lists the rules/terms pages first, labelled, with the best ones on top, and drops per-page relevant_links', async () => {
    const http = world();
    const out = await fetchPagesExec({ urls: [START] }, ctxFor(http));
    expect(out.ok).toBe(true);
    const o = out.output as Out;
    expect(Object.keys(o)[0]).toBe('rules_links'); // first key: the model reads the top of the result first
    const urls = o.rules_links!.map((l) => l.url);
    expect(urls.slice(0, 2)).toEqual(expect.arrayContaining([OFFICIAL, RULES]));
    expect(urls).toContain('https://dev.to/terms');
    expect(o.rules_links![0]).toMatchObject({ found_on: 'p1' });
    expect(urls.every((u) => u.length <= 200)).toBe(true); // the 300-char template URL is not listed
    expect(JSON.stringify(o.pages)).not.toContain('relevant_links');
    expect(JSON.stringify(o)).toContain('never construct URLs');
  });

  it('a page that is already fetched is no longer listed; the digest keeps the links for later turns', async () => {
    const ctx = ctxFor(world());
    await fetchPagesExec({ urls: [START] }, ctx);
    const second = await fetchPagesExec({ urls: [RULES] }, ctx);
    const left = (second.output as Out).rules_links!.map((l) => l.url);
    expect(left).not.toContain(RULES);
    expect(left).toContain(OFFICIAL);
    expect(rulesLinks(ctx.pages).map((l) => l.url)).not.toContain(START);
    expect(JSON.stringify(second.digest)).toContain(OFFICIAL);
  });
});

describe('fetch_pages: never construct URLs (live bug: invented rules URLs, real ones never fetched)', () => {
  it('refuses the URLs from the live run without any request, and says which links are allowed', async () => {
    const http = world();
    const ctx = ctxFor(http);
    await fetchPagesExec({ urls: [START] }, ctx);
    const before = http.calls.length;
    const out = await fetchPagesExec({ urls: ['https://dev.to/sentry-agent-tracing-challenge-contest-rules', 'https://dev.to/general-contest-official-rules'] }, ctx);
    expect(out.ok).toBe(false);
    expect(out.errorType).toBe('url_not_discovered');
    expect(http.calls.length).toBe(before); // nothing was requested
    const err = (out.output as Out).error!;
    expect(err.type).toBe('all_fetches_failed');
    expect(err.errors).toHaveLength(2);
    expect(err.errors![0]).toMatchObject({ type: 'url_not_discovered', url: 'https://dev.to/sentry-agent-tracing-challenge-contest-rules' });
    const allowed = (err.errors![0]!.allowed_rules_links as Array<{ url: string }>).map((l) => l.url);
    expect(allowed).toEqual(expect.arrayContaining([OFFICIAL, RULES]));
    expect(out.batch).toMatchObject({ size: 2, failed: 2, errorTypes: ['url_not_discovered', 'url_not_discovered'] });
  });

  it('a mixed call fetches the discovered link and refuses the invented one', async () => {
    const http = world();
    const ctx = ctxFor(http);
    await fetchPagesExec({ urls: [START] }, ctx);
    const out = await fetchPagesExec({ urls: [RULES, 'https://github.com/forem/dev-challenges/blob/main/rules/x.md'] }, ctx);
    expect(out.ok).toBe(true);
    const o = out.output as Out;
    expect(o.pages).toHaveLength(1);
    expect(o.errors?.[0]).toMatchObject({ type: 'url_not_discovered' });
    expect(http.calls).not.toContain('https://github.com/forem/dev-challenges/blob/main/rules/x.md');
  });

  it('same-site links seen on a fetched page are fine (/about), links to other sites that are not rules links are not', async () => {
    const http = world({ 'https://github.com/forem': { body: RULES_HTML } });
    const ctx = ctxFor(http);
    await fetchPagesExec({ urls: [START] }, ctx);
    const ok = await fetchPagesExec({ urls: ['https://dev.to/about', 'https://dev.to/community-picks'] }, ctx);
    expect(ok.ok).toBe(true);
    expect((ok.output as Out).pages).toHaveLength(2);
    const no = await fetchPagesExec({ urls: ['https://github.com/forem'] }, ctx);
    expect(no.errorType).toBe('url_not_discovered');
    expect(http.calls).not.toContain('https://github.com/forem');
  });

  it('"<event>, <event>/rules" in one call works when the event page links to /rules (the second URL waits for the first page)', async () => {
    const event = 'https://x.devpost.com/';
    const http = fakeHttp({
      [event]: { body: `<html><head><title>Event</title></head><body>${para('An event with prizes. ')}<a href="/rules">Rules</a></body></html>` },
      'https://x.devpost.com/rules': { body: RULES_HTML },
    });
    const ctx = Object.assign(makeCtx('v3', http), { startUrl: event });
    const out = await fetchPagesExec({ urls: [event, 'https://x.devpost.com//rules'] }, ctx); // the double slash is cleaned first
    expect(out.ok).toBe(true);
    expect((out.output as Out).pages).toHaveLength(2);
  });

  it('...and is refused when the event page does not link to it, or is blocked (then the listing fallback is still offered)', async () => {
    const event = 'https://x.devpost.com/';
    const unlinked = fakeHttp({ [event]: { body: `<html><head><title>Event</title></head><body>${para('An event about building things with agents. ')}</body></html>` }, 'https://x.devpost.com/rules': { body: RULES_HTML } });
    const a = await fetchPagesExec({ urls: [event, 'https://x.devpost.com/rules'] }, Object.assign(makeCtx('v3', unlinked), { startUrl: event }));
    expect((a.output as Out).errors?.[0]).toMatchObject({ type: 'url_not_discovered' });
    expect(unlinked.calls).toEqual([event]);

    const blocked = fakeHttp({ [event]: { status: 403, body: 'Forbidden' }, 'https://x.devpost.com/rules': { body: RULES_HTML } });
    const b = await fetchPagesExec({ urls: [event, 'https://x.devpost.com/rules'] }, Object.assign(makeCtx('v3', blocked), { startUrl: event }));
    expect(b.ok).toBe(false);
    expect(blocked.calls).toEqual([event]);
    const err = (b.output as Out).error!;
    expect(err.errors!.map((e: Record<string, unknown>) => e.type).sort()).toEqual(['blocked', 'url_not_discovered']);
    expect(err.next_action).toMatchObject({ call: 'devpost_listing' });
  });

  it('without a start URL (unit-test contexts) there is no check; v2 never has one', async () => {
    const http = world();
    const out = await fetchPagesExec({ urls: [RULES] }, makeCtx('v3', http));
    expect(out.ok).toBe(true);
  });
});

describe('v3 run: an invented URL costs one refusal, the real rules page is then fetched and quoted', () => {
  it('end to end', async () => {
    const finish = {
      eligible_country: { value: 'unknown' },
      solo_allowed: { value: 'unknown' },
      students_only: { value: 'unknown' },
      cash_prize: { kind: 'unknown' },
      deadline: {},
      what_to_submit: { items: [] },
      red_flags: [],
    };
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_pages', args: { urls: [START] } }] },
      { call: [{ name: 'fetch_pages', args: { urls: ['https://dev.to/general-contest-official-rules'] } }] },
      { call: [{ name: 'fetch_pages', args: { urls: [RULES, OFFICIAL] } }, { name: 'extract_sections', args: { keywords: ['eligib', 'prize'] } }] },
      { call: [{ name: 'finish', args: finish }] },
    ]);
    const http = world();
    const run = await runScout({ url: START, version: 'v3', model: 'gemini-3.5-flash', llm, http, sleep: NO_SLEEP });
    expect(run.outcome).toBe('verdict');
    expect(http.calls).not.toContain('https://dev.to/general-contest-official-rules');
    expect(http.calls).toEqual(expect.arrayContaining([START, RULES, OFFICIAL]));
    expect(run.tool_calls[1]).toMatchObject({ name: 'fetch_pages', ok: false, error_type: 'url_not_discovered' });
    expect(run.tool_calls[2]).toMatchObject({ name: 'fetch_pages', ok: true });
    // the refusal reached the model with the allowed list
    const toolTurn = JSON.stringify(llm.requests[2]!.contents.at(-1));
    expect(toolTurn).toContain('url_not_discovered');
    expect(toolTurn).toContain(OFFICIAL);
  });

  it('v2 has no such check (fetch_page takes any URL)', async () => {
    const llm = scriptedLlm([
      { call: [{ name: 'fetch_page', args: { url: RULES } }] },
      { call: [{ name: 'finish', args: { eligible_country: { value: 'unknown' }, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] }, red_flags: [] } }] },
    ]);
    const http = world();
    const run = await runScout({ url: START, version: 'v2', model: 'gemini-3.5-flash', llm, http, sleep: NO_SLEEP });
    expect(run.tool_calls[0]).toMatchObject({ name: 'fetch_page', ok: true });
  });

  it('the v3 prompt says never to construct URLs; v1 and v2 prompts are untouched', () => {
    expect(systemPrompt('v3')).toMatch(/NEVER construct, guess or shorten a URL/);
    expect(systemPrompt('v3')).toContain('rules_links');
    expect(systemPrompt('v2')).not.toContain('rules_links');
    expect(systemPrompt('v1')).not.toContain('rules_links');
  });
});
