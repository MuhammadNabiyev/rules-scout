import { execFile } from 'node:child_process';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { RunSummary } from '../src/agent/run.ts';
import { loadRuns, persistRun } from '../src/runs.ts';

const exec = promisify(execFile);
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');

const fakeRun = (over: Partial<RunSummary> = {}): RunSummary => ({ schema: 'rules-scout.run/1', run_id: 'r1', started_at: '2026-12-10T10:11:12.345Z', version: 'v2', ...over }) as RunSummary;

describe('run summaries on disk', () => {
  it('writes runs/<timestamp>-<version>.json without overwriting, and loadRuns skips eval files and junk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'scout-runs-'));
    const a = await persistRun(fakeRun(), dir);
    const b = await persistRun(fakeRun({ run_id: 'r2' }), dir);
    expect(a.replace(/\\/g, '/')).toMatch(/20261210-101112-345-v2\.json$/);
    expect(b).not.toBe(a);
    await writeFile(join(dir, 'eval-2026-v2.json'), '{"schema":"rules-scout.eval/1"}');
    await writeFile(join(dir, 'junk.json'), 'not json');
    expect((await readdir(dir)).length).toBe(4);
    const runs = await loadRuns(dir);
    expect(runs.map((r) => r.run_id)).toEqual(['r1', 'r2']);
    expect(await loadRuns(join(dir, 'missing'))).toEqual([]);
  });
});

describe('CLI without secrets', () => {
  const cleanEnv = { ...process.env, GEMINI_API_KEY: '', SENTRY_DSN: '' };
  const run = (args: string[]) => exec(process.execPath, [tsxCli, 'src/cli.ts', ...args], { env: cleanEnv, cwd: join(import.meta.dirname, '..') }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }),
  );

  it('fails with a clear message naming the missing variables (exit 2)', async () => {
    const r = await run(['https://dev.to/challenges/sentry-2026-12-02', '--version', 'v2']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/GEMINI_API_KEY/);
    expect(r.stderr).toMatch(/SENTRY_DSN/);
  });

  it('still needs the Gemini key with --no-sentry, but then not the DSN', async () => {
    const r = await run(['https://dev.to/challenges/sentry-2026-12-02', '--no-sentry']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/GEMINI_API_KEY/);
    expect(r.stderr.split('\n')[0]).toBe('Missing required environment variable(s): GEMINI_API_KEY.');
  });

  it('rejects bad input before touching the environment', async () => {
    expect((await run(['not a url'])).code).toBe(2);
    expect((await run(['https://x.example', '--version', 'v9'])).code).toBe(2);
    const help = await run(['--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/npm run scout/);
  });
});
