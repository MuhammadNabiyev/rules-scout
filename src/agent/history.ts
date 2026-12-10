// Conversation history with context pruning and a per-turn budget notice (v3).
//
// The agent keeps every tool turn twice: the full result and a digest. What is sent to the model each step is a
// *view*: the last `keepRecent` tool turns in full, older ones as digests. The verbatim page text never needs to
// stay in the history, because evidence is checked against the PageStore, not against the prompt.

import type { Content } from '@google/genai';

export interface Turn {
  full: Content;
  /** present on tool-result turns */
  digest?: Content;
}

export interface BudgetInfo {
  maxSteps: number;
  /** 1-based number of the model call about to be made */
  step: number;
  /** the number of calls the agent should aim to finish in */
  aim: number;
}

export function budgetNotice(b: BudgetInfo): Record<string, unknown> {
  const used = b.step - 1;
  const remaining = b.maxSteps - used;
  let instruction: string;
  if (remaining <= 1) instruction = 'This is your LAST model call. Call finish now with what you have; use "unknown" for anything unverified.';
  else if (remaining <= 2) instruction = 'Call finish now unless a critical fact is still missing.';
  else if (b.step >= b.aim) instruction = `You are at or past the target of ${b.aim} calls. Call finish now unless a critical fact is missing.`;
  else instruction = `Do everything still needed in ONE round (all fetches and extractions in this turn), then call finish. Target: finish by call ${b.aim}.`;
  return { model_calls_used: used, model_calls_remaining: remaining, model_calls_max: b.maxSteps, target_finish_by_call: b.aim, instruction };
}

/** Fallback digest for tools that do not provide one: small outputs stay as they are, big ones become a preview. */
export function genericDigest(output: unknown, limit = 600): unknown {
  const s = JSON.stringify(output) ?? '';
  if (s.length <= limit) return output;
  return { digest: true, note: 'large tool output replaced after use', preview: s.slice(0, 400) };
}

export interface ViewOptions {
  prune: boolean;
  /** how many of the most recent tool-result turns stay in full */
  keepRecent: number;
  budget?: BudgetInfo | undefined;
}

export function buildView(turns: Turn[], opts: ViewOptions): { contents: Content[]; digestedTurns: number } {
  const toolIdx = turns.flatMap((t, i) => (t.digest ? [i] : []));
  const full = new Set(opts.prune ? toolIdx.slice(Math.max(0, toolIdx.length - opts.keepRecent)) : toolIdx);
  let digested = 0;
  const contents: Content[] = turns.map((t, i) => {
    if (t.digest && !full.has(i)) {
      digested++;
      return t.digest;
    }
    return t.full;
  });

  if (opts.budget && turns.length > 0) {
    const lastIdx = turns.length - 1;
    const last = turns[lastIdx] as Turn;
    if (last.digest) {
      const copy = structuredClone(contents[lastIdx] as Content);
      const parts = copy.parts ?? [];
      const target = [...parts].reverse().find((p) => p.functionResponse);
      if (target?.functionResponse) {
        target.functionResponse.response = { ...(target.functionResponse.response ?? {}), budget: budgetNotice(opts.budget) };
        contents[lastIdx] = copy;
      }
    }
  }
  return { contents, digestedTurns: digested };
}

export function contextChars(contents: Content[]): number {
  return JSON.stringify(contents).length;
}
