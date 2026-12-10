// Gemini client wrapper. The agent loop only depends on the LlmClient interface so tests can swap it.

import { ApiError, FunctionCallingConfigMode, GoogleGenAI, type Content, type GenerateContentResponse } from '@google/genai';
import * as Sentry from '@sentry/node';

export interface FunctionDecl {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface LlmCall {
  model: string;
  contents: Content[];
  systemInstruction: string;
  tools: FunctionDecl[];
  maxOutputTokens?: number;
  /** restrict the model to these functions for this call (used to force `finish` on the last step) */
  allowedFunctionNames?: string[];
}

export interface LlmFunctionCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmUsage {
  promptTokens: number;
  candidateTokens: number;
  thinkingTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface LlmResult {
  /** the model turn, to be appended to the history as-is (keeps thought signatures) */
  content: Content | null;
  functionCalls: LlmFunctionCall[];
  text: string;
  finishReason: string | null;
  usage: LlmUsage;
  responseId: string | null;
  modelVersion: string | null;
}

export interface LlmClient {
  generate(call: LlmCall): Promise<LlmResult>;
}

export interface LlmErrorExtra {
  /** API status string, e.g. RESOURCE_EXHAUSTED, UNAVAILABLE, or NETWORK_ERROR for transport failures */
  code?: string | null;
  /** quota that was exceeded (QuotaFailure.violations[].quotaMetric), e.g. ...generate_content_free_tier_requests */
  quotaMetric?: string | null;
  quotaId?: string | null;
  /** the human readable part of the API error message */
  detail?: string | null;
}

export class LlmError extends Error {
  readonly code: string | null;
  readonly quotaMetric: string | null;
  readonly quotaId: string | null;
  readonly detail: string | null;
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryDelayMs: number | null,
    extra: LlmErrorExtra = {},
  ) {
    super(message);
    this.name = 'LlmError';
    this.code = extra.code ?? null;
    this.quotaMetric = extra.quotaMetric ?? null;
    this.quotaId = extra.quotaId ?? null;
    this.detail = extra.detail ?? null;
  }
}

export function toLlmResult(resp: GenerateContentResponse): LlmResult {
  const cand = resp.candidates?.[0];
  const parts = cand?.content?.parts ?? [];
  const functionCalls: LlmFunctionCall[] = [];
  let text = '';
  for (const p of parts) {
    if (p.functionCall?.name) {
      functionCalls.push({ ...(p.functionCall.id ? { id: p.functionCall.id } : {}), name: p.functionCall.name, args: (p.functionCall.args ?? {}) as Record<string, unknown> });
    } else if (typeof p.text === 'string' && !p.thought) {
      text += p.text;
    }
  }
  const u = resp.usageMetadata;
  return {
    content: cand?.content ?? null,
    functionCalls,
    text,
    finishReason: cand?.finishReason ? String(cand.finishReason) : null,
    usage: {
      promptTokens: (u?.promptTokenCount ?? 0) + (u?.toolUsePromptTokenCount ?? 0),
      candidateTokens: u?.candidatesTokenCount ?? 0,
      thinkingTokens: u?.thoughtsTokenCount ?? 0,
      cachedTokens: u?.cachedContentTokenCount ?? 0,
      totalTokens: u?.totalTokenCount ?? 0,
    },
    responseId: resp.responseId ?? null,
    modelVersion: resp.modelVersion ?? null,
  };
}

export interface ParsedApiError {
  code: string | null;
  detail: string | null;
  retryDelayMs: number | null;
  quotaMetric: string | null;
  quotaId: string | null;
}

/**
 * @google/genai throws ApiError whose message is JSON.stringify of the response body:
 * {"error":{"code":429,"message":"...","status":"RESOURCE_EXHAUSTED","details":[{"@type":".../google.rpc.RetryInfo","retryDelay":"28s"},
 *  {"@type":".../google.rpc.QuotaFailure","violations":[{"quotaMetric":"...","quotaId":"..."}]}]}}
 * This pulls out what is needed to say WHY a call was retried.
 */
export function parseApiError(message: string): ParsedApiError {
  const out: ParsedApiError = { code: null, detail: null, retryDelayMs: parseRetryDelayMs(message), quotaMetric: null, quotaId: null };
  try {
    const body = JSON.parse(message) as { error?: { message?: string; status?: string; details?: Array<Record<string, any>> } };
    const err = body.error;
    if (err) {
      out.code = typeof err.status === 'string' ? err.status : null;
      out.detail = typeof err.message === 'string' ? err.message : null;
      for (const d of err.details ?? []) {
        const type = String(d['@type'] ?? '');
        if (type.endsWith('RetryInfo') && typeof d.retryDelay === 'string') {
          const m = /^(\d+(?:\.\d+)?)s$/.exec(d.retryDelay);
          if (m) out.retryDelayMs = Math.ceil(parseFloat(m[1] as string) * 1000);
        }
        if (type.endsWith('QuotaFailure') && Array.isArray(d.violations) && d.violations[0]) {
          out.quotaMetric = typeof d.violations[0].quotaMetric === 'string' ? d.violations[0].quotaMetric : null;
          out.quotaId = typeof d.violations[0].quotaId === 'string' ? d.violations[0].quotaId : null;
        }
      }
    }
  } catch {
    /* not JSON: keep the regex-derived delay only */
  }
  return out;
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
  return (e instanceof TypeError && /fetch failed/i.test(e.message)) || (code !== undefined && NETWORK_CODES.has(code));
}

/** Prefer the structured RetryInfo ("retryDelay": "4s"); fall back to "Please retry in 3.5s" in the message text. */
export function parseRetryDelayMs(message: string): number | null {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(message) ?? /retry in\s+(\d+(?:\.\d+)?)\s*s/i.exec(message);
  return m ? Math.ceil(parseFloat(m[1] as string) * 1000) : null;
}

export interface GeminiClientOptions {
  apiKey: string;
  /** point the SDK at another server (the local mock in tests) */
  baseUrl?: string;
  /**
   * Wrap the client with Sentry.instrumentGoogleGenAIClient. Only for processes that cannot preload
   * the runtime hook (tests). The CLI/web path relies on googleGenAIIntegration + `--import`.
   */
  manualSentryWrap?: boolean;
}

export function createGeminiClient(opts: GeminiClientOptions): LlmClient {
  const raw = new GoogleGenAI({ apiKey: opts.apiKey, ...(opts.baseUrl ? { httpOptions: { baseUrl: opts.baseUrl } } : {}) });
  const ai = opts.manualSentryWrap ? Sentry.instrumentGoogleGenAIClient(raw, { recordInputs: true, recordOutputs: true }) : raw;
  return {
    async generate(call) {
      try {
        const resp = await ai.models.generateContent({
          model: call.model,
          contents: call.contents,
          config: {
            systemInstruction: call.systemInstruction,
            tools: [{ functionDeclarations: call.tools }],
            toolConfig: {
              functionCallingConfig: {
                mode: FunctionCallingConfigMode.ANY,
                ...(call.allowedFunctionNames ? { allowedFunctionNames: call.allowedFunctionNames } : {}),
              },
            },
            automaticFunctionCalling: { disable: true },
            ...(call.maxOutputTokens ? { maxOutputTokens: call.maxOutputTokens } : {}),
          },
        });
        return toLlmResult(resp);
      } catch (e) {
        if (e instanceof ApiError) {
          const p = parseApiError(e.message);
          throw new LlmError(e.message, e.status, p.retryDelayMs, { code: p.code, quotaMetric: p.quotaMetric, quotaId: p.quotaId, detail: p.detail });
        }
        if (isNetworkError(e)) throw new LlmError((e as Error).message, null, null, { code: 'NETWORK_ERROR' });
        throw e;
      }
    },
  };
}
