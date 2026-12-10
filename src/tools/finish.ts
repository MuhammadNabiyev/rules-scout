import { coerceLoose, finishJsonSchema, RawVerdictSchema } from '../verdict.ts';
import type { Tool, ToolContext, ToolOutcome } from './types.ts';

export const MAX_INVALID_FINISH = 2;

/** v1: whatever the model sends is accepted, missing/invalid parts become "unknown". */
export async function finishV1(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  ctx.state.rawVerdict = coerceLoose(args);
  return { ok: true, output: { status: 'accepted' } };
}

/** v2: strict zod validation. Invalid payloads are bounced back to the model with the issues listed. */
export async function finishV2(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const r = RawVerdictSchema.safeParse(args);
  if (!r.success) {
    ctx.state.invalidFinishCount += 1;
    const issues = r.error.issues.slice(0, 6).map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
    return {
      ok: false,
      errorType: 'invalid_verdict',
      output: { error: { type: 'invalid_verdict', message: 'The verdict does not match the schema. Fix these and call finish again.', issues } },
    };
  }
  ctx.state.rawVerdict = r.data;
  return { ok: true, output: { status: 'accepted' } };
}

export const finishToolV1: Tool = {
  name: 'finish',
  description: 'Submit the final verdict. Call this when you have the answer.',
  parametersJsonSchema: finishJsonSchema(false),
  execute: finishV1,
};

export const finishToolV2: Tool = {
  name: 'finish',
  description:
    'Submit the final structured verdict. Every claim whose value is not "unknown" must carry a short verbatim evidence_quote copied from a fetched page and the source_url of that page; claims without verifiable evidence are downgraded to "unverified".',
  parametersJsonSchema: finishJsonSchema(true),
  execute: finishV2,
};
