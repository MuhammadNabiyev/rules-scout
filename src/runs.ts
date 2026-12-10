import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunSummary } from './agent/run.ts';

/** override with SCOUT_RUNS_DIR (used by the e2e scripts so mock runs never land in ./runs) */
export const DEFAULT_RUNS_DIR = process.env.SCOUT_RUNS_DIR || 'runs';

function stamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-${p(d.getUTCMilliseconds(), 3)}`;
}

/** runs/<timestamp>-<version>.json */
export async function persistRun(summary: RunSummary, dir = DEFAULT_RUNS_DIR): Promise<string> {
  await mkdir(dir, { recursive: true });
  const base = `${stamp(new Date(summary.started_at))}-${summary.version}`;
  let path = join(dir, `${base}.json`);
  for (let i = 2; ; i++) {
    try {
      await writeFile(path, JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      path = join(dir, `${base}-${i}.json`);
    }
  }
}

export async function loadRuns(dir = DEFAULT_RUNS_DIR): Promise<Array<RunSummary & { file: string }>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<RunSummary & { file: string }> = [];
  for (const n of names.filter((f) => f.endsWith('.json') && !f.startsWith('eval-')).sort()) {
    try {
      const j = JSON.parse(await readFile(join(dir, n), 'utf8')) as RunSummary;
      if (j.schema === 'rules-scout.run/1') out.push({ ...j, file: n });
    } catch {
      /* skip unreadable files */
    }
  }
  const seq = (f: string) => Number(/-v[12]-(\d+)\.json$/.exec(f)?.[1] ?? 1);
  return out.sort((a, b) => a.started_at.localeCompare(b.started_at) || seq(a.file) - seq(b.file));
}
