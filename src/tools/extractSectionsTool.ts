import { z } from 'zod';
import { extractSections } from '../sections.ts';
import type { Tool, ToolContext, ToolOutcome } from './types.ts';

const Args = z.object({
  page_id: z.string().min(1),
  keywords: z.union([z.array(z.string()), z.string()]),
});

export async function extractSectionsExec(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = Args.safeParse(args);
  if (!parsed.success) {
    return { ok: false, errorType: 'invalid_arguments', output: { error: { type: 'invalid_arguments', message: 'extract_sections needs page_id (string) and keywords (array of strings).' } } };
  }
  const keywords = Array.isArray(parsed.data.keywords) ? parsed.data.keywords : parsed.data.keywords.split(',');
  const page = ctx.pages.get(parsed.data.page_id);
  if (!page) {
    return {
      ok: false,
      errorType: 'unknown_page_id',
      output: { error: { type: 'unknown_page_id', message: `No cached page "${parsed.data.page_id}".`, known_page_ids: ctx.pages.ids() } },
    };
  }
  const res = extractSections(page.text, keywords);
  return {
    ok: true,
    output: {
      page_id: page.id,
      source_url: page.url,
      title: page.title,
      ...res,
      ...(res.sections.length === 0 ? { hint: 'No keyword matched. Try other words (synonyms) or check the outline returned by fetch_page.', outline: page.outline.slice(0, 20) } : {}),
    },
  };
}

export const extractSectionsTool: Tool = {
  name: 'extract_sections',
  description:
    'Return only the paragraphs around keyword hits from a page cached by fetch_page. Case-insensitive substring match. ' +
    'Typical keywords: eligib, country, resident, student, team, individual, prize, cash, deadline, submission, timezone, requirements.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      page_id: { type: 'string', description: 'page_id returned by fetch_page' },
      keywords: { type: 'array', items: { type: 'string' }, description: 'Words or short phrases to look for' },
    },
    required: ['page_id', 'keywords'],
  },
  execute: extractSectionsExec,
};
