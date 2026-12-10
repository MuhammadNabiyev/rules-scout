// npm run scout -- <url> [--version v1|v2|v3] [options]
import { parseArgs } from 'node:util';
import * as Sentry from '@sentry/node';
import { createGeminiClient } from './agent/llm.ts';
import { runScout } from './agent/run.ts';
import { DEFAULT_PROFILE, getModelName, isVersion, MissingEnvError, requireEnv, type EntrantProfile } from './config.ts';
import { parseInjectBlock } from './http.ts';
import { renderReport } from './report.ts';
import { persistRun } from './runs.ts';

export const SCOUT_OPTIONS = {
  version: { type: 'string', default: 'v2' },
  country: { type: 'string' },
  team: { type: 'boolean', default: false },
  age: { type: 'string' },
  student: { type: 'boolean', default: false },
  model: { type: 'string' },
  conversation: { type: 'string' },
  'inject-block': { type: 'string' },
  'runs-dir': { type: 'string' },
  json: { type: 'boolean', default: false },
  'no-sentry': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const;

const USAGE = `Rules Scout: check a hackathon/challenge page for eligibility, prizes and deadline.

  npm run scout -- <url> [--version v1|v2|v3] [options]

Options
  --version v1|v2|v3     agent version (default v2)
  --country <name>       entrant country (default ${DEFAULT_PROFILE.country})
  --team                 entrant is a team (default: solo)
  --age <n>              entrant age (default ${DEFAULT_PROFILE.age})
  --student              entrant is a student (default: not a student)
  --model <name>         Gemini model (default: $GEMINI_MODEL or built-in default)
  --conversation <id>    Sentry conversation id (default: one per run)
  --inject-block <host>  demo only: synthetic 403 for sub-pages of <host>, e.g. devpost.com
  --runs-dir <dir>       where run summaries are written (default ./runs)
  --json                 print the run summary JSON instead of the report
  --no-sentry            run without SENTRY_DSN (nothing is sent to Sentry)

Environment: GEMINI_API_KEY (required), SENTRY_DSN (required unless --no-sentry),
GEMINI_MODEL, SENTRY_ORG (for trace links), SCOUT_INJECT_BLOCK, GEMINI_BASE_URL (tests).`;

export function profileFromArgs(v: { country?: string | undefined; team?: boolean | undefined; age?: string | undefined; student?: boolean | undefined }): EntrantProfile {
  const age = v.age ? Number(v.age) : DEFAULT_PROFILE.age;
  if (!Number.isFinite(age) || age < 1 || age > 120) throw new Error(`invalid --age: ${v.age}`);
  return { country: v.country?.trim() || DEFAULT_PROFILE.country, solo: !v.team, age, student: Boolean(v.student) };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ options: SCOUT_OPTIONS, allowPositionals: true });
  if (values.help || positionals.length === 0) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }
  const url = positionals[0] as string;
  if (!isVersion(values.version)) {
    console.error(`--version must be v1, v2 or v3 (got "${values.version}")`);
    return 2;
  }
  try {
    new URL(url);
  } catch {
    console.error(`Not a valid URL: ${url}`);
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

  const profile = profileFromArgs(values);
  const llm = createGeminiClient({ apiKey: env.geminiApiKey, ...(process.env.GEMINI_BASE_URL ? { baseUrl: process.env.GEMINI_BASE_URL } : {}) });
  const injectBlock = parseInjectBlock(values['inject-block'] ?? process.env.SCOUT_INJECT_BLOCK);

  let code = 0;
  try {
    const summary = await runScout({
      url,
      version: values.version,
      model: values.model ?? getModelName(),
      llm,
      profile,
      injectBlock,
      ...(values.conversation ? { conversationId: values.conversation } : {}),
    });
    const file = await persistRun(summary, values['runs-dir']);
    if (values.json) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(renderReport(summary));
      console.log(`Saved: ${file}`);
    }
    if (summary.outcome !== 'verdict') code = 1;
  } catch (e) {
    Sentry.captureException(e);
    console.error(`Rules Scout failed: ${(e as Error).message}`);
    code = 1;
  } finally {
    await Sentry.flush(10_000);
  }
  return code;
}

// run only when executed directly (not when imported by tests)
if (process.argv[1] && /cli\.ts$/.test(process.argv[1].replace(/\\/g, '/'))) {
  main().then((c) => process.exit(c));
}
