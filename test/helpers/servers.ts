// Local mock servers: a fake Gemini REST endpoint and a fake "hackathon site".
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockGeminiRequest {
  model: string;
  body: any;
}

export type GeminiHandler = (req: MockGeminiRequest, callIndex: number) => { status?: number; json: unknown };

export interface RunningServer {
  baseUrl: string;
  close(): Promise<void>;
  requests: MockGeminiRequest[];
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

export async function startMockGemini(handler: GeminiHandler): Promise<RunningServer> {
  const requests: MockGeminiRequest[] = [];
  const server = createServer(async (req, res) => {
    const m = /\/models\/([^:/]+):generateContent/.exec(req.url ?? '');
    if (req.method !== 'POST' || !m) {
      res.writeHead(404).end('not found');
      return;
    }
    const body = JSON.parse((await readBody(req)) || '{}');
    const r: MockGeminiRequest = { model: m[1] as string, body };
    requests.push(r);
    const out = handler(r, requests.length - 1);
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(out.json));
  });
  const baseUrl = await listen(server);
  return { baseUrl, requests, close: () => new Promise((r) => server.close(() => r())) };
}

export function geminiCall(name: string, args: Record<string, unknown>, usage: { prompt: number; out: number; thoughts?: number } = { prompt: 100, out: 20 }) {
  const thoughts = usage.thoughts ?? 0;
  return {
    candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] }, finishReason: 'STOP', index: 0 }],
    usageMetadata: {
      promptTokenCount: usage.prompt,
      candidatesTokenCount: usage.out,
      ...(thoughts ? { thoughtsTokenCount: thoughts } : {}),
      totalTokenCount: usage.prompt + usage.out + thoughts,
    },
    modelVersion: 'gemini-3.5-flash',
    responseId: `mock-${Math.random().toString(36).slice(2, 8)}`,
  };
}

export const SITE_HTML = `<!DOCTYPE html><html><head><title>Mock Hack 2026</title>
<meta name="description" content="A hackathon for builders">
<style>.x{color:red}</style><script>var tracking = "do not keep me";</script></head>
<body><nav><a href="/rules">Official rules</a></nav>
<h1>Mock Hack 2026</h1>
<h2>Eligibility</h2>
<p>The contest is open to individuals, teams of up to 4, and organizations, aged 18 or older, in all countries except those under US sanctions.</p>
<p>Students and non-students are both welcome.</p>
<h2>Prizes</h2>
<ul><li>First place: $5,000 in cash</li><li>Second place: $2,000 in cash</li></ul>
<h2>Deadline</h2>
<p>Submissions are due December 20, 2026 at 5:00 PM PT.</p>
<h2>What to submit</h2>
<p>A public repository, a 3 minute demo video and a written description.</p>
</body></html>`;

export async function startMockSite(routes: Record<string, { status?: number; body: string; type?: string }>): Promise<RunningServer> {
  const requests: MockGeminiRequest[] = [];
  const server = createServer((req, res) => {
    const r = routes[req.url ?? '/'];
    requests.push({ model: req.url ?? '', body: null });
    if (!r) {
      res.writeHead(404).end('missing');
      return;
    }
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/html; charset=utf-8' }).end(r.body);
  });
  const baseUrl = await listen(server);
  return { baseUrl, requests, close: () => new Promise((r) => server.close(() => r())) };
}
