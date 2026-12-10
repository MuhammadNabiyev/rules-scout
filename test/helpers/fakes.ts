import type { Content } from '@google/genai';
import { LlmError, type LlmCall, type LlmClient, type LlmResult } from '../../src/agent/llm.ts';
import type { HttpGet, HttpResponse } from '../../src/http.ts';
import { FetchPolicy, PageStore, type ToolContext } from '../../src/tools/index.ts';
import type { Version } from '../../src/config.ts';

export function httpRes(over: Partial<HttpResponse> = {}): HttpResponse {
  const body = over.body ?? '<html></html>';
  return {
    status: 200,
    url: 'https://example.com/',
    finalUrl: over.url ?? 'https://example.com/',
    contentType: 'text/html; charset=utf-8',
    body,
    rawBytes: Buffer.byteLength(body),
    bodyCapped: false,
    durationMs: 1,
    faultInjected: false,
    ...over,
  };
}

/** HTTP stub: routes by URL, counts every call. */
export function fakeHttp(routes: Record<string, Partial<HttpResponse> | (() => Partial<HttpResponse>) | Error>): HttpGet & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (!r) return httpRes({ url, status: 404, body: 'not found' });
    const part = typeof r === 'function' ? r() : r;
    return httpRes({ url, finalUrl: url, ...part });
  }) as HttpGet & { calls: string[] };
  fn.calls = calls;
  return fn;
}

export function makeCtx(version: Version, http: HttpGet, injectBlock: string[] = []): ToolContext {
  return { version, pages: new PageStore(), policy: new FetchPolicy(), http, injectBlock, state: { rawVerdict: null, invalidFinishCount: 0 } };
}

export type ScriptStep = { call: Array<{ name: string; args: Record<string, unknown> }>; usage?: { in: number; out: number; thoughts?: number } } | { error: LlmError };

/** LlmClient that replays a script and records every request it received. */
export function scriptedLlm(script: ScriptStep[]): LlmClient & { requests: LlmCall[] } {
  const requests: LlmCall[] = [];
  let i = 0;
  return {
    requests,
    async generate(call) {
      requests.push({ ...call, contents: structuredClone(call.contents) }); // snapshot: the loop keeps mutating the array
      const step = script[Math.min(i++, script.length - 1)] as ScriptStep;
      if ('error' in step) throw step.error;
      const content: Content = { role: 'model', parts: step.call.map((c) => ({ functionCall: { name: c.name, args: c.args } })) };
      const u = step.usage ?? { in: 100, out: 10 };
      const res: LlmResult = {
        content,
        functionCalls: step.call.map((c) => ({ name: c.name, args: c.args })),
        text: '',
        finishReason: 'STOP',
        usage: { promptTokens: u.in, candidateTokens: u.out, thinkingTokens: u.thoughts ?? 0, cachedTokens: 0, totalTokens: u.in + u.out + (u.thoughts ?? 0) },
        responseId: `r${i}`,
        modelVersion: 'gemini-3.5-flash',
      };
      return res;
    },
  };
}

export const NO_SLEEP = async () => undefined;
