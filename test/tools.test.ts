import { describe, expect, it } from 'vitest';
import { devpostListingV1, devpostListingV2, listingUrl, mapListing, stripPrize } from '../src/tools/devpost.ts';
import { extractSectionsExec } from '../src/tools/extractSectionsTool.ts';
import { fetchPageV2 } from '../src/tools/fetchPage.ts';
import { toolsFor } from '../src/tools/index.ts';
import { checkEvidence } from '../src/verdict.ts';
import { fakeHttp, makeCtx } from './helpers/fakes.ts';
import { SITE_HTML } from './helpers/servers.ts';

const LISTING = {
  hackathons: [
    {
      id: 31571,
      title: "Cloud9 x JetBrains: Sky's The Limit Hackathon 2026",
      displayed_location: { icon: 'globe', location: 'Online' },
      open_state: 'open',
      thumbnail_url: '//cdn.example/x.png',
      url: 'https://cloud9.devpost.com/',
      time_left_to_submission: 'about 1 month left',
      submission_period_dates: 'Nov 17, 2026 - Jan 12, 2027',
      themes: [{ id: 28, name: 'Databases' }, { id: 6, name: 'Machine Learning/AI' }],
      prize_amount: '$<span data-currency-value>25,000</span>',
      prizes_counts: { cash: 7, other: 0 },
      organization_name: 'Cloud9',
      invite_only: false,
    },
  ],
};

describe('devpost_listing', () => {
  const url = listingUrl('cloud9');
  it('builds the documented API URL', () => {
    expect(url).toBe('https://devpost.com/api/hackathons?search=cloud9');
    expect(listingUrl('a b&c')).toBe('https://devpost.com/api/hackathons?search=a%20b%26c');
  });

  it('v2 trims the API response to the useful fields and caches it as evidence', async () => {
    const http = fakeHttp({ [url]: { body: JSON.stringify(LISTING), contentType: 'application/json' } });
    const ctx = makeCtx('v2', http);
    const out = await devpostListingV2({ query: 'cloud9' }, ctx);
    expect(out.ok).toBe(true);
    const o = out.output as { results: Array<Record<string, unknown>>; source_url: string };
    expect(o.results[0]).toMatchObject({ prize_amount: '$25,000', cash_prizes: 7, submission_period: 'Nov 17, 2026 - Jan 12, 2027', themes: ['Databases', 'Machine Learning/AI'] });
    expect(JSON.stringify(o)).not.toContain('thumbnail');
    expect(checkEvidence('Prize amount: $25,000', o.source_url, ctx.pages.corpus()).ok).toBe(true);
  });

  it('v1 hands the raw API body to the model', async () => {
    const http = fakeHttp({ [url]: { body: JSON.stringify(LISTING), contentType: 'application/json' } });
    const out = await devpostListingV1({ query: 'cloud9' }, makeCtx('v1', http));
    expect((out.output as { body: string }).body).toContain('thumbnail_url');
  });

  it('turns a 403 from the listing API into a typed blocked error (v2)', async () => {
    const http = fakeHttp({ [url]: { status: 403, body: 'no' } });
    const out = await devpostListingV2({ query: 'cloud9' }, makeCtx('v2', http));
    expect(out).toMatchObject({ ok: false, errorType: 'blocked', httpStatus: 403 });
  });

  it('validates the query and handles non-JSON bodies', async () => {
    expect((await devpostListingV2({ query: '' }, makeCtx('v2', fakeHttp({})))).errorType).toBe('invalid_query');
    const http = fakeHttp({ [url]: { body: '<html>oops</html>' } });
    expect((await devpostListingV2({ query: 'cloud9' }, makeCtx('v2', http))).errorType).toBe('bad_json');
  });

  it('mapListing / stripPrize tolerate missing fields', () => {
    expect(mapListing({})).toEqual([]);
    expect(mapListing({ hackathons: [{}] })[0]).toMatchObject({ title: '', prize_amount: null, themes: [], invite_only: false });
    expect(stripPrize('&euro;<b>5,000</b>')).toBe('EUR5,000');
  });
});

describe('extract_sections tool', () => {
  it('returns matching paragraphs plus the source url, and reports unknown page ids with the known ones', async () => {
    const ctx = makeCtx('v2', fakeHttp({ 'https://hack.example/': { body: SITE_HTML } }));
    await fetchPageV2({ url: 'https://hack.example/' }, ctx);
    const ok = await extractSectionsExec({ page_id: 'p1', keywords: ['eligib', 'prize'] }, ctx);
    expect(ok.ok).toBe(true);
    const o = ok.output as { source_url: string; sections: Array<{ text: string }> };
    expect(o.source_url).toBe('https://hack.example/');
    expect(o.sections.map((s) => s.text).join('\n')).toContain('First place: $5,000 in cash');

    const miss = await extractSectionsExec({ page_id: 'p9', keywords: ['x'] }, ctx);
    expect(miss).toMatchObject({ ok: false, errorType: 'unknown_page_id' });
    expect(JSON.stringify(miss.output)).toContain('p1');

    const none = await extractSectionsExec({ page_id: 'p1', keywords: ['nonexistentword'] }, ctx);
    expect((none.output as { hint: string }).hint).toMatch(/No keyword matched/);

    expect((await extractSectionsExec({ page_id: 'p1' }, ctx)).errorType).toBe('invalid_arguments');
    expect(((await extractSectionsExec({ page_id: 'p1', keywords: 'eligib, prize' }, ctx)).output as { sections: unknown[] }).sections.length).toBeGreaterThan(0);
  });
});

describe('tool sets', () => {
  it('v1 has 3 tools without extract_sections; v2 has 4', () => {
    expect(toolsFor('v1').map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'finish']);
    expect(toolsFor('v2').map((t) => t.name)).toEqual(['fetch_page', 'devpost_listing', 'extract_sections', 'finish']);
  });
});
