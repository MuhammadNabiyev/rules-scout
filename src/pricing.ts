// Gemini price table used for the *estimated* cost attributes and run summaries.
//
// Prices are USD per 1M tokens, standard (non-batch, non-cached) tier, text input.
// Output price covers candidate tokens AND thinking tokens (Gemini bills thinking as output).
// On the free tier the real bill is $0; the estimate is the paid-tier equivalent.
// Cached-input discounts are not modelled, so the estimate is an upper bound when implicit caching hits.
//
// Every entry carries its own source. `verified: false` means the number did NOT come from
// Google's own pricing page when this table was last checked (2026-12-10).

export interface PricePeriod {
  /** inclusive, YYYY-MM-DD; omitted = open start */
  from?: string;
  /** inclusive, YYYY-MM-DD; omitted = open end */
  until?: string;
  input: number;
  output: number;
}

export interface ModelPrice {
  periods: PricePeriod[];
  source: string;
  verified: boolean;
  note?: string;
}

export const PRICING_SOURCE_URL = 'https://aistudio.google.com/docs/pricing'; // ai.google.dev/gemini-api/docs/pricing 301-redirects here

export const GEMINI_PRICES_USD_PER_1M: Record<string, ModelPrice> = {
  // Default model. NOT listed on Google's pricing page on 2026-12-10 (superseded by 3.8 / 3.5-flash-lite).
  // Figures: launch pricing (2026-05-19) as reported by https://dev.to/hassann/gemini-35-flash-pricing-how-much-does-it-actually-cost--5e56
  // and several aggregators ("$1.50 input / $9.00 output per 1M tokens, standard"). Treat as unverified.
  'gemini-3.5-flash': {
    periods: [{ input: 1.5, output: 9.0 }],
    source: 'https://dev.to/hassann/gemini-35-flash-pricing-how-much-does-it-actually-cost--5e56 (third-party, citing launch announcement)',
    verified: false,
    note: 'Not on Google pricing page as of 2026-12-10; third-party figure.',
  },
  // Listed on https://aistudio.google.com/docs/pricing (checked 2026-12-10): $0.30 input, $2.50 output, free tier available.
  'gemini-3.5-flash-lite': {
    periods: [{ input: 0.3, output: 2.5 }],
    source: PRICING_SOURCE_URL,
    verified: true,
  },
  // Listed on https://aistudio.google.com/docs/pricing (checked 2026-12-10):
  // $0.75 in / $3.75 out through 2026-12-31, then $1.50 in / $7.50 out from 2027-01-01.
  'gemini-3.8-flash': {
    periods: [
      { until: '2026-12-31', input: 0.75, output: 3.75 },
      { from: '2027-01-01', input: 1.5, output: 7.5 },
    ],
    source: PRICING_SOURCE_URL,
    verified: true,
    note: 'Introductory pricing until 2026-12-31.',
  },
  // Legacy: Google's published 2.5 Flash price ($0.30 / $2.50). The model page says it no longer works in
  // AI Studio (requests route to 3.5-flash-lite), so this entry is only for historical comparisons.
  'gemini-2.5-flash': {
    periods: [{ input: 0.3, output: 2.5 }],
    source: 'https://ai.google.dev/gemini-api/docs/pricing (historical page, no longer served)',
    verified: false,
    note: 'Legacy model.',
  },
};

export interface Usage {
  /** prompt tokens (includes cached + tool-use prompt tokens) */
  tokensIn: number;
  /** candidate tokens + thinking tokens */
  tokensOut: number;
}

export interface CostEstimate {
  usd: number | null;
  /** why usd is null, or a caveat about the number */
  note: string | null;
}

export function priceFor(model: string, at: Date = new Date()): { price: PricePeriod; entry: ModelPrice } | null {
  const entry = GEMINI_PRICES_USD_PER_1M[model];
  if (!entry) return null;
  const day = at.toISOString().slice(0, 10);
  const price = entry.periods.find((p) => (!p.from || day >= p.from) && (!p.until || day <= p.until));
  return price ? { price, entry } : null;
}

export function estimateCostUsd(model: string, usage: Usage, at: Date = new Date()): CostEstimate {
  const found = priceFor(model, at);
  if (!found) return { usd: null, note: `no price for model "${model}" in src/pricing.ts` };
  const usd = (usage.tokensIn * found.price.input + usage.tokensOut * found.price.output) / 1_000_000;
  return { usd, note: found.entry.verified ? null : (found.entry.note ?? 'price not verified against Google pricing page') };
}

export function sumCosts(values: Array<number | null>): number | null {
  if (values.length === 0) return 0;
  if (values.some((v) => v === null)) return null;
  return (values as number[]).reduce((a, b) => a + b, 0);
}
