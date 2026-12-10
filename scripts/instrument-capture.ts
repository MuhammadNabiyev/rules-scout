// Same configuration as src/instrument.ts but with an in-memory transport. Used by scripts/verify-tracing.ts
// to prove, without a DSN or network, which spans the real integration + our manual spans produce.
import * as Sentry from '@sentry/node';
import { makeCaptureStore } from '../test/helpers/capture.ts';

const { store, transport } = makeCaptureStore();
(globalThis as Record<string, unknown>).__SCOUT_CAPTURE__ = store;

Sentry.init({
  dsn: 'https://public@o0.ingest.sentry.io/0',
  transport,
  environment: 'v2',
  release: 'rules-scout@test',
  tracesSampleRate: 1.0,
  tracePropagationTargets: [],
  integrations: [Sentry.googleGenAIIntegration({ recordInputs: true, recordOutputs: true })],
});
