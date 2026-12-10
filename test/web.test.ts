import { describe, expect, it } from 'vitest';
import { isAllowedRequest, validateScoutRequest } from '../src/web/server.ts';

describe('web server guards', () => {
  it('only serves the loopback origin (DNS-rebinding and cross-site protection)', () => {
    expect(isAllowedRequest('127.0.0.1:4317', undefined)).toBe(true);
    expect(isAllowedRequest('localhost:4317', 'http://localhost:4317')).toBe(true);
    expect(isAllowedRequest('evil.example:4317', undefined)).toBe(false);
    expect(isAllowedRequest('127.0.0.1:4317', 'https://evil.example')).toBe(false);
    expect(isAllowedRequest(undefined, undefined)).toBe(false);
  });

  it('validates scout requests', () => {
    expect(validateScoutRequest({ url: 'https://dev.to/challenges/x', version: 'v2' })).toEqual({ ok: true, url: 'https://dev.to/challenges/x', version: 'v2', injectBlock: null });
    expect(validateScoutRequest({ url: 'https://x.devpost.com/', version: 'v1', simulateBlock: true })).toMatchObject({ ok: true, injectBlock: 'devpost.com' });
    expect(validateScoutRequest({ url: 'https://x.example', version: 'v3' })).toMatchObject({ ok: true, version: 'v3' });
    expect(validateScoutRequest({ url: 'ftp://x', version: 'v2' })).toMatchObject({ ok: false });
    expect(validateScoutRequest({ url: 'nope', version: 'v2' })).toMatchObject({ ok: false });
    expect(validateScoutRequest({ url: 'https://x.example', version: 'v4' })).toMatchObject({ ok: false, error: 'version must be v1, v2 or v3' });
    expect(validateScoutRequest(null)).toMatchObject({ ok: false });
  });
});
