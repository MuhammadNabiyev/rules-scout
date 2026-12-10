// Keyless smoke test of the web UI server: boots mock Gemini + Sentry sink, starts the real web server with env pointing at them, drives the API.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { makeCaptureStore, parseEnvelope } from '../test/helpers/capture.ts';
import { geminiCall, startMockGemini } from '../test/helpers/servers.ts';

const root = resolve(import.meta.dirname, '..');
const runsDir = await mkdtemp(join(tmpdir(), 'scout-web-'));
const keepAlive = process.argv.includes('--keep');
const empty = { eligible_country: { value: 'unknown' }, solo_allowed: { value: 'unknown' }, students_only: { value: 'unknown' }, cash_prize: { kind: 'unknown' }, deadline: {}, what_to_submit: { items: [] }, red_flags: [] };
const gemini = await startMockGemini((r, i) => {
  const n = i % 3;
  const v3 = JSON.stringify(r.body).includes('"fetch_pages"'); // only v3 advertises the batch tool
  if (n === 0) return { json: v3 ? geminiCall('fetch_pages', { urls: ['https://dev.to/challenges/sentry-2026-12-02'] }, { prompt: 450, out: 25 }) : geminiCall('fetch_page', { url: 'https://dev.to/challenges/sentry-2026-12-02' }, { prompt: 450, out: 25 }) };
  if (n === 1) return { json: geminiCall('extract_sections', v3 ? { keywords: ['prize', 'eligib', 'deadline'] } : { page_id: 'p1', keywords: ['prize'] }, { prompt: 900, out: 40 }) };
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
    res.writeHead(200).end('{}');
  });
});
await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r));
const sinkPort = (sink.address() as AddressInfo).port;

const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const web = spawn(process.execPath, [tsxCli, 'src/web/server.ts'], {
  cwd: root,
  env: { ...process.env, GEMINI_API_KEY: 'mock', GEMINI_BASE_URL: gemini.baseUrl, SENTRY_DSN: `http://public@127.0.0.1:${sinkPort}/1`, SENTRY_ORG: 'demo-org', SCOUT_RUNS_DIR: runsDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
web.stdout.on('data', (d) => process.stdout.write(`[web] ${d}`));
web.stderr.on('data', (d) => process.stdout.write(`[web:err] ${d}`));
await new Promise((r) => setTimeout(r, 2500));

const base = `http://127.0.0.1:${process.env.SCOUT_PORT || 4317}`;
console.log('config', await (await fetch(`${base}/api/config`)).json());
const bad = await fetch(`${base}/api/scout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'ftp://x', version: 'v2' }) });
console.log('bad request ->', bad.status, await bad.json());
const evil = await fetch(`${base}/api/runs`, { headers: { origin: 'https://evil.example' } });
console.log('evil origin ->', evil.status);
for (const version of ['v2', 'v1', 'v3']) {
  const r = await fetch(`${base}/api/scout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://dev.to/challenges/sentry-2026-12-02', version }) });
  const j: any = await r.json();
  console.log(`scout ${version} ->`, r.status, j.run ? `${j.run.outcome} steps=${j.run.totals.steps} tool_output_chars=${j.run.totals.tool_output_chars} env=${j.run.version}` : j);
}
const runs: any = await (await fetch(`${base}/api/runs`)).json();
console.log('runs listed:', runs.runs.length, runs.runs.map((r: any) => r.version).join(','));
console.log('sentry envs seen:', [...new Set(store.spans().map((s) => s.data['sentry.environment']))].join(','));
if (!keepAlive) {
  web.kill();
  gemini.close();
  sink.close();
  process.exit(0);
}
