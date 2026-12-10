// Offline-ish re-check of the claims a v3 run forced to "unverified": replays the run's own fetch_pages / devpost_listing
// calls against the live sites (the run files do not store page text), then asks the exact and the formatting-tolerant
// matcher about each claimed quote. Network only for pages the run itself fetched; no model calls.
//   npx tsx scripts/recheck-rejected.ts runs/20261210-0735*-v3.json
import { readFileSync } from 'node:fs';
import { FetchPolicy, PageStore, toolsFor, type ToolContext } from '../src/tools/index.ts';
import { httpGet } from '../src/http.ts';
import { checkEvidence } from '../src/verdict.ts';

interface Rec {
  url: string;
  version: string;
  tool_calls: Array<{ name: string; args: Record<string, unknown> }>;
  verdict: { validation: { forced_unverified: string[] } } | null;
}

let rejected = 0;
let passNow = 0;
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, 'utf8')) as Rec;
  if (run.version !== 'v3' || !run.verdict || run.verdict.validation.forced_unverified.length === 0) continue;
  const ctx: ToolContext = { version: 'v3', pages: new PageStore(), policy: new FetchPolicy(), http: httpGet, injectBlock: [], state: { rawVerdict: null, invalidFinishCount: 0 } };
  const tools = new Map(toolsFor('v3').map((t) => [t.name, t]));
  for (const c of run.tool_calls) {
    if (c.name === 'fetch_pages' || c.name === 'devpost_listing') await tools.get(c.name)!.execute(c.args, ctx);
  }
  const finish = run.tool_calls.find((c) => c.name === 'finish')!.args as Record<string, any>;
  const corpus = ctx.pages.corpus();
  console.log(`\n${file.split('/').pop()}  ${run.url}  pages=${ctx.pages.ids().length}`);
  for (const path of run.verdict.validation.forced_unverified) {
    const m = /^red_flags\[(\d+)\]$/.exec(path);
    const node = m ? finish.red_flags[Number(m[1])] : finish[path];
    const q = node?.evidence_quote as string | undefined;
    const strict = checkEvidence(q, node?.source_url, corpus);
    const tol = checkEvidence(q, node?.source_url, corpus, { tolerant: true });
    rejected++;
    if (tol.ok) passNow++;
    console.log(`  ${path.padEnd(14)} strict=${strict.ok ? 'pass' : 'FAIL'} tolerant=${tol.ok ? 'pass' : 'FAIL'}  ${JSON.stringify(q)?.slice(0, 110)}`);
  }
}
console.log(`\nforced-unverified claims: ${rejected}; pass the formatting-tolerant matcher: ${passNow}`);
