import { describe, expect, it } from 'vitest';
import { decodeEntities, reduceHtml } from '../src/html.ts';
import { SITE_HTML } from './helpers/servers.ts';

describe('reduceHtml', () => {
  it('drops scripts, styles and tags but keeps the readable paragraphs', () => {
    const r = reduceHtml(SITE_HTML, 'https://hack.example/');
    expect(r.title).toBe('Mock Hack 2026');
    expect(r.text).not.toMatch(/<|tracking|color:red/);
    expect(r.text).toContain('The contest is open to individuals, teams of up to 4');
    expect(r.text).toContain('- First place: $5,000 in cash');
    expect(r.text.split('\n').length).toBeGreaterThan(6);
  });

  it('is much smaller than the raw HTML on a realistic page', () => {
    const noise = '<div class="x" data-a="1" style="color:red"><script>var a = {"k":"' + 'x'.repeat(2000) + '"};</script><svg><path d="' + 'M0 0'.repeat(500) + '"/></svg></div>'.repeat(1);
    const html = `<html><head><title>T</title><style>${'.a{b:c}'.repeat(500)}</style></head><body>${noise.repeat(40)}<p>Real paragraph about prizes.</p></body></html>`;
    const r = reduceHtml(html);
    expect(html.length).toBeGreaterThan(100_000);
    expect(r.text).toBe('Real paragraph about prizes.');
  });

  it('builds an outline from headings and meta description', () => {
    const r = reduceHtml(SITE_HTML);
    expect(r.outline).toEqual(['H1: Mock Hack 2026', 'H2: Eligibility', 'H2: Prizes', 'H2: Deadline', 'H2: What to submit']);
    expect(r.description).toBe('A hackathon for builders');
  });

  it('resolves relevant links against the base URL and ignores the rest', () => {
    const html = '<a href="/rules">Official rules</a><a href="/blog">Blog</a><a href="#top">top</a><a href="mailto:a@b.c">mail</a><a href="javascript:void(0)">rules</a>';
    expect(reduceHtml(html, 'https://hack.example/x/').relevantLinks).toEqual([{ text: 'Official rules', url: 'https://hack.example/rules' }]);
  });

  it('survives an unterminated script and decodes entities', () => {
    const r = reduceHtml('<p>Fish &amp; chips &#8212; &#x24;5 &nbsp;only</p><script>never closed');
    expect(r.text).toBe('Fish & chips — $5 only');
  });

  it('decodeEntities leaves unknown entities and invalid code points alone', () => {
    expect(decodeEntities('&unknown; &#99999999999; ok')).toBe('&unknown;   ok');
  });
});
