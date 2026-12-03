// tests/perf-flags-verify.test.js -- Quick verify flag resolution.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pf = require('../src/config/perf-flags');

describe('resolveAiVerifyFlags', () => {
  it('defaults to important', () => {
    expect(pf.VERIFY_DEFAULTS).toEqual({ mode: 'important' });
    expect(pf.resolveAiVerifyFlags({}, {})).toEqual({ mode: 'important' });
    expect(pf.resolveAiVerifyFlags(null, null)).toEqual({ mode: 'important' });
  });
  it('setting overrides default, env overrides setting', () => {
    const s = (v) => ({ ai: { quick: { verify: v } } });
    expect(pf.resolveAiVerifyFlags(s('off'), {}).mode).toBe('off');
    expect(pf.resolveAiVerifyFlags(s('everything'), {}).mode).toBe('everything');
    expect(pf.resolveAiVerifyFlags(s('everything'), { FLEET_AI_VERIFY: 'off' }).mode).toBe('off');
    expect(pf.resolveAiVerifyFlags(s('off'), { FLEET_AI_VERIFY: ' Everything ' }).mode).toBe('everything');
  });
  it('invalid values become important', () => {
    expect(pf.resolveAiVerifyFlags({ ai: { quick: { verify: 'maybe' } } }, {}).mode).toBe('important');
    expect(pf.resolveAiVerifyFlags({ ai: { quick: { verify: 7 } } }, {}).mode).toBe('important');
    expect(pf.resolveAiVerifyFlags({}, { FLEET_AI_VERIFY: 'bogus' }).mode).toBe('important');
  });
  it('does not change the Quick flags shape', () => {
    expect(Object.keys(pf.resolveAiQuickFlags({}, {})).sort()).toEqual(['agentId', 'allowUntrusted', 'chatUrl', 'concurrency', 'enabled', 'privateMode', 'timeoutMs']);
  });
});

describe('loadAiVerify', () => {
  it('reads settings through the injected load', () => {
    expect(pf.loadAiVerify({ env: {}, load: () => ({ ai: { quick: { verify: 'off' } } }) })).toEqual({ mode: 'off' });
    expect(pf.loadAiVerify({ env: {}, load: () => ({}) })).toEqual({ mode: 'important' });
  });
  it('fails safe to off on a read error, or to the env value', () => {
    const boom = () => { throw new Error('io'); };
    expect(pf.loadAiVerify({ env: {}, load: boom })).toEqual({ mode: 'off' });
    expect(pf.loadAiVerify({ env: { FLEET_AI_VERIFY: 'everything' }, load: boom })).toEqual({ mode: 'everything' });
  });
});
