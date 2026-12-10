// Central configuration: env parsing, defaults, entrant profile.

export type Version = 'v1' | 'v2' | 'v3';
export const VERSIONS: readonly Version[] = ['v1', 'v2', 'v3'];

/** Default model. Override with GEMINI_MODEL. */
export const DEFAULT_MODEL = 'gemini-3.5-flash';

export const APP_NAME = 'rules-scout';
export const APP_VERSION = '0.1.0';

export interface EntrantProfile {
  country: string;
  solo: boolean;
  age: number;
  student: boolean;
}

export const DEFAULT_PROFILE: EntrantProfile = {
  country: 'Azerbaijan',
  solo: true,
  age: 18,
  student: false,
};

export function isVersion(v: unknown): v is Version {
  return v === 'v1' || v === 'v2' || v === 'v3';
}

export function agentName(version: Version): string {
  return `Rules Scout ${version}`;
}

export function getModelName(env: NodeJS.ProcessEnv = process.env): string {
  return env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
}

/** --model wins over GEMINI_MODEL, which wins over the built-in default (used by scout and eval) */
export function resolveModel(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return flag?.trim() || getModelName(env);
}

export class MissingEnvError extends Error {
  constructor(public readonly missing: string[]) {
    super(
      `Missing required environment variable(s): ${missing.join(', ')}.\n` +
        `Rules Scout reads configuration only from the environment (no .env loading).\n` +
        `  GEMINI_API_KEY  Google AI Studio key for the Gemini API\n` +
        `  SENTRY_DSN      DSN of the Sentry project that receives the traces\n` +
        `  (optional) GEMINI_MODEL, SENTRY_ORG (for trace links), SENTRY_DEBUG=1\n` +
        `Run it through your secrets wrapper, or pass --no-sentry to run without tracing.`,
    );
    this.name = 'MissingEnvError';
  }
}

export function requireEnv(
  opts: { sentry: boolean },
  env: NodeJS.ProcessEnv = process.env,
): { geminiApiKey: string; sentryDsn: string | undefined } {
  const missing: string[] = [];
  const geminiApiKey = env.GEMINI_API_KEY?.trim();
  if (!geminiApiKey) missing.push('GEMINI_API_KEY');
  const sentryDsn = env.SENTRY_DSN?.trim();
  if (opts.sentry && !sentryDsn) missing.push('SENTRY_DSN');
  if (missing.length) throw new MissingEnvError(missing);
  return { geminiApiKey: geminiApiKey as string, sentryDsn };
}

/** Trace URL in the Sentry UI. Needs SENTRY_ORG (the org slug); returns null without it. */
export function sentryTraceUrl(traceId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const org = env.SENTRY_ORG?.trim();
  if (!org) return null;
  const base = env.SENTRY_BASE_URL?.trim() || `https://${org}.sentry.io`;
  return `${base.replace(/\/$/, '')}/explore/traces/trace/${traceId}/`;
}

export function profileToText(p: EntrantProfile): string {
  return [
    `country of residence/citizenship: ${p.country}`,
    p.solo ? 'entering solo (no team)' : 'entering as a team',
    `age: ${p.age}+ (adult)`,
    p.student ? 'is a student' : 'is NOT a student',
  ].join('; ');
}
