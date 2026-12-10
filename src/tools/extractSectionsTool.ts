import { z } from 'zod';
import { extractAcross, extractSections, type PageText } from '../sections.ts';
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

// ------------------------------------------------------------------------------------------------
// v3: several pages and many keywords in one call; returns a digest for the history

const ArgsV3 = z.object({
  page_ids: z.union([z.array(z.string()), z.string()]).optional(),
  page_id: z.string().optional(),
  keywords: z.union([z.array(z.string()), z.string()]),
});

/** one budget for all pages of one call (v2: 6,000 for its single page) */
const TOTAL_CHARS_V3 = 8000;

export async function extractSectionsV3Exec(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const parsed = ArgsV3.safeParse(args);
  if (!parsed.success) {
    return { ok: false, errorType: 'invalid_arguments', output: { error: { type: 'invalid_arguments', message: 'extract_sections needs "keywords" (array of strings) and optionally "page_ids" (array; default: every cached page).' } } };
  }
  const keywords = Array.isArray(parsed.data.keywords) ? parsed.data.keywords : parsed.data.keywords.split(',');
  const idList = [
    ...(Array.isArray(parsed.data.page_ids) ? parsed.data.page_ids : parsed.data.page_ids ? parsed.data.page_ids.split(/[\s,]+/) : []),
    ...(parsed.data.page_id ? [parsed.data.page_id] : []),
  ]
    .map((s) => s.trim())
    .filter(Boolean);
  const ids = [...new Set(idList.length ? idList : ctx.pages.ids())];
  if (ids.length === 0) {
    return { ok: false, errorType: 'no_pages', output: { error: { type: 'no_pages', message: 'No page is cached yet. Call fetch_pages first.' } } };
  }

  const known: PageText[] = [];
  const errors: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const page = ctx.pages.get(id);
    if (page) known.push({ id: page.id, text: page.text });
    else errors.push({ page_id: id, type: 'unknown_page_id', known_page_ids: ctx.pages.ids() });
  }
  if (known.length === 0) {
    return { ok: false, errorType: 'unknown_page_id', output: { error: { type: 'unknown_page_id', message: 'None of the page_ids is cached.', errors } } };
  }
  const across = extractAcross(known, keywords, { maxChars: TOTAL_CHARS_V3 });
  const results = across.pages.map((p) => {
    const page = ctx.pages.get(p.id)!;
    const { id: _id, ...rest } = p;
    return { page_id: p.id, source_url: page.url, title: page.title, ...rest };
  });
  const empty = results.every((r) => r.sections.length === 0);
  return {
    ok: true,
    ...(errors.length ? { batch: { size: ids.length, failed: errors.length, errorTypes: errors.map((x) => String(x.type)) } } : {}),
    output: {
      results,
      ...(errors.length ? { errors } : {}),
      ...(empty ? { hint: 'No keyword matched on any page. Try synonyms or fetch the rules page linked in relevant_links.' } : {}),
    },
    digest: {
      digest: true,
      note: 'earlier extract_sections result, reduced to its key lines (heading / next line, quotable verbatim); call extract_sections again for more context',
      results: across.digest.map((d) => ({ page_id: d.page_id, source_url: ctx.pages.get(d.page_id)?.url, hit_lines: d.lines })),
    },
  };
}

export const extractSectionsToolV3: Tool = {
  name: 'extract_sections',
  description:
    'Return only the paragraphs around keyword hits from pages cached by fetch_pages. Accepts SEVERAL page_ids (default: all cached pages) and MANY keywords in ONE call. ' +
    'In the same turn as fetch_pages it runs after the fetches finished, so it also covers the new pages. Call it once per round with every topic you need: eligib, country, resident, student, team, individual, prize, cash, deadline, timezone, submission, requirements, rules.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      page_ids: { type: 'array', items: { type: 'string' }, description: 'page_ids returned by fetch_pages. Omit for all cached pages.' },
      keywords: { type: 'array', items: { type: 'string' }, description: 'Words or short phrases, case-insensitive substring match' },
    },
    required: ['keywords'],
  },
  execute: extractSectionsV3Exec,
};
