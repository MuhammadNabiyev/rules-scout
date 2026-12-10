// npm run eval -- --version v1|v2|v3 [--case <id>] [--model <name>] [--delay-ms 4000] [--inject-block devpost.com]
// Exit code: 0 all verdicts, 1 some case ended without a verdict, 2 bad usage, 3 stopped because the API quota is exhausted.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as Sentry from '@sentry/node';
import { createGeminiClient } from '../agent/llm.ts';
import { runScout, type RunSummary } from '../agent/run.ts';
import { DEFAULT_PROFILE, resolveModel, isVersion, MissingEnvError, requireEnv, type Version } from '../config.ts';
import { parseInjectBlock } from '../http.ts';
import { fmtDuration, fmtInt, fmtMs, fmtUsd } from '../report.ts';
import { DEFAULT_RUNS_DIR, persistRun } from '../runs.ts';
import { countResults, fieldStrip, FIELDS, scoreCase, type EvalCase, type FieldName, type FieldResult } from './score.ts';

export interface EvalRow {
  case_id: string;
  url: string;
  verified: boolean;
  run_file: string;
  trace_id: string | null;
  outcome: string;
  fields: Record<FieldName, FieldResult>;
  counts: { correct: number; unknown: number; wrong: number; graded: number };
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  cost_usd_estimate: number | null;
  tool_errors: number;
  tool_calls: number;
  steps: number;
}

export function rowFromRun(c: EvalCase, run: RunSummary, file: string): EvalRow {
  const fields = scoreCase(c.expected, run.verdict);
  return {
    case_id: c.id,
    url: c.url,
    verified: c.verified,
    run_file: file,
    trace_id: run.trace_id,
    outcome: run.outcome,
    fields,
    counts: countResults(fields),
    tokens_in: run.totals.tokens_in,
    tokens_out: run.totals.tokens_out,
    latency_ms: run.latency_ms,
    cost_usd_estimate: run.totals.cost_usd_estimate,
    tool_errors: run.totals.tool_errors,
    tool_calls: run.totals.tool_calls,
    steps: run.totals.steps,
  };
}

export function renderTable(rows: EvalRow[]): string {
  const head = ['case', 'outcome', 'ok', '??', 'XX', 'steps', 'tok in', 'tok out', 'latency', 'est. cost', 'tool err'];
  const body = rows.map((r) => [
    r.case_id,
    r.outcome,
    r.counts.graded ? String(r.counts.correct) : '-',
    r.counts.graded ? String(r.counts.unknown) : '-',
    r.counts.graded ? String(r.counts.wrong) : '-',
    String(r.steps),
    fmtInt(r.tokens_in),
    fmtInt(r.tokens_out),
    fmtMs(r.latency_ms),
    fmtUsd(r.cost_usd_estimate),
    `${r.tool_errors}/${r.tool_calls}`,
  ]);
  const sum = (f: (r: EvalRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const costs = rows.map((r) => r.cost_usd_estimate);
  const total = [
    'TOTAL',
    '',
    String(sum((r) => r.counts.correct)),
    String(sum((r) => r.counts.unknown)),
    String(sum((r) => r.counts.wrong)),
    String(sum((r) => r.steps)),
    fmtInt(sum((r) => r.tokens_in)),
    fmtInt(sum((r) => r.tokens_out)),
    fmtMs(sum((r) => r.latency_ms)),
    costs.some((c) => c === null) ? 'n/a' : fmtUsd(costs.reduce<number>((a, c) => a + (c ?? 0), 0)),
    `${sum((r) => r.tool_errors)}/${sum((r) => r.tool_calls)}`,
  ];
  const all = [head, ...body, total];
  const widths = head.map((_, i) => Math.max(...all.map((row) => (row[i] ?? '').length)));
  const line = (row: string[]) => row.map((c, i) => (i <= 1 ? c.padEnd(widths[i] as number) : c.padStart(widths[i] as number))).join('  ');
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const idw = Math.max(0, ...rows.map((x) => x.case_id.length));
  const strips = rows.map((r) => `  ${r.case_id.padEnd(idw)}  ${r.counts.graded ? fieldStrip(r.fields) : '(not graded: expected is null)'}`);
  return [line(head), sep, ...body.map(line), sep, line(total), '', 'Per field (ok = correct, ?? = unknown/unverified, XX = wrong, -- = not graded):', ...strips].join('\n');
}

/** A per-minute quota is worth waiting for between cases; a long or per-day one is not. */
export const QUOTA_WAIT_MAX_MS = 120_000;

/**
 * Eval runner only (never inside a run): when a case ends as quota_exhausted with a server delay of at most two minutes
 * and the quota is not a per-day one, how long to wait before running that case once more (the delay plus up to 10 % jitter).
 * null = do not wait, stop the batch.
 */
export function quotaWaitMs(quota: RunSummary['quota'], random: () => number = Math.random): number | null {
  if (!quota || quota.server_delay_ms === null || quota.server_delay_ms > QUOTA_WAIT_MAX_MS) return null;
  if (/PerDay/i.test(quota.id ?? '')) return null;
  return Math.round(quota.server_delay_ms + random() * quota.server_delay_ms * 0.1);
}

export interface EvalLoopDeps {
  cases: EvalCase[];
  model: string;
  /** runs one case once */
  runCase: (c: EvalCase) => Promise<RunSummary>;
  /** saves a run, returns its file */
  persist: (run: RunSummary) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  delayMs: number;
  log: (text: string) => void;
}

export interface EvalLoopResult {
  rows: EvalRow[];
  stopped: { case_id: string; not_run: string[]; quota: RunSummary['quota'] } | null;
  /** short per-minute quotas that were waited out, each followed by one re-run of the case */
  quota_waits: Array<{ case_id: string; waited_ms: number; quota_metric: string | null }>;
}

export async function evalLoop(d: EvalLoopDeps): Promise<EvalLoopResult> {
  const rows: EvalRow[] = [];
  const waits: EvalLoopResult['quota_waits'] = [];
  let stopped: EvalLoopResult['stopped'] = null;
  const total = d.cases.length;
  for (const [i, c] of d.cases.entries()) {
    d.log(`[${i + 1}/${total}] ${c.id} ...`);
    try {
      let run = await d.runCase(c);
      let file = await d.persist(run);
      d.log(`    ${run.outcome} in ${fmtMs(run.latency_ms)}`);
      const wait = run.outcome === 'quota_exhausted' ? quotaWaitMs(run.quota, d.random) : null;
      if (wait !== null) {
        // the failed attempt stays in runs/ as data, the case is run once more after the quota window has passed
        d.log(`    per-minute quota (${run.quota?.metric ?? 'unknown metric'}): waiting ${fmtDuration(wait)} (the server asked for ${fmtDuration(run.quota?.server_delay_ms ?? 0)} plus jitter), then re-running ${c.id} once`);
        waits.push({ case_id: c.id, waited_ms: wait, quota_metric: run.quota?.metric ?? null });
        await d.sleep(wait);
        run = await d.runCase(c);
        file = await d.persist(run);
        d.log(`    re-run: ${run.outcome} in ${fmtMs(run.latency_ms)}`);
      }
      rows.push(rowFromRun(c, run, file));
      if (run.outcome === 'quota_exhausted') {
        const notRun = d.cases.slice(i + 1).map((x) => x.id);
        stopped = { case_id: c.id, not_run: notRun, quota: run.quota };
        d.log('\n' + renderQuotaStop(run, rows.filter((r) => r.outcome === 'verdict').map((r) => r.case_id), [c.id, ...notRun], d.model));
        break;
      }
    } catch (e) {
      Sentry.captureException(e);
      d.log(`    crashed: ${(e as Error).message}`);
    }
    if (d.delayMs && i < total - 1) await d.sleep(d.delayMs);
  }
  return { rows, stopped, quota_waits: waits };
}

/** Printed when the batch is cut short by an exhausted API quota: what happened, what finished, what did not run. */
export function renderQuotaStop(run: Pick<RunSummary, 'quota' | 'error'>, finishedIds: string[], notRunIds: string[], model: string): string {
  const q = run.quota;
  const ask = q?.server_delay_ms != null ? `the server asked for a ${fmtDuration(q.server_delay_ms)} delay` : 'a per-day quota';
  return [
    `STOPPED: the Gemini quota is exhausted (${q?.code ?? '429'}${q?.metric ? ` on ${q.metric}` : ''}; ${ask}). Retrying cannot help, so the rest of the batch was skipped.`,
    `Finished: ${finishedIds.length ? finishedIds.join(', ') : '(none)'}`,
    `Not completed: ${notRunIds.length ? notRunIds.join(', ') : '(none)'}`,
    `Next: wait for the quota to reset, or use another model (--model <name>, now ${model}), then run the remaining cases with --case <id>.`,
  ].join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      version: { type: 'string', default: 'v2' },
      case: { type: 'string', multiple: true },
      model: { type: 'string' },
      'delay-ms': { type: 'string', default: '0' },
      'inject-block': { type: 'string' },
      'runs-dir': { type: 'string' },
      'cases-file': { type: 'string' },
      'no-sentry': { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  if (!isVersion(values.version)) {
    console.error(`--version must be v1, v2 or v3 (got "${values.version}")`);
    return 2;
  }
  let env;
  try {
    env = requireEnv({ sentry: !values['no-sentry'] });
  } catch (e) {
    if (e instanceof MissingEnvError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
  const casesFile = values['cases-file'] ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../eval/cases.json');
  const all = (JSON.parse(await readFile(casesFile, 'utf8')) as { cases: EvalCase[] }).cases;
  const selected = values.case?.length ? all.filter((c) => values.case?.includes(c.id)) : all;
  if (selected.length === 0) {
    console.error(`No matching cases. Known: ${all.map((c) => c.id).join(', ')}`);
    return 2;
  }

  const model = resolveModel(values.model);
  const runsDir = values['runs-dir'] ?? DEFAULT_RUNS_DIR;
  const llm = createGeminiClient({ apiKey: env.geminiApiKey, ...(process.env.GEMINI_BASE_URL ? { baseUrl: process.env.GEMINI_BASE_URL } : {}) });
  const injectBlock = parseInjectBlock(values['inject-block'] ?? process.env.SCOUT_INJECT_BLOCK);
  const delay = Number(values['delay-ms']) || 0;

  console.log(`Eval: ${selected.length} case(s), version ${values.version}, model ${model}${injectBlock.length ? `, FAULT INJECTION on ${injectBlock.join(',')}` : ''}\n`);
  const { rows, stopped, quota_waits } = await evalLoop({
    cases: selected,
    model,
    runCase: (c) => runScout({ url: c.url, version: values.version as Version, model, llm, profile: DEFAULT_PROFILE, injectBlock, userId: 'rules-scout-eval' }),
    persist: (run) => persistRun(run, runsDir),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: Math.random,
    delayMs: delay,
    log: (t) => console.log(t),
  });
  if (rows.length) console.log('\n' + renderTable(rows));

  const out = join(runsDir, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}-${values.version}.json`);
  await mkdir(runsDir, { recursive: true });
  await writeFile(out, JSON.stringify({ schema: 'rules-scout.eval/1', version: values.version, model, at: new Date().toISOString(), fault_injection: injectBlock, fields: FIELDS, stopped, quota_waits, rows }, null, 2) + '\n');
  console.log(`\nSaved: ${out}`);
  await Sentry.flush(15_000);
  if (stopped) return 3;
  return rows.some((r) => r.outcome !== 'verdict') ? 1 : 0;
}

// run only when executed directly (tests import rowFromRun / renderTable)
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('src/eval/run.ts')) {
  main().then((c) => process.exit(c));
}
