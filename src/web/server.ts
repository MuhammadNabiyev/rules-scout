// npm run web  ->  http://127.0.0.1:4317
// A tiny local UI. Each scout run is a child process of the CLI (`src/cli.ts --json`), so that every run gets
// its own Sentry environment (= agent version) and its own flush, exactly as when run from the terminal.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { RunSummary } from '../agent/run.ts';
import { getModelName, isVersion, type Version } from '../config.ts';
import { DEFAULT_RUNS_DIR, failureReason, loadRuns } from '../runs.ts';

export const PORT = Number(process.env.SCOUT_PORT) || 4317;
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const publicDir = resolve(here, 'public');
const RUN_TIMEOUT_MS = 6 * 60_000;

const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, limit = 4096): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

/** DNS-rebinding / cross-site guard: only talk to pages served from this very origin. */
export function isAllowedRequest(host: string | undefined, origin: string | undefined, port = PORT): boolean {
  const okHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!host || !okHosts.has(host.toLowerCase())) return false;
  if (origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(origin.toLowerCase())) return false;
  return true;
}

export function validateScoutRequest(body: unknown): { ok: true; url: string; version: Version; injectBlock: string | null } | { ok: false; error: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.url !== 'string') return { ok: false, error: 'url is required' };
  let u: URL;
  try {
    u = new URL(b.url.trim());
  } catch {
    return { ok: false, error: 'url is not a valid URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'only http(s) URLs are supported' };
  if (!isVersion(b.version)) return { ok: false, error: 'version must be v1, v2 or v3' };
  return { ok: true, url: u.toString(), version: b.version, injectBlock: b.simulateBlock === true ? 'devpost.com' : null };
}

let busy = false;

function runChild(url: string, version: string, injectBlock: string | null): Promise<{ ok: true; run: RunSummary } | { ok: false; error: string }> {
  const require = createRequire(import.meta.url);
  const tsxCli = require.resolve('tsx/cli');
  // Windows: Node's --import needs a file:// URL for absolute paths
  const args = [tsxCli, '--import', pathToFileURL(resolve(root, 'src/instrument.ts')).href, resolve(root, 'src/cli.ts'), url, '--version', version, '--json', ...(injectBlock ? ['--inject-block', injectBlock] : [])];
  return new Promise((resolveP) => {
    const child = spawn(process.execPath, args, { cwd: root, env: process.env, windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      clearTimeout(timer);
      const start = out.indexOf('{');
      if (start >= 0) {
        try {
          return resolveP({ ok: true, run: JSON.parse(out.slice(start)) as RunSummary });
        } catch {
          /* fall through */
        }
      }
      resolveP({ ok: false, error: (err.trim() || out.trim() || `process exited with code ${code}`).slice(-1500) });
    });
  });
}

function compact(r: RunSummary & { file?: string }) {
  return {
    run_id: r.run_id,
    started_at: r.started_at,
    version: r.version,
    model: r.model,
    url: r.url,
    outcome: r.outcome,
    failure_reason: failureReason(r),
    latency_ms: r.latency_ms,
    totals: r.totals,
    trace_id: r.trace_id,
    sentry_trace_url: r.sentry_trace_url,
    conversation_id: r.conversation_id,
    fault_injection: r.fault_injection,
  };
}

const server = createServer(async (req, res) => {
  try {
    if (!isAllowedRequest(req.headers.host, req.headers.origin as string | undefined)) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden host or origin');
      return;
    }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (req.method === 'GET' && STATIC[path]) {
      const s = STATIC[path] as { file: string; type: string };
      res.writeHead(200, { 'content-type': s.type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'self'; frame-ancestors 'none'" });
      res.end(await readFile(resolve(publicDir, s.file)));
      return;
    }
    if (req.method === 'GET' && path === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET' && path === '/api/config') {
      json(res, 200, {
        model: getModelName(),
        hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
        hasSentryDsn: Boolean(process.env.SENTRY_DSN),
        sentryOrg: process.env.SENTRY_ORG ?? null,
        busy,
      });
      return;
    }
    if (req.method === 'GET' && path === '/api/runs') {
      const runs = await loadRuns(resolve(root, DEFAULT_RUNS_DIR));
      json(res, 200, { runs: runs.reverse().map(compact) });
      return;
    }
    const one = /^\/api\/runs\/([\w-]+)$/.exec(path);
    if (req.method === 'GET' && one) {
      const run = (await loadRuns(resolve(root, DEFAULT_RUNS_DIR))).find((r) => r.run_id === one[1]);
      if (!run) json(res, 404, { error: 'run not found' });
      else json(res, 200, { run });
      return;
    }
    if (req.method === 'POST' && path === '/api/scout') {
      if (!process.env.GEMINI_API_KEY || !process.env.SENTRY_DSN) {
        json(res, 503, { error: 'GEMINI_API_KEY and SENTRY_DSN must be set in the environment of this server process.' });
        return;
      }
      const v = validateScoutRequest(await readJsonBody(req));
      if (!v.ok) {
        json(res, 400, { error: v.error });
        return;
      }
      if (busy) {
        json(res, 409, { error: 'another run is in progress' });
        return;
      }
      busy = true;
      try {
        const r = await runChild(v.url, v.version, v.injectBlock);
        if (r.ok) json(res, 200, { run: r.run });
        else json(res, 502, { error: r.error });
      } finally {
        busy = false;
      }
      return;
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: (e as Error).message });
  }
});

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/web/server.ts')) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Rules Scout UI: http://127.0.0.1:${PORT}`);
    if (!process.env.GEMINI_API_KEY || !process.env.SENTRY_DSN) console.log('Note: GEMINI_API_KEY and/or SENTRY_DSN are not set, so new runs are disabled (history is still shown).');
  });
}

export { server };
