import type { RunSummary } from './agent/run.ts';
import type { ClaimStatus, Verdict } from './verdict.ts';

export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined) return 'n/a';
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`;
}

/** coarse, for "the server asked for a 61 min delay" */
export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 120) return `${s} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

export function fmtMs(ms: number): string {
  return ms >= 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 1000).toFixed(2)} s`;
}

export function fmtInt(n: number): string {
  return n.toLocaleString('en-US');
}

const BADGE: Record<ClaimStatus, string> = { verified: 'verified', unverified: 'UNVERIFIED', unchecked: 'unchecked' };

/** Where evidence came from, in words: the Devpost listing API is not a page, so say so. */
export function sourceLabel(url: string): string {
  return /^https:\/\/devpost\.com\/api\/hackathons\b/.test(url) ? `devpost listing API (${url})` : url || '(none given)';
}

function evidenceLine(e: { quote: string; source_url: string } | null, status: ClaimStatus, reason?: string, claimed?: unknown): string[] {
  if (e) return [`      "${e.quote}"`, `      source: ${sourceLabel(e.source_url)}`];
  if (status === 'unverified') {
    const extra = claimed !== undefined ? ` (model claimed ${JSON.stringify(claimed)})` : '';
    return [`      no usable evidence${reason ? ` [${reason}]` : ''}${extra}`];
  }
  return ['      no evidence quote given'];
}

export function renderVerdict(v: Verdict, country = 'your country'): string {
  const L: string[] = [];
  const tri = (label: string, c: Verdict['eligible_country']) => {
    L.push(`  ${label.padEnd(24)} ${c.value.toUpperCase().padEnd(8)} [${BADGE[c.status]}]`);
    L.push(...evidenceLine(c.evidence, c.status, c.reason, c.claimed));
  };
  tri(`Eligible (${country})`, v.eligible_country);
  tri('Solo entry allowed', v.solo_allowed);
  tri('Students only', v.students_only);

  const cp = v.cash_prize;
  L.push(`  ${'Cash prize'.padEnd(24)} ${cp.kind.toUpperCase()}${cp.total_usd !== null ? `, total $${fmtInt(cp.total_usd)}` : ''} [${BADGE[cp.status]}]`);
  if (cp.amounts_text) L.push(`      amounts: ${cp.amounts_text}`);
  L.push(...evidenceLine(cp.evidence, cp.status, cp.reason, cp.claimed));

  const d = v.deadline;
  const when = [d.date, d.time, d.timezone].filter(Boolean).join(' ') || 'unknown';
  L.push(`  ${'Deadline'.padEnd(24)} ${when} [${BADGE[d.status]}]`);
  L.push(...evidenceLine(d.evidence, d.status, d.reason, d.claimed));

  const w = v.what_to_submit;
  L.push(`  ${'What to submit'.padEnd(24)} ${w.items.length ? '' : 'unknown '}[${BADGE[w.status]}]`);
  w.items.forEach((i) => L.push(`      - ${i}`));
  L.push(...evidenceLine(w.evidence, w.status, w.reason, w.claimed));

  L.push(`  ${'Red flags'.padEnd(24)} ${v.red_flags.length === 0 ? 'none reported' : v.red_flags.length}`);
  for (const f of v.red_flags) {
    L.push(`      ! ${f.flag} [${BADGE[f.status]}]`);
    if (f.evidence) L.push(`        "${f.evidence.quote}"`);
  }
  if (v.summary) L.push('', `  Summary: ${v.summary}`);
  if (v.validation.mode === 'enforced') {
    L.push(`  Evidence check: ${v.validation.forced_unverified.length} claim(s) forced to unverified${v.validation.forced_unverified.length ? ` (${v.validation.forced_unverified.join(', ')})` : ''}`);
    for (const r of v.validation.rejected ?? []) {
      const cut = (s: string) => (s.length > 140 ? `${s.slice(0, 137)}...` : s);
      L.push(`    rejected ${r.path}: ${r.claimed_quote ? `quoted "${cut(r.claimed_quote)}"` : 'no quote given'}`);
      L.push(r.best_match ? `      closest page text (${Math.round(r.best_match.overlap * 100)}% of the words, ${sourceLabel(r.best_match.url)}): "${cut(r.best_match.snippet)}"` : '      nothing on the fetched pages resembles it');
    }
  } else {
    L.push('  Evidence check: NOT enforced in this version');
  }
  return L.join('\n');
}

export function renderRunLine(r: RunSummary): string {
  const t = r.totals;
  return `${t.steps} model calls, ${t.tool_calls} tool calls (${t.tool_errors} failed), ${fmtInt(t.tokens_in)} tokens in / ${fmtInt(t.tokens_out)} out, est. ${fmtUsd(t.cost_usd_estimate)}, ${fmtMs(r.latency_ms)}`;
}

/** One line per model-call retry: what failed, what the server asked for, what we waited. Old run files have no `retries`. */
export function renderRetries(r: RunSummary): string[] {
  const out: string[] = [];
  for (const st of r.steps) {
    for (const x of st.retries ?? []) {
      const what = `${x.status ?? 'network'}${x.code ? ` ${x.code}` : ''}`;
      const quota = x.quota_metric ? `, quota ${x.quota_metric}` : '';
      const asked = x.server_delay_ms !== null ? `server asked ${fmtMs(x.server_delay_ms)}, ` : '';
      out.push(`Retry: step ${st.n} attempt ${x.attempt} after ${what}${quota}; ${asked}waited ${fmtMs(x.waited_ms)}`);
    }
    if (st.failure && st.failure.reason !== 'quota_exhausted') out.push(`Model call failed at step ${st.n}: ${st.failure.reason} (${st.failure.status ?? 'network'}${st.failure.code ? ` ${st.failure.code}` : ''})`);
  }
  if (r.quota) {
    const ask = r.quota.server_delay_ms !== null ? `the server asked for a ${fmtDuration(r.quota.server_delay_ms)} delay (retry budget left: ${fmtDuration(r.quota.remaining_budget_ms)})` : 'per-day quota';
    out.push(`Quota exhausted at step ${r.quota.step}: ${r.quota.metric ?? 'unknown quota'}; ${ask}. Not retried. Wait for the quota to reset, or use another model (--model).`);
  }
  return out;
}

export function renderReport(r: RunSummary): string {
  const L: string[] = [];
  L.push(`${r.agent_name}  |  ${r.model}  |  ${r.url}`);
  L.push(`Outcome: ${r.outcome}${r.error ? `  (${r.error})` : ''}`);
  L.push('');
  if (r.verdict) L.push(renderVerdict(r.verdict, r.profile.country));
  else L.push('  (no verdict)');
  L.push('');
  L.push(`Run: ${renderRunLine(r)}`);
  for (const line of renderRetries(r)) L.push(line);
  if (r.fault_injection.length) L.push(`Fault injection ACTIVE for: ${r.fault_injection.join(', ')} (synthetic 403 on sub-pages)`);
  L.push(`Conversation: ${r.conversation_id}`);
  L.push(`Trace: ${r.trace_id ?? 'n/a'}${r.sentry_trace_url ? `  ${r.sentry_trace_url}` : ''}`);
  return L.join('\n');
}
