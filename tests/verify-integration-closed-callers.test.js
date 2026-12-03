// tests/verify-integration-closed-callers.test.js -- closed callers act on `hold` through their own failure branch (fake relays, no network).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const relay = require('../src/orcha/relay');
const rca = require('../src/rca/autofill');

afterEach(() => { vi.restoreAllMocks(); });

describe('RCA autofill (closed: fills form values)', () => {
  const template = { fields: [{ propertyName: 'complaint', fieldType: 'textInput' }] };
  const call = () => rca._aiFill(template, {}, '', {}, { fullContext: true });
  it('hold: nothing is filled', async () => {
    vi.spyOn(relay, 'verifyMode').mockReturnValue('important');
    vi.spyOn(relay, 'verifyOpts').mockImplementation((k, out) => ({ verify: { kind: k }, verifyOut: out }));
    const spy = vi.spyOn(relay, 'askWithTimeout').mockImplementation(async (p, o) => { o.verifyOut.verify = { hold: true, id: 'v1' }; return '{"complaint":"AI value"}'; });
    const r = await call();
    expect(r).toEqual({ values: {}, error: 'AI unverified' });
    expect(spy.mock.calls[0][1].verify).toEqual({ kind: 'rca-autofill' });
  });
  it('verified text is used', async () => {
    vi.spyOn(relay, 'verifyMode').mockReturnValue('important');
    vi.spyOn(relay, 'verifyOpts').mockImplementation((k, out) => ({ verify: { kind: k }, verifyOut: out }));
    vi.spyOn(relay, 'askWithTimeout').mockImplementation(async (p, o) => { o.verifyOut.verify = { hold: false, id: 'v1' }; return '{"complaint":"AI value"}'; });
    expect((await call()).values).toEqual({ complaint: 'AI value' });
  });
  it('off: the options are exactly the original ones', async () => {
    relay.__test__.setVerifyFlags({ mode: 'off' });
    const spy = vi.spyOn(relay, 'askWithTimeout').mockResolvedValue('{"complaint":"x"}');
    try { await call(); } finally { relay.__test__.setVerifyFlags(null); }
    expect(Object.keys(spy.mock.calls[0][1]).sort()).toEqual(['source', 'timeoutMs', 'timeoutResult']);
  });
});

describe('email_intel source (email-reply verification is deferred; the hooks are reverted to base)', () => {
  it('email_intel is not in the verify source table; an untagged call is not verified even in everything mode', () => {
    const V = require('../src/orcha/verify');
    expect(V.resolveVerifyTarget({ source: 'email_intel', verify: false }, 'everything', { sourceTable: true })).toBe(null);
    expect(Object.keys(V.SOURCE_KINDS)).not.toContain('email_intel');
  });
});
