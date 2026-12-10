import { describe, expect, it } from 'vitest';
import { extractSections } from '../src/sections.ts';

const TEXT = [
  'Nav item',
  'Eligibility',
  'The contest is open to individuals aged 18 or older.',
  'Residents of sanctioned countries are excluded.',
  'Filler line A',
  'Filler line B',
  'Filler line C',
  'Filler line D',
  'Prizes',
  'First place receives $5,000 in cash.',
  'Footer',
].join('\n');

describe('extractSections', () => {
  it('returns paragraphs around hits with one line of context and the matched keywords', () => {
    const r = extractSections(TEXT, ['eligib', 'prize']);
    expect(r.sections).toHaveLength(2);
    expect(r.sections[0]?.text).toContain('open to individuals');
    expect(r.sections[0]?.matched).toEqual(['eligib']);
    expect(r.sections[1]?.text).toContain('$5,000 in cash');
    expect(r.sections[1]?.matched).toEqual(['prize']);
    expect(r.returned_chars).toBeLessThan(TEXT.length);
  });

  it('is case-insensitive, merges overlapping windows and reports keywords without hits', () => {
    const r = extractSections(TEXT, ['ELIGIBILITY', 'residents', 'visa']);
    expect(r.sections).toHaveLength(1);
    expect(r.sections[0]?.lines).toEqual([1, 5]);
    expect(r.keywords_without_hits).toEqual(['visa']);
  });

  it('never returns more than maxChars and flags truncation', () => {
    const big = Array.from({ length: 200 }, (_, i) => `prize paragraph number ${i} `.repeat(5)).join('\n');
    const r = extractSections(big, ['prize'], { maxChars: 1500, context: 0, maxHitsPerKeyword: 1000 });
    expect(r.returned_chars).toBeLessThanOrEqual(1500);
    expect(r.truncated).toBe(true);
  });

  it('treats keywords as literals, not regex', () => {
    expect(extractSections('cost is $5 (cash)', ['$5 (cash)']).sections).toHaveLength(1);
    expect(extractSections('anything', ['.*']).sections).toHaveLength(0);
  });
});
