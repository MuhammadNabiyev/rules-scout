import type { Verdict } from '../verdict.ts';

export type FieldResult = 'correct' | 'wrong' | 'unknown' | 'n/a';

export interface Expected {
  eligible_country?: 'yes' | 'no';
  solo_allowed?: 'yes' | 'no';
  students_only?: 'yes' | 'no';
  cash_prize_kind?: 'cash' | 'non_cash' | 'mixed' | 'none';
  cash_prize_total_usd?: number;
  deadline_date?: string;
}

export interface EvalCase {
  id: string;
  url: string;
  label: string;
  verified: boolean;
  expected: Expected | null;
  hint?: Record<string, string>;
  notes?: string;
}

export const FIELDS = ['eligible_country', 'solo_allowed', 'students_only', 'cash_prize_kind', 'cash_prize_total_usd', 'deadline_date'] as const;
export type FieldName = (typeof FIELDS)[number];

export const FIELD_SHORT: Record<FieldName, string> = {
  eligible_country: 'country',
  solo_allowed: 'solo',
  students_only: 'students',
  cash_prize_kind: 'cash',
  cash_prize_total_usd: 'total',
  deadline_date: 'deadline',
};

/** The agent's answer for one field: null = it did not commit to a value (unknown/unverified). */
function actual(field: FieldName, v: Verdict): string | number | null {
  switch (field) {
    case 'eligible_country':
      return v.eligible_country.value === 'unknown' ? null : v.eligible_country.value;
    case 'solo_allowed':
      return v.solo_allowed.value === 'unknown' ? null : v.solo_allowed.value;
    case 'students_only':
      return v.students_only.value === 'unknown' ? null : v.students_only.value;
    case 'cash_prize_kind':
      return v.cash_prize.kind === 'unknown' ? null : v.cash_prize.kind;
    case 'cash_prize_total_usd':
      return v.cash_prize.total_usd;
    case 'deadline_date':
      return v.deadline.date;
  }
}

export function scoreCase(expected: Expected | null, verdict: Verdict | null): Record<FieldName, FieldResult> {
  const out = {} as Record<FieldName, FieldResult>;
  for (const f of FIELDS) {
    const want = expected?.[f];
    if (want === undefined) {
      out[f] = 'n/a';
      continue;
    }
    const got = verdict ? actual(f, verdict) : null;
    if (got === null) out[f] = 'unknown';
    else if (typeof want === 'number') out[f] = typeof got === 'number' && Math.abs(got - want) <= 0.5 ? 'correct' : 'wrong';
    else out[f] = got === want ? 'correct' : 'wrong';
  }
  return out;
}

export function countResults(r: Record<FieldName, FieldResult>): { correct: number; unknown: number; wrong: number; graded: number } {
  const vals = Object.values(r);
  const c = (k: FieldResult) => vals.filter((x) => x === k).length;
  return { correct: c('correct'), unknown: c('unknown'), wrong: c('wrong'), graded: vals.filter((x) => x !== 'n/a').length };
}

const MARK: Record<FieldResult, string> = { correct: 'ok', wrong: 'XX', unknown: '??', 'n/a': '--' };
export function fieldStrip(r: Record<FieldName, FieldResult>): string {
  return FIELDS.map((f) => `${FIELD_SHORT[f]}:${MARK[r[f]]}`).join(' ');
}
