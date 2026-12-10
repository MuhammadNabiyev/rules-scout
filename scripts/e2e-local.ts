// Keyless end-to-end smoke test of the REAL entry points (CLI + src/instrument.ts + real HTTP transport):
//   - a local mock Gemini server stands in for the model (scripted tool calls),
//   - a local HTTP sink stands in for Sentry and records the envelopes the SDK really sends,
//   - the page fetch goes to the real internet (default: the DEV challenge page; pass another URL as argv[2]).
// Run: npm run e2e:local
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { makeCaptureStore, parseEnvelope } from '../test/helpers/capture.ts';
import { geminiCall, startMockGemini } from '../test/helpers/servers.ts';

const target = process.argv[2] ?? 'https://dev.to/challenges/sentry-2026-12-02';
const version = process.argv[3] === 'v1' ? 'v1' : process.argv[3] === 'v3' ? 'v3' : 'v2';
const root = resolve(import.meta.dirname, '..');

const empty = { eligible_country: { value: 'unknown' }, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] }, red_flags: [] };
const gemini = await startMockGemini((_r, i) => {
  if (i === 0) return { json: version === 'v3' ? geminiCall('fetch_pages', { urls: [target] }, { prompt: 450, out: 25 }) : geminiCall('fetch_page', { url: target }, { prompt: 450, out: 25 }) };
  if (version !== 'v1' && i === 1) return { json: geminiCall('extract_sections', version === 'v3' ? { keywords: ['prize', 'eligib', 'deadline'] } : { page_id: 'p1', keywords: ['prize', 'eligib', 'deadline'] }, { prompt: 900, out: 40 }) };
  return { json: geminiCall('finish', empty, { prompt: 2400, out: 160 }) };
});

const { store } = makeCaptureStore();
const sink = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') body = gunzipSync(body);
    store.items.push(...parseEnvelope(body.toString('utf8')));
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});
await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
const sinkPort = (sink.address() as AddressInfo).port;

const runsDir = await mkdtemp(join(tmpdir(), 'scout-e2e-'));
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const child = spawn(process.execPath, [tsxCli, '--import', './src/instrument.ts', 'src/cli.ts', target, '--version', version, '--runs-dir', runsDir], {
  cwd: root,
  env: { ...process.env, GEMINI_API_KEY: 'mock-key', GEMINI_BASE_URL: gemini.baseUrl, SENTRY_DSN: `http://public@127.0.0.1:${sinkPort}/1`, SENTRY_ORG: 'demo-org' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => (out += d));
child.stderr.on('data', (d) => (out += d));
const code: number = await new Promise((r) => child.on('close', r));
console.log(out.trim());
console.log(`\n--- CLI exit code ${code}; run files: ${(await readdir(runsDir)).join(', ')}`);

const spans = store.spans();
const ids = new Map(spans.map((s) => [s.span_id, s]));
const depth = (s: (typeof spans)[number]): number => (s.parent_span_id && ids.has(s.parent_span_id) ? 1 + depth(ids.get(s.parent_span_id)!) : 0);
console.log(`--- envelope items received by the sink: ${store.items.map((i) => i.type).join(',')}`);
console.log(`--- spans received (${spans.length}):`);
for (const s of [...spans].sort((a, b) => (a.start_timestamp ?? 0) - (b.start_timestamp ?? 0))) {
  const d = s.data;
  console.log(`${'  '.repeat(depth(s))}${s.op}  ${s.name ?? ''} [${s.status ?? 'ok'}] env=${d['sentry.environment']} ${d['gen_ai.usage.input_tokens'] !== undefined ? `tokens=${d['gen_ai.usage.input_tokens']}/${d['gen_ai.usage.output_tokens']}` : ''} ${d['scout.tool.output_chars'] !== undefined ? `tool_out_chars=${d['scout.tool.output_chars']} raw_bytes=${d['scout.tool.raw_bytes']}` : ''}`);
}
const first = (await readdir(runsDir))[0];
if (first) {
  const run = JSON.parse(await readFile(join(runsDir, first), 'utf8'));
  console.log(`--- run summary: outcome=${run.outcome} steps=${run.totals.steps} tool_calls=${run.totals.tool_calls} page_bytes_raw=${run.totals.page_bytes_raw} tool_output_chars=${run.totals.tool_output_chars} trace=${run.trace_id}\n    ${run.sentry_trace_url}`);
}
await gemini.close();
sink.close();
process.exit(code);
