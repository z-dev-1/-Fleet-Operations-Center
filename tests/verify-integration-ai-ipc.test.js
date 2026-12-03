// tests/verify-integration-ai-ipc.test.js -- Quick verify at the ai:ask / classify / fleet chat / internal Q&A call sites (fake relays).
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const V = require('../src/orcha/verify');
const { classifyRequest } = require('../src/ipc/wr-classify');
const { fleetChatAsk } = require('../src/ai/fleet-chat-route');
const { askInternalQuick } = require('../src/orcha/internal-qa');

describe('ai:ask renderer allowlist', () => {
  it('accepts only the two kinds, as strings', () => {
    expect(V.rendererVerifyKind({ verify: 'longdwell-fill' })).toBe('longdwell-fill');
    expect(V.rendererVerifyKind({ verify: 'ui-draft' })).toBe('ui-draft');
    for (const bad of ['ui-generic', 'carrier-briefing', true, false, { kind: 'ui-draft' }, ['ui-draft'], 5, null, undefined, '']) {
      expect(V.rendererVerifyKind({ verify: bad })).toBe(null);
    }
    expect(V.rendererVerifyKind(null)).toBe(null);
    expect(V.rendererVerifyKind('ui-draft')).toBe(null);
  });
});

describe('classifyRequest (never verified)', () => {
  const answer = JSON.stringify({ area: 'NOPE', subcategory: 'x', vendor: '', urgent: false, urgencyReason: '', severity: 'LOW', comments: '', towTo: '', towFrom: '' });
  const req = { issue: 'engine noise', unit: 'U1' };
  const mk = (mode) => {
    const relay = { ask: vi.fn(async () => answer) };
    if (mode) relay.verifyMode = () => mode;
    return relay;
  };
  it('non-off modes pass verify:false (one lane call, no critique) and keep the relay opts', async () => {
    for (const mode of ['important', 'everything']) {
      const relay = mk(mode);
      await classifyRequest(req, relay, { isolated: true, source: 's' }).catch(() => {});
      expect(relay.ask).toHaveBeenCalledTimes(1);
      expect(relay.ask.mock.calls[0][1]).toEqual({ isolated: true, source: 's', verify: false });
      const r2 = mk(mode);
      await classifyRequest(req, r2).catch(() => {});
      expect(r2.ask.mock.calls[0][1]).toEqual({ verify: false });
    }
  });
  it('off mode and relays without verifyMode keep today\'s two call forms', async () => {
    for (const relay of [mk('off'), mk(null)]) {
      await classifyRequest(req, relay).catch(() => {});
      expect(relay.ask.mock.calls[0]).toHaveLength(1);
      await classifyRequest(req, relay, { isolated: true }).catch(() => {});
      expect(relay.ask.mock.calls[1][1]).toEqual({ isolated: true });
    }
  });
});

describe('fleet chat route', () => {
  it('a relay without verifyOpts gets exactly the base options (tests/fleet-chat-route.test.js contract)', async () => {
    const askOrcha = vi.fn(async () => 'hi');
    const r = await fleetChatAsk('p', { relay: { quickRoutable: () => true }, sendOrchaChat: vi.fn(), askOrcha, logger: { warn() {} } });
    expect(askOrcha).toHaveBeenCalledWith('p', { source: 'fleet_chat', retries: 1 });
    expect(r).toEqual({ ok: true, text: 'hi', path: 'relay' });
  });
  it('with verifyOpts the call is tagged and the meta is returned', async () => {
    const meta = { badge: 'checked', id: 'v1' };
    const relay = { quickRoutable: () => true, verifyOpts: (k, out) => ({ verify: { kind: k }, verifyOut: out }) };
    const askOrcha = vi.fn(async (p, o) => { o.verifyOut.verify = meta; return 'hi'; });
    const r = await fleetChatAsk('p', { relay, sendOrchaChat: vi.fn(), askOrcha, logger: { warn() {} } });
    expect(askOrcha.mock.calls[0][1].verify).toEqual({ kind: 'fleet-chat' });
    expect(r).toEqual({ ok: true, text: 'hi', path: 'relay', verify: meta });
  });
  it('off (verifyOpts returns {}) keeps the exact options and no verify key', async () => {
    const relay = { quickRoutable: () => true, verifyOpts: () => ({}) };
    const askOrcha = vi.fn(async () => ({ ok: true, text: 't' }));
    const r = await fleetChatAsk('p', { relay, sendOrchaChat: vi.fn(), askOrcha, logger: { warn() {} } });
    expect(askOrcha).toHaveBeenCalledWith('p', { source: 'fleet_chat', retries: 1 });
    expect('verify' in r).toBe(false);
  });
});

describe('internal Q&A', () => {
  it('returns the verify meta only when present, and the options are unchanged with a relay lacking verifyOpts', async () => {
    const relay = { ask: vi.fn(async () => ' answer ') };
    const r = await askInternalQuick('what is x?', {}, { relay });
    expect(r).toEqual({ ok: true, answer: 'answer' });
    expect('verify' in relay.ask.mock.calls[0][1]).toBe(false);
    const meta = { badge: 'corrected' };
    const relay2 = { verifyOpts: (k, out) => ({ verify: { kind: k }, verifyOut: out }), ask: vi.fn(async (p, o) => { o.verifyOut.verify = meta; return 'a'; }) };
    const r2 = await askInternalQuick('what is x?', {}, { relay: relay2 });
    expect(r2).toEqual({ ok: true, answer: 'a', verify: meta });
    expect(relay2.ask.mock.calls[0][1].verify).toEqual({ kind: 'internal-qa' });
  });
});
