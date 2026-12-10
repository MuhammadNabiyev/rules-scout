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

// ------------------------------------------------------------------------------------------------
// v3: several pages and many keywords in one call; returns a digest for the history

const ArgsV3 = z.object({
  page_ids: z.union([z.array(z.string()), z.string()]).optional(),
  page_id: z.string().optional(),
  keywords: z.union([z.array(z.string()), z.string()]),
});

const TOTAL_CHARS_V3 = 7000;
const DIGEST_LINES_PER_PAGE = 6;
const DIGEST_LINE_CHARS = 220;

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

  const perPage = Math.max(2000, Math.floor(TOTAL_CHARS_V3 / ids.length));
  const results: Array<Record<string, unknown>> = [];
  const digestPages: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  for (const id of ids) {
    const page = ctx.pages.get(id);
    if (!page) {
      errors.push({ page_id: id, type: 'unknown_page_id', known_page_ids: ctx.pages.ids() });
      continue;
    }
    const { hit_lines, ...res } = extractSections(page.text, keywords, { maxChars: perPage, includeHitLines: true });
    results.push({ page_id: page.id, source_url: page.url, title: page.title, ...res });
    // digest: the lines that carry the keywords (most keywords first), cut at 220 chars; quotable verbatim
    const ranked = [...(hit_lines ?? [])].sort((a, b) => b.matched.length - a.matched.length || a.line_no - b.line_no).slice(0, DIGEST_LINES_PER_PAGE);
    ranked.sort((a, b) => a.line_no - b.line_no);
    digestPages.push({ page_id: page.id, source_url: page.url, hit_lines: ranked.map((h) => h.text.slice(0, DIGEST_LINE_CHARS)) });
  }
  if (results.length === 0) {
    return { ok: false, errorType: 'unknown_page_id', output: { error: { type: 'unknown_page_id', message: 'None of the page_ids is cached.', errors } } };
  }
  const empty = results.every((r) => (r.sections as unknown[]).length === 0);
  return {
    ok: true,
    ...(errors.length ? { batch: { size: ids.length, failed: errors.length, errorTypes: errors.map((e) => String(e.type)) } } : {}),
    output: {
      results,
      ...(errors.length ? { errors } : {}),
      ...(empty ? { hint: 'No keyword matched on any page. Try synonyms or fetch the rules page linked in relevant_links.' } : {}),
    },
    digest: {
      digest: true,
      note: 'earlier extract_sections result, reduced to the matching lines (quote from them verbatim, or call extract_sections again for more context)',
      results: digestPages,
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
