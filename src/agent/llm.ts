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

export class LlmError extends Error {
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly retryDelayMs: number | null,
  ) {
    super(message);
    this.name = 'LlmError';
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
        if (e instanceof ApiError) throw new LlmError(e.message, e.status, parseRetryDelayMs(e.message));
        throw e;
      }
    },
  };
}
