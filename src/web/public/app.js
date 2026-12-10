// Plain DOM code. All text from agents/pages goes through textContent (page quotes are untrusted).
const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c) node.append(c);
  return node;
}

const fmtInt = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 });
const fmtMs = (ms) => (ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 1000).toFixed(2)} s`);
const fmtUsd = (v) => (v === null || v === undefined ? 'n/a' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const safeHref = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.toString() : null;
  } catch {
    return null;
  }
};

let config = { sentryOrg: null };

function badge(status) {
  return el('span', { class: `badge ${status}`, text: status });
}

// v3: for every claim forced to unverified, what the model quoted and the closest text on the fetched pages
let rejectedByPath = new Map();

function evidenceBlock(claim, path) {
  const out = [];
  if (claim.evidence) {
    out.push(el('blockquote', { class: 'quote', text: claim.evidence.quote }));
    const href = safeHref(claim.evidence.source_url);
    const isListing = /^https:\/\/devpost\.com\/api\/hackathons\b/.test(claim.evidence.source_url || '');
    out.push(el('span', { class: 'source' }, 'source: ', href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: isListing ? 'devpost listing API' : claim.evidence.source_url }) : claim.evidence.source_url || '(none given)'));
  }
  if (claim.reason && claim.status === 'unverified') {
    const claimed = claim.claimed !== undefined ? ` (model claimed ${JSON.stringify(claim.claimed)})` : '';
    out.push(el('div', { class: 'reason', text: `reason: ${claim.reason}${claimed}` }));
    const rej = path ? rejectedByPath.get(path) : null;
    if (rej) {
      out.push(el('div', { class: 'reason', text: rej.claimed_quote ? `model quoted: "${rej.claimed_quote}"` : 'model gave no quote' }));
      out.push(el('div', { class: 'reason', text: rej.best_match ? `closest page text (${Math.round(rej.best_match.overlap * 100)}% of the words): "${rej.best_match.snippet}"` : 'nothing on the fetched pages resembles it' }));
    }
  }
  if (claim.match === 'formatting_tolerant') out.push(el('div', { class: 'reason match-note', text: 'matched ignoring formatting only (bullets, quote marks, line breaks)' }));
  return out;
}

function claimRow(label, valueText, claim, extra = [], path = null) {
  return el('div', { class: 'claim' }, el('dt', { text: label }), el('dd', {}, el('div', { class: 'claim-head' }, el('span', { class: 'value', text: valueText === 'yes' ? 'Yes' : valueText === 'no' ? 'No' : valueText }), badge(claim.status)), el('div', { class: 'claim-evidence' }, extra, evidenceBlock(claim, path))));
}

function renderVerdict(run) {
  const box = $('verdict');
  box.replaceChildren();
  const v = run.verdict;
  if (!v) {
    box.append(el('p', { class: 'status error', text: `No verdict (${run.outcome})${run.error ? `: ${run.error}` : ''}` }));
    return;
  }
  rejectedByPath = new Map((v.validation.rejected || []).map((r) => [r.path, r]));
  const dl = el('dl', { class: 'claims' });
  dl.append(claimRow(`Eligible (${run.profile.country})`, v.eligible_country.value, v.eligible_country, [], 'eligible_country'));
  dl.append(claimRow('Solo entry allowed', v.solo_allowed.value, v.solo_allowed, [], 'solo_allowed'));
  dl.append(claimRow('Students only', v.students_only.value, v.students_only, [], 'students_only'));
  const cp = v.cash_prize;
  dl.append(claimRow('Cash prize', `${cp.kind}${cp.total_usd !== null ? `, total $${fmtInt(cp.total_usd)}` : ''}`, cp, cp.amounts_text ? [el('div', { text: cp.amounts_text })] : [], 'cash_prize'));
  const d = v.deadline;
  dl.append(claimRow('Deadline', [d.date, d.time, d.timezone].filter(Boolean).join(' ') || 'unknown', d, [], 'deadline'));
  const w = v.what_to_submit;
  dl.append(claimRow('What to submit', w.items.length ? `${w.items.length} item${w.items.length === 1 ? '' : 's'}` : 'unknown', w, w.items.length ? [el('ul', { class: 'flags' }, w.items.map((i) => el('li', { text: i })))] : [], 'what_to_submit'));
  const flags = el('div', { class: 'claim red-flags' }, el('dt', { text: 'Red flags' }), el('dd', {}, v.red_flags.length ? el('ul', { class: 'flag-claims' }, v.red_flags.map((f, i) => el('li', {}, el('div', { class: 'claim-head' }, el('span', { class: 'value', text: f.flag }), badge(f.status)), el('div', { class: 'claim-evidence' }, evidenceBlock(f, `red_flags[${i}]`))))) : el('span', { class: 'value', text: 'None reported' })));
  dl.append(flags);
  const verified = verdictFields.filter((key) => v[key]?.status === 'verified').length;
  const unverified = verdictFields.filter((key) => v[key]?.status === 'unverified').length;
  const unchecked = verdictFields.filter((key) => v[key]?.status === 'unchecked').length;
  const answer = (value) => value === 'yes' ? 'Yes' : value === 'no' ? 'No' : 'Unknown';
  const fact = (label, value) => el('div', {}, el('dt', { text: label }), el('dd', { text: value }));
  box.append(el('section', { class: 'verdict-overview', 'aria-label': 'Verdict overview' },
    el('h3', { text: `Eligible (${run.profile.country}): ${answer(v.eligible_country.value)}` }),
    el('dl', { class: 'verdict-facts' },
      fact('Solo entry', answer(v.solo_allowed.value)),
      fact('Cash total', cp.total_usd !== null ? `$${fmtInt(cp.total_usd)} USD` : cp.kind === 'none' ? 'None' : 'Unknown'),
      fact('Deadline', [d.date || (!d.time ? 'Unknown' : null), d.time, d.timezone || 'timezone unknown'].filter(Boolean).join(' ')),
      fact('Evidence · 6 fields', `${verified} verified / ${unverified} unverified${unchecked ? ` / ${unchecked} unchecked` : ''}`),
    ),
    v.summary ? el('p', { class: 'summary-text', text: v.summary }) : null,
  ));
  box.append(el('p', { class: 'verdict-summary', text: run.url }));
  box.append(dl);
  box.append(el('p', { class: 'hint', text: v.validation.mode === 'enforced' ? `Evidence check enforced: ${v.validation.forced_unverified.length} claim(s) forced to unverified.` : 'Evidence check not enforced in this version.' }));
}

function traceLink(run) {
  const href = run.sentry_trace_url && safeHref(run.sentry_trace_url);
  if (href) return el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: 'view trace in Sentry' });
  return el('span', { text: run.trace_id ? `trace ${run.trace_id} (set SENTRY_ORG for a link)` : 'no trace' });
}

function showRun(run) {
  $('result').hidden = false;
  $('result-title').textContent = `Verdict from ${run.agent_name}`;
  renderVerdict(run);
  const t = run.totals;
  $('run-meta').replaceChildren(
    `${t.steps} model calls, ${t.tool_calls} tool calls (${t.tool_errors} failed), ${fmtInt(t.tokens_in)} tokens in / ${fmtInt(t.tokens_out)} out, est. ${fmtUsd(t.cost_usd_estimate)}, ${fmtMs(run.latency_ms)}. ${t.model_retries ? `${t.model_retries} model retries (${fmtMs(t.retry_wait_ms ?? 0)} waiting). ` : ''}`,
    traceLink(run),
    run.fault_injection?.length ? ` Fault injection was on for ${run.fault_injection.join(', ')}.` : '',
  );
}

const runDetails = new Map();
const verdictFields = ['eligible_country', 'solo_allowed', 'students_only', 'cash_prize', 'deadline', 'what_to_submit'];

// "3 × 429 quota": how many runs of this version failed, and the most common reason (+N for the rest)
function failedSummary(rs) {
  const failed = rs.filter((r) => r.outcome !== 'verdict');
  if (!failed.length) return { text: '0', failed: 0 };
  const counts = new Map();
  for (const r of failed) {
    const reason = r.failure_reason ?? r.outcome;
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const [[main, n]] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const rest = failed.length - n;
  return { text: `${n} × ${main}${rest ? ` +${rest} other` : ''}`, failed: failed.length };
}

function renderCompare(runs) {
  const tbody = $('compare').querySelector('tbody');
  tbody.replaceChildren();
  const rows = ['v1', 'v2', 'v3'].map((version) => {
    const rs = runs.filter((r) => r.version === version);
    // medians only over runs that produced a verdict; a run that died on a quota error says nothing about tokens or latency
    const ok = rs.filter((r) => r.outcome === 'verdict');
    const med = (f) => median(ok.map(f));
    const costs = ok.map((r) => r.totals.cost_usd_estimate).filter(Number.isFinite);
    const verified = ok.length && ok.every((r) => runDetails.has(r.run_id))
      ? med((r) => verdictFields.filter((key) => runDetails.get(r.run_id)?.verdict?.[key]?.status === 'verified').length)
      : null;
    return { version, count: rs.length, ok: ok.length, failed: failedSummary(rs), values: ok.length ? [med((r) => r.totals.tokens_in), med((r) => r.totals.steps), med((r) => r.latency_ms), median(costs), med((r) => r.totals.model_retries ?? 0), verified] : Array(6).fill(null) };
  });
  const best = Array.from({ length: 6 }, (_, i) => {
    const values = rows.map((r) => r.values[i]).filter(Number.isFinite);
    return values.length ? (i === 5 ? Math.max(...values) : Math.min(...values)) : null;
  });
  const format = [fmtInt, fmtInt, fmtMs, fmtUsd, fmtInt, (n) => `${n}/6`];
  for (const row of rows) {
    tbody.append(el('tr', {},
      el('th', { scope: 'row' }, row.version, el('span', { class: 'sample-count', text: row.count ? `${row.ok} of ${row.count} run${row.count === 1 ? '' : 's'} ok` : 'no runs' })),
      row.values.map((value, i) => el('td', { class: value !== null && value === best[i] ? 'best' : '', text: value === null ? '—' : format[i](value) })),
      el('td', { class: row.failed.failed ? 'bad failed' : 'failed', text: row.count ? row.failed.text : '—' }),
    ));
  }
}

function renderHistory(runs) {
  const tbody = $('history').querySelector('tbody');
  tbody.replaceChildren();
  $('history-empty').hidden = runs.length > 0;
  for (const r of runs) {
    const t = r.totals;
    const open = el('button', { type: 'button', class: 'link', text: 'Open', 'aria-label': `Open ${r.version} run from ${new Date(r.started_at).toLocaleString()}` });
    open.addEventListener('click', async () => {
      const res = await fetch(`/api/runs/${encodeURIComponent(r.run_id)}`);
      if (res.ok) {
        showRun((await res.json()).run);
        $('result').scrollIntoView({ behavior: 'instant', block: 'start' });
      }
    });
    const href = r.sentry_trace_url && safeHref(r.sentry_trace_url);
    tbody.append(
      el('tr', {},
        el('td', { text: new Date(r.started_at).toLocaleString() }),
        el('td', { text: r.version }),
        el('td', { title: r.url, text: r.url }),
        el('td', { class: r.outcome === 'verdict' ? '' : 'bad' }, r.outcome, r.failure_reason ? el('span', { class: 'sample-count', text: r.failure_reason }) : null),
        el('td', { text: String(t.steps) }),
        el('td', { text: fmtInt(t.tokens_in) }),
        el('td', { text: fmtInt(t.tokens_out) }),
        el('td', { text: fmtMs(r.latency_ms) }),
        el('td', { text: fmtUsd(t.cost_usd_estimate) }),
        el('td', { class: t.tool_errors ? 'bad' : '', text: `${t.tool_errors}/${t.tool_calls}` }),
        el('td', {}, href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: 'trace' }) : el('span', { title: r.trace_id ?? '', text: r.trace_id ? r.trace_id.slice(0, 8) : '-' })),
        el('td', {}, open),
      ),
    );
  }
}

async function refresh() {
  const res = await fetch('/api/runs');
  const { runs } = await res.json();
  renderCompare(runs);
  renderHistory(runs);
  await Promise.all(runs.filter((r) => !runDetails.has(r.run_id)).map(async (r) => {
    try {
      const detail = await fetch(`/api/runs/${encodeURIComponent(r.run_id)}`);
      if (detail.ok) runDetails.set(r.run_id, (await detail.json()).run);
    } catch { /* Leave unavailable verification counts blank. */ }
  }));
  renderCompare(runs);
}

function setStatus(text, isError = false) {
  const s = $('status');
  s.textContent = text;
  s.classList.toggle('error', isError);
}

$('scout-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = $('url').value.trim();
  const version = document.querySelector('input[name="version"]:checked').value;
  try {
    new URL(url);
  } catch {
    setStatus('Enter a full URL, including https://', true);
    $('url').focus();
    return;
  }
  $('submit').disabled = true;
  setStatus(`Running ${version}... this takes from ten seconds to a few minutes.`);
  try {
    const res = await fetch('/api/scout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, version, simulateBlock: $('simulate').checked }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    setStatus(`Done: ${body.run.outcome}.`);
    showRun(body.run);
    await refresh();
  } catch (err) {
    setStatus(err.message, true);
  } finally {
    $('submit').disabled = false;
  }
});

(async () => {
  try {
    config = await (await fetch('/api/config')).json();
    if (!config.hasGeminiKey || !config.hasSentryDsn) $('submit').disabled = true;
    if (!config.hasGeminiKey || !config.hasSentryDsn) setStatus('Viewing saved runs. Set GEMINI_API_KEY and SENTRY_DSN on the server to enable new checks.');
  } catch {
    /* ignore */
  }
  try {
    await refresh();
    if (config.hasGeminiKey && config.hasSentryDsn) setStatus('');
  } catch {
    setStatus('Saved runs could not be loaded. Reload the page to try again.', true);
  }
})();
