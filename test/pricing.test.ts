import { describe, expect, it } from 'vitest';
import { DEFAULT_MODEL } from '../src/config.ts';
import { estimateCostUsd, GEMINI_PRICES_USD_PER_1M, priceFor, sumCosts } from '../src/pricing.ts';

describe('cost math', () => {
  it('prices tokens per 1M: input and output separately', () => {
    const p = GEMINI_PRICES_USD_PER_1M['gemini-3.5-flash-lite']!.periods[0]!;
    const c = estimateCostUsd('gemini-3.5-flash-lite', { tokensIn: 1_000_000, tokensOut: 500_000 });
    expect(c.usd).toBeCloseTo(p.input * 1 + p.output * 0.5, 10);
    expect(c.note).toBeNull();
  });

  it('computes a small run exactly', () => {
    // 120k in + 2k out at $0.30 / $2.50 per 1M = 0.036 + 0.005
    expect(estimateCostUsd('gemini-3.5-flash-lite', { tokensIn: 120_000, tokensOut: 2_000 }).usd).toBeCloseTo(0.041, 10);
  });

  it('uses the introductory price of gemini-3.8-flash until 2026-12-31 and the regular price after', () => {
    const u = { tokensIn: 1_000_000, tokensOut: 1_000_000 };
    expect(estimateCostUsd('gemini-3.8-flash', u, new Date('2026-12-10T00:00:00Z')).usd).toBeCloseTo(0.75 + 3.75, 10);
    expect(estimateCostUsd('gemini-3.8-flash', u, new Date('2027-01-01T00:00:00Z')).usd).toBeCloseTo(1.5 + 7.5, 10);
    expect(priceFor('gemini-3.8-flash', new Date('2026-12-31T23:59:59Z'))?.price.input).toBe(0.75);
  });

  it('never invents a price: unknown model gives null and says why', () => {
    const c = estimateCostUsd('gemini-9-ultra', { tokensIn: 10, tokensOut: 10 });
    expect(c.usd).toBeNull();
    expect(c.note).toMatch(/no price/);
  });

  it('the default model is priced, and flagged when its price is not from Google', () => {
    expect(DEFAULT_MODEL).toBe('gemini-3.5-flash');
    const c = estimateCostUsd(DEFAULT_MODEL, { tokensIn: 1_000_000, tokensOut: 0 });
    expect(c.usd).toBeCloseTo(1.5, 10);
    expect(c.note).toMatch(/not on google/i);
  });

  it('sumCosts is null as soon as one step has no price', () => {
    expect(sumCosts([0.1, 0.2])).toBeCloseTo(0.3, 10);
    expect(sumCosts([0.1, null])).toBeNull();
    expect(sumCosts([])).toBe(0);
  });
});
