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

const fmtInt = (n) => Number(n).toLocaleString('en-US');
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

function evidenceBlock(claim) {
  const out = [];
  if (claim.evidence) {
    out.push(el('blockquote', { class: 'quote', text: claim.evidence.quote }));
    const href = safeHref(claim.evidence.source_url);
    out.push(el('span', { class: 'source' }, 'source: ', href ? el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: claim.evidence.source_url }) : claim.evidence.source_url || '(none given)'));
  }
  if (claim.reason && claim.status === 'unverified') {
    const claimed = claim.claimed !== undefined ? ` (model claimed ${JSON.stringify(claim.claimed)})` : '';
    out.push(el('div', { class: 'reason', text: `reason: ${claim.reason}${claimed}` }));
  }
  return out;
}

function claimRow(label, valueText, claim, extra = []) {
  return el('div', { class: 'claim' }, el('dt', { text: label }), el('dd', {}, el('span', { class: 'value', text: valueText }), badge(claim.status), extra, evidenceBlock(claim)));
}

function renderVerdict(run) {
  const box = $('verdict');
  box.replaceChildren();
  const v = run.verdict;
  if (!v) {
    box.append(el('p', { class: 'status error', text: `No verdict (${run.outcome})${run.error ? `: ${run.error}` : ''}` }));
    return;
  }
  const dl = el('dl', { class: 'claims' });
  dl.append(claimRow(`Eligible (${run.profile.country})`, v.eligible_country.value, v.eligible_country));
  dl.append(claimRow('Solo entry allowed', v.solo_allowed.value, v.solo_allowed));
  dl.append(claimRow('Students only', v.students_only.value, v.students_only));
  const cp = v.cash_prize;
  dl.append(claimRow('Cash prize', `${cp.kind}${cp.total_usd !== null ? `, total $${fmtInt(cp.total_usd)}` : ''}`, cp, cp.amounts_text ? [el('div', { text: cp.amounts_text })] : []));
  const d = v.deadline;
  dl.append(claimRow('Deadline', [d.date, d.time, d.timezone].filter(Boolean).join(' ') || 'unknown', d));
  const w = v.what_to_submit;
  dl.append(claimRow('What to submit', w.items.length ? '' : 'unknown', w, w.items.length ? [el('ul', { class: 'flags' }, w.items.map((i) => el('li', { text: i })))] : []));
  const flags = el('div', { class: 'claim' }, el('dt', { text: 'Red flags' }), el('dd', {}, v.red_flags.length ? el('ul', { class: 'flags' }, v.red_flags.map((f) => el('li', {}, el('span', { text: f.flag }), badge(f.status), f.evidence ? el('blockquote', { class: 'quote', text: f.evidence.quote }) : null))) : el('span', { text: 'none reported' })));
  dl.append(flags);
  box.append(dl);
  if (v.summary) box.append(el('p', { text: v.summary }));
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

function renderCompare(runs) {
  const tbody = $('compare').querySelector('tbody');
  tbody.replaceChildren();
  for (const version of ['v1', 'v2', 'v3']) {
    const rs = runs.filter((r) => r.version === version);
    const med = (f) => median(rs.map(f));
    const costs = rs.map((r) => r.totals.cost_usd_estimate).filter((c) => c !== null);
    const cells = rs.length
      ? [version, rs.length, `${rs.filter((r) => r.outcome === 'verdict').length}/${rs.length}`, med((r) => r.totals.steps), fmtInt(med((r) => r.totals.tokens_in)), fmtInt(med((r) => r.totals.tokens_out)), fmtMs(med((r) => r.latency_ms)), fmtUsd(median(costs)), rs.reduce((a, r) => a + r.totals.tool_errors, 0), rs.reduce((a, r) => a + (r.totals.model_retries ?? 0), 0)]
      : [version, 0, '-', '-', '-', '-', '-', '-', '-', '-'];
    tbody.append(el('tr', {}, cells.map((c, i) => el(i === 0 ? 'th' : 'td', { ...(i === 0 ? { scope: 'row' } : {}), text: String(c) }))));
  }
}

function renderHistory(runs) {
  const tbody = $('history').querySelector('tbody');
  tbody.replaceChildren();
  $('history-empty').hidden = runs.length > 0;
  for (const r of runs) {
    const t = r.totals;
    const open = el('button', { type: 'button', class: 'link', text: 'open' });
    open.addEventListener('click', async () => {
      const res = await fetch(`/api/runs/${encodeURIComponent(r.run_id)}`);
      if (res.ok) {
        showRun((await res.json()).run);
        $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
    const href = r.sentry_trace_url && safeHref(r.sentry_trace_url);
    tbody.append(
      el('tr', {},
        el('td', { text: new Date(r.started_at).toLocaleString() }),
        el('td', { text: r.version }),
        el('td', { title: r.url, text: r.url }),
        el('td', { class: r.outcome === 'verdict' ? '' : 'bad', text: r.outcome }),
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
    if (!config.hasGeminiKey || !config.hasSentryDsn) setStatus('GEMINI_API_KEY and/or SENTRY_DSN are not set for this server: new runs are disabled, history is shown below.', true);
  } catch {
    /* ignore */
  }
  await refresh();
})();
