import { describe, expect, it } from 'vitest';
import { agentName, getModelName, MissingEnvError, requireEnv, sentryTraceUrl, profileToText, DEFAULT_PROFILE } from '../src/config.ts';

describe('config', () => {
  it('fails with a clear message listing every missing variable', () => {
    expect(() => requireEnv({ sentry: true }, {})).toThrowError(MissingEnvError);
    try {
      requireEnv({ sentry: true }, {});
    } catch (e) {
      expect((e as MissingEnvError).missing).toEqual(['GEMINI_API_KEY', 'SENTRY_DSN']);
      expect((e as Error).message).toMatch(/GEMINI_API_KEY[\s\S]*SENTRY_DSN/);
      expect((e as Error).message).toMatch(/--no-sentry/);
    }
  });

  it('only requires the DSN when Sentry is on', () => {
    expect(requireEnv({ sentry: false }, { GEMINI_API_KEY: 'k' })).toEqual({ geminiApiKey: 'k', sentryDsn: undefined });
    expect(() => requireEnv({ sentry: true }, { GEMINI_API_KEY: 'k' })).toThrow(/SENTRY_DSN/);
    expect(requireEnv({ sentry: true }, { GEMINI_API_KEY: ' k ', SENTRY_DSN: 'https://x@y/1' }).geminiApiKey).toBe('k');
  });

  it('model comes from GEMINI_MODEL with gemini-3.5-flash as default', () => {
    expect(getModelName({})).toBe('gemini-3.5-flash');
    expect(getModelName({ GEMINI_MODEL: 'gemini-3.8-flash' })).toBe('gemini-3.8-flash');
    expect(getModelName({ GEMINI_MODEL: '  ' })).toBe('gemini-3.5-flash');
  });

  it('builds trace links only when the org slug is known', () => {
    expect(sentryTraceUrl('abc', {})).toBeNull();
    expect(sentryTraceUrl('abc', { SENTRY_ORG: 'my-org' })).toBe('https://my-org.sentry.io/explore/traces/trace/abc/');
  });

  it('names agents and describes the default entrant', () => {
    expect(agentName('v1')).toBe('Rules Scout v1');
    expect(profileToText(DEFAULT_PROFILE)).toMatch(/Azerbaijan.*solo.*18\+.*NOT a student/);
  });
});
