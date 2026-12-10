// Thin HTTP GET layer shared by the tools: SSRF guard, manual redirects, byte cap, timeout,
// and an explicit, clearly-labelled fault injector for demonstrating blocked pages.

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const SCOUT_USER_AGENT = 'RulesScout/0.1 (hackathon rules research agent)';
export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface HttpResponse {
  status: number;
  /** URL that was requested */
  url: string;
  /** URL after redirects */
  finalUrl: string;
  contentType: string;
  body: string;
  /** bytes actually read from the wire (capped at maxBytes) */
  rawBytes: number;
  bodyCapped: boolean;
  durationMs: number;
  /** true when the response was synthesised by the fault injector, NOT returned by the real server */
  faultInjected: boolean;
}

export type FetchFailureType = 'network' | 'timeout' | 'blocked_url' | 'invalid_url' | 'too_many_redirects';

export class FetchFailure extends Error {
  constructor(
    public readonly type: FetchFailureType,
    message: string,
  ) {
    super(message);
    this.name = 'FetchFailure';
  }
}

export type HttpGet = (url: string, opts?: HttpGetOptions) => Promise<HttpResponse>;

export interface HttpGetOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  /** test hook: allow loopback/private hosts (local mock servers) */
  allowPrivateHosts?: boolean;
  /** test hook */
  fetchImpl?: typeof fetch;
  /** test hook: replaces DNS resolution in the SSRF check */
  lookupImpl?: (host: string) => Promise<string[]>;
  /** host suffixes for which sub-pages (path != "/") get a synthetic 403. For demonstrations only. */
  injectBlock?: string[];
}

export function parseInjectBlock(value: string | undefined | null): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// ---- SSRF guard --------------------------------------------------------------------------------

function ipv4Private(ip: string): boolean {
  const p = ip.split('.').map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return ipv4Private(ip);
  if (v === 6) {
    const l = ip.toLowerCase();
    if (l === '::1' || l === '::') return true;
    if (l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe8') || l.startsWith('fe9') || l.startsWith('fea') || l.startsWith('feb')) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (mapped) return ipv4Private(mapped[1] as string);
    return false;
  }
  return false;
}

/** Throws FetchFailure('blocked_url') for non-http(s) URLs and for hosts that resolve to private/loopback addresses. */
export async function assertPublicUrl(raw: string, lookupImpl?: (host: string) => Promise<string[]>): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchFailure('invalid_url', `not a valid URL: ${raw.slice(0, 120)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new FetchFailure('blocked_url', `only http(s) URLs are allowed (got ${u.protocol})`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new FetchFailure('blocked_url', `host ${host} is not a public host`);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new FetchFailure('blocked_url', `address ${host} is private/loopback`);
    return u;
  }
  try {
    const addrs = lookupImpl ? await lookupImpl(host) : (await dnsLookup(host, { all: true })).map((a) => a.address);
    if (addrs.some(isPrivateAddress)) throw new FetchFailure('blocked_url', `host ${host} resolves to a private address`);
  } catch (e) {
    if (e instanceof FetchFailure) throw e;
    throw new FetchFailure('network', `DNS lookup failed for ${host}`);
  }
  return u;
}

// ---- fetch -------------------------------------------------------------------------------------

const FAKE_403_BODY =
  '<!DOCTYPE html><html><head><title>Access denied</title></head><body><h1>403 Forbidden</h1>' +
  '<p>[Rules Scout fault injection: this response was synthesised locally, the real server was not contacted.]</p></body></html>';

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: number; capped: boolean }> {
  if (!res.body) return { text: '', bytes: 0, capped: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let capped = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (bytes + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - bytes));
      bytes = maxBytes;
      capped = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    bytes += value.byteLength;
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(buf), bytes, capped };
}

export const httpGet: HttpGet = async (url, opts = {}) => {
  const started = performance.now();
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxBytes = opts.maxBytes ?? 3_000_000;
  const doFetch = opts.fetchImpl ?? fetch;
  let current = url;

  for (let hop = 0; hop <= 5; hop++) {
    const u = opts.allowPrivateHosts ? new URL(current) : await assertPublicUrl(current, opts.lookupImpl);

    const blockSuffixes = opts.injectBlock ?? [];
    const host = u.hostname.toLowerCase();
    if (blockSuffixes.some((s) => host === s || host.endsWith(`.${s}`)) && u.pathname !== '/' && u.pathname !== '') {
      return {
        status: 403,
        url,
        finalUrl: current,
        contentType: 'text/html',
        body: FAKE_403_BODY,
        rawBytes: Buffer.byteLength(FAKE_403_BODY),
        bodyCapped: false,
        durationMs: performance.now() - started,
        faultInjected: true,
      };
    }

    let res: Response;
    try {
      res = await doFetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': SCOUT_USER_AGENT, accept: 'text/html,application/json;q=0.9,*/*;q=0.5', ...opts.headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const err = e as Error;
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new FetchFailure('timeout', `request timed out after ${timeoutMs} ms`);
      throw new FetchFailure('network', `request failed: ${err?.message ?? String(e)}${(err as { cause?: { code?: string } })?.cause?.code ? ` (${(err as { cause?: { code?: string } }).cause?.code})` : ''}`);
    }

    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location') as string, current).toString();
      await res.body?.cancel().catch(() => undefined);
      continue;
    }

    let read: { text: string; bytes: number; capped: boolean };
    try {
      read = await readCapped(res, maxBytes);
    } catch (e) {
      throw new FetchFailure('network', `reading the response failed: ${(e as Error).message}`);
    }
    return {
      status: res.status,
      url,
      finalUrl: current,
      contentType: res.headers.get('content-type') ?? '',
      body: read.text,
      rawBytes: read.bytes,
      bodyCapped: read.capped,
      durationMs: performance.now() - started,
      faultInjected: false,
    };
  }
  throw new FetchFailure('too_many_redirects', 'more than 5 redirects');
};
