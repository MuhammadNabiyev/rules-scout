// End-to-end tracing check WITHOUT keys or network: the real @google/genai SDK talks to a local mock Gemini
// server, the real agent loop runs, and Sentry's in-memory transport records what would be sent.
// Run: npm run verify:tracing     (preloads scripts/instrument-capture.ts, like production preloads src/instrument.ts)
import * as Sentry from '@sentry/node';
import { createGeminiClient } from '../src/agent/llm.ts';
import { runScout } from '../src/agent/run.ts';
import { httpGet } from '../src/http.ts';
import type { CaptureStore } from '../test/helpers/capture.ts';
import { geminiCall, SITE_HTML, startMockGemini, startMockSite } from '../test/helpers/servers.ts';

const store = (globalThis as Record<string, unknown>).__SCOUT_CAPTURE__ as CaptureStore;
const site = await startMockSite({ '/': { body: SITE_HTML } });
const pageUrl = `${site.baseUrl}/`;
const quote = 'The contest is open to individuals, teams of up to 4';
const gemini = await startMockGemini((_req, i) => {
  if (i === 0) return { json: geminiCall('fetch_page', { url: pageUrl }, { prompt: 300, out: 20, thoughts: 0 }) };
  if (i === 1) return { json: geminiCall('extract_sections', { page_id: 'p1', keywords: ['eligib', 'prize', 'deadline'] }, { prompt: 700, out: 30, thoughts: 12 }) };
  return {
    json: geminiCall(
      'finish',
      {
        eligible_country: { value: 'unknown' },
        solo_allowed: { value: 'yes', evidence_quote: quote, source_url: pageUrl },
        students_only: { value: 'no', evidence_quote: 'Students and non-students are both welcome.', source_url: pageUrl },
        cash_prize: { kind: 'cash', total_usd: 7000, evidence_quote: 'First place: $5,000 in cash', source_url: pageUrl },
        deadline: { date: '2026-12-20', time: '17:00', timezone: 'PT', evidence_quote: 'Submissions are due December 20, 2026 at 5:00 PM PT.', source_url: pageUrl },
        what_to_submit: { items: ['public repository', 'demo video'], evidence_quote: 'A public repository, a 3 minute demo video', source_url: pageUrl },
        red_flags: [],
      },
      { prompt: 1100, out: 200, thoughts: 50 },
    ),
  };
});

const llm = createGeminiClient({ apiKey: 'mock-key', baseUrl: gemini.baseUrl });
const summary = await runScout({
  url: pageUrl,
  version: 'v2',
  model: 'gemini-3.5-flash',
  llm,
  http: (u, o) => httpGet(u, { ...o, allowPrivateHosts: true }),
});
await Sentry.flush(5000);

const spans = store.spans().filter((s) => s.trace_id === summary.trace_id); // drop the mock servers' own http.server spans
const byId = new Map(spans.map((s) => [s.span_id, s]));
const depth = (s: (typeof spans)[number]): number => (s.parent_span_id && byId.has(s.parent_span_id) ? 1 + depth(byId.get(s.parent_span_id)!) : 0);
console.log(`outcome=${summary.outcome} steps=${summary.totals.steps} tokens_in=${summary.totals.tokens_in} tokens_out=${summary.totals.tokens_out}`);
console.log('--- captured spans (' + spans.length + ') ---');
for (const s of [...spans].sort((a, b) => (a.start_timestamp ?? 0) - (b.start_timestamp ?? 0))) {
  const d = s.data;
  const extra = [
    d['gen_ai.request.model'] && `model=${d['gen_ai.request.model']}`,
    d['gen_ai.usage.input_tokens'] !== undefined && `in=${d['gen_ai.usage.input_tokens']}`,
    d['gen_ai.usage.output_tokens'] !== undefined && `out=${d['gen_ai.usage.output_tokens']}`,
    d['gen_ai.conversation.id'] && `conv=${d['gen_ai.conversation.id']}`,
    d['sentry.origin'] && `origin=${d['sentry.origin']}`,
  ].filter(Boolean).join(' ');
  console.log(`${'  '.repeat(depth(s))}${s.op ?? '(no op)'}  ${s.name ?? s.description ?? ''}  [${s.status ?? 'ok'}] via=${s.via} ${extra}`);
}
if (process.env.DUMP_SPAN_OP) {
  for (const s of spans.filter((x) => x.op === process.env.DUMP_SPAN_OP).slice(0, 1)) {
    const short = Object.fromEntries(Object.entries(s.data).map(([k, v]) => [k, typeof v === 'string' && v.length > 70 ? v.slice(0, 70) + '...(' + v.length + ')' : v]));
    console.log(JSON.stringify({ name: s.name, status: s.status, data: short }, null, 1));
  }
}
await gemini.close();
await site.close();
