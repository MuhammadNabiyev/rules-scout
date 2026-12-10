import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startMockGemini } from './helpers/servers.ts';

const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const root = resolve(import.meta.dirname, '..');
const FREE = 'generativelanguage.googleapis.com/generate_content_free_tier_requests';

function runEval(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((res) => {
    execFile(process.execPath, [tsxCli, 'src/eval/run.ts', ...args], { cwd: root, env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) => {
      res({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` });
    });
  });
}

describe('npm run eval stops the whole batch on quota_exhausted', () => {
  it('stops after the first case, prints what finished and what did not, exits 3, saves the stop in the eval file', async () => {
    const gemini = await startMockGemini(() => ({
      status: 429,
      json: { error: { code: 429, message: 'You exceeded your current quota', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: FREE }] }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3780s' }] } },
    }));
    try {
      const dir = await mkdtemp(join(tmpdir(), 'scout-evalq-'));
      const cases = ['one', 'two', 'three'].map((id) => ({ id, url: `https://${id}.example/`, label: id, verified: false, expected: null }));
      await writeFile(join(dir, 'cases.json'), JSON.stringify({ cases }));
      const { code, out } = await runEval(['--version', 'v3', '--model', 'gemini-test-model', '--no-sentry', '--runs-dir', dir, '--cases-file', join(dir, 'cases.json')], { GEMINI_API_KEY: 'mock', GEMINI_BASE_URL: gemini.baseUrl });
      expect(code).toBe(3);
      expect(out).toContain('model gemini-test-model');
      expect(out).toContain('STOPPED: the Gemini quota is exhausted (RESOURCE_EXHAUSTED on ' + FREE);
      expect(out).toContain('Not completed: one, two, three');
      expect(out).not.toContain('[2/3]');
      expect(gemini.requests).toHaveLength(1); // no blind retries, no second case
      const files = await readdir(dir);
      const evalFile = JSON.parse(await readFile(join(dir, files.find((f) => f.startsWith('eval-'))!), 'utf8'));
      expect(evalFile.stopped).toMatchObject({ case_id: 'one', not_run: ['two', 'three'] });
      expect(evalFile.model).toBe('gemini-test-model');
      expect(evalFile.rows).toHaveLength(1);
      expect(evalFile.rows[0].outcome).toBe('quota_exhausted');
    } finally {
      await gemini.close();
    }
  }, 90_000);
});
