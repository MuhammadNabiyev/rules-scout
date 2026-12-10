// Sentry bootstrap. Loaded with `--import ./src/instrument.ts` BEFORE any application module,
// because the Google Gen AI integration hooks `@google/genai` at module-load time.
//   https://docs.sentry.io/platforms/javascript/guides/node/configuration/integrations/google-genai/
//   https://docs.sentry.io/platforms/javascript/guides/node/agent-tracing/
import * as Sentry from '@sentry/node';
import { APP_NAME, APP_VERSION, isVersion } from './config.ts';

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`${flag}=`));
  return eq?.slice(flag.length + 1);
}

const versionArg = argValue('--version');
// environment = agent version, so v1, v2 and v3 traces are separable with one filter in Sentry
const environment = isVersion(versionArg) ? versionArg : 'v2';
const disabled = process.argv.includes('--no-sentry') || process.env.SENTRY_DISABLED === '1';

Sentry.init({
  ...(disabled || !process.env.SENTRY_DSN ? {} : { dsn: process.env.SENTRY_DSN }),
  environment,
  release: `${APP_NAME}@${APP_VERSION}`,
  tracesSampleRate: 1.0,
  // do not leak sentry-trace/baggage headers to devpost.com, dev.to or Google
  tracePropagationTargets: [],
  // inputs/outputs of model calls are recorded (the point of the exercise). No PII options are enabled.
  integrations: [Sentry.googleGenAIIntegration({ recordInputs: true, recordOutputs: true })],
  debug: process.env.SENTRY_DEBUG === '1',
});
