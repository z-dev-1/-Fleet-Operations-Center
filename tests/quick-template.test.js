// tests/quick-template.test.js
// Quick message template library (src/quick/template.js, design 2.9) and the
// bridgeSource() page script (src/quick/bridge.js, design 2.3).
import { describe, it, expect } from 'vitest';
import vm from 'vm';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpl = require('../src/quick/template');
const {
  makeTemplateLib, presanitize, buildUserMessage, sanitizeTemplate, validateStoredTemplate, safeKeyNames,
  PER_MESSAGE_KEYS,
} = tmpl;
const { bridgeSource } = require('../src/quick/bridge');

const WSID = 'WSID_9c1e5b7a_SECRET_SESSION';
const CSRF = 'CSRF_VALUE_4d2f';
const AUTH = 'AUTH_VALUE_8a3b';

function rawCapture() {
  return {
    text: 'hello', traceId: 't-1', trace_id: 't-2', message_id: 'm-1', messageId: 'm-2', had_physical_input: true,
    thread_id: 'thread-captured-1',
    workingSessionId: WSID,
    csrf_token: CSRF,
    private_mode: true,
    web_search: true,
    agent_id: 'agent-x',
    context: { inner: { sid: WSID, authToken: AUTH, keep: 'ok' } },
    flags: [1, 'two', WSID],
  };
}

function goodStored() {
  const { payload, sessionKeys } = presanitize(rawCapture(), WSID);
  const t = sanitizeTemplate(payload, { sessionKeys });
  t.threadMode = 'fresh';
  t.probedWith = { privateMode: true, agentSet: false };
  delete t.capturedThread;
  return t;
}

describe('presanitize', () => {
  it('removes wsid, tokens and per-message keys; lists only top-level session keys; no mutation', () => {
    const raw = rawCapture();
    const before = JSON.stringify(raw);
    const out = presanitize(raw, WSID);
    const s = JSON.stringify(out);
    expect(s).not.toContain(WSID);
    expect(s).not.toContain(CSRF);
    expect(s).not.toContain(AUTH);
    expect(out.sessionKeys).toEqual(['workingSessionId']);
    for (const k of PER_MESSAGE_KEYS) expect(out.payload).not.toHaveProperty(k);
    expect(out.payload.workingSessionId).toBe('');
    expect(out.payload.context.inner).toEqual({ sid: '', keep: 'ok' });
    expect(out.payload.flags).toEqual([1, 'two', '']);
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('non-object input gives an empty payload', () => {
    for (const v of [null, undefined, 'x', 5, [1, 2], () => 1]) {
      expect(presanitize(v, WSID)).toEqual({ payload: {}, sessionKeys: [] });
    }
  });

  it('drops functions, symbols and values deeper than 4 levels', () => {
    const out = presanitize({ f: () => 1, s: Symbol('x'), n: NaN, a: { b: { c: { d: 1, e: { f: 2 } } } } }, '');
    expect(out.payload).toEqual({ a: { b: { c: { d: 1 } } } });
  });

  it('makeTemplateLib.toString() is self-contained in a fresh vm context', () => {
    const ctx = vm.createContext({});
    const lib = vm.runInContext('(' + makeTemplateLib.toString() + ')()', ctx);
    expect(typeof lib.presanitize).toBe('function');
    const out = lib.presanitize(rawCapture(), WSID);
    expect(JSON.stringify(out)).not.toContain(WSID);
    expect(out.sessionKeys).toEqual(['workingSessionId']);
    const msg = lib.buildUserMessage({ payload: { a: 1 }, threadKey: null, sessionKeys: [], toggles: {} },
      { text: 'q', traceId: 't', message_id: 'm' });
    expect(msg.had_physical_input).toBe(false);
    expect(msg.text).toBe('q');
  });
});

describe('sanitizeTemplate', () => {
  it('drops per-message and secret-like keys at any depth', () => {
    const t = sanitizeTemplate({ text: 'x', traceId: 'y', a: 1, deep: { x: { password: 'p', ok: 1 } }, mbtc: 'z' }, {});
    expect(t.payload).toEqual({ a: 1, deep: { x: { ok: 1 } } });
  });

  it('enforces size, key-count, depth and string limits', () => {
    const big = {}; big.a = 'x'.repeat(1990); for (let i = 0; i < 9; i++) big['k' + i] = 'y'.repeat(1990);
    expect(() => sanitizeTemplate(big, {})).toThrow(expect.objectContaining({ code: 'QUICK_TEMPLATE_INVALID' }));
    const many = {}; for (let i = 0; i < 51; i++) many['k' + i] = i;
    expect(() => sanitizeTemplate(many, {})).toThrow(expect.objectContaining({ code: 'QUICK_TEMPLATE_INVALID' }));
    const t = sanitizeTemplate({ a: { b: { c: { d: { e: 1 } } } }, long: 'z'.repeat(2001), ok: 'z'.repeat(2000) }, {});
    expect(t.payload).toEqual({ a: { b: { c: {} } }, ok: 'z'.repeat(2000) });
  });

  it('rejects non-objects and an empty payload', () => {
    for (const v of [null, [], 'x', 1, {}, { text: 'only per-message' }]) {
      expect(() => sanitizeTemplate(v, {})).toThrow(expect.objectContaining({ code: 'QUICK_TEMPLATE_INVALID' }));
    }
  });

  it('error never carries a value', () => {
    try { sanitizeTemplate({ secretValue: 'x'.repeat(20000) }, {}); } catch (e) {
      expect(e.message).toBe('QUICK_TEMPLATE_INVALID');
    }
  });

  it('detects threadKey, capturedThread, toggles and keys', () => {
    const t = sanitizeTemplate({ threadId: 'th-9', thread_id: 'th-1', privateMode: false, allow_actions: true, z: 1 }, {});
    expect(t.threadKey).toBe('thread_id');
    expect(t.capturedThread).toBe('th-1');
    expect(t.toggles).toEqual({ privateMode: 'privateMode', webSearch: null, actions: 'allow_actions', agentId: null });
    expect(t.keys).toEqual(['threadId', 'thread_id', 'privateMode', 'allow_actions', 'z']);
    expect(t.v).toBe(1);
    expect(t.threadMode).toBeNull();
    expect(t.probedWith).toBeNull();
    const none = sanitizeTemplate({ a: 1 }, {});
    expect(none.threadKey).toBeNull();
    expect(none.capturedThread).toBeNull();
  });

  it('filters sessionKeys and blanks their values', () => {
    const t = sanitizeTemplate({ sid: 'S1', other: 'S1', thread_id: 'T', private_mode: true, 'bad-name': 'S1' },
      { sessionKeys: ['sid', 'missing', 'bad-name', 'thread_id', 'private_mode', 'sid'] });
    expect(t.sessionKeys).toEqual(['sid']);
    expect(t.payload.sid).toBe('');
    expect(t.payload.other).toBe('S1');
  });
});

describe('safeKeyNames', () => {
  it('filters unsafe names and caps at 50', () => {
    const o = { ok_1: 1, 'bad-name': 2, ['x'.repeat(41)]: 3, Good: 4 };
    expect(safeKeyNames(o)).toEqual(['ok_1', 'Good']);
    const many = {}; for (let i = 0; i < 60; i++) many['k' + i] = i;
    expect(safeKeyNames(many)).toHaveLength(50);
    expect(safeKeyNames(null)).toEqual([]);
  });
});

describe('buildUserMessage', () => {
  const base = () => ({
    payload: { thread_id: 'captured', sid: '', private_mode: false, web_search: true, enable_actions: true, agent_id: 'fixed', had_physical_input: true, keep: { a: 1 } },
    threadKey: 'thread_id', threadMode: 'fresh', sessionKeys: ['sid'],
    toggles: { privateMode: 'private_mode', webSearch: 'web_search', actions: 'enable_actions', agentId: 'agent_id' },
  });
  const opts = (n) => ({ text: 'q' + n, traceId: 'tr' + n, message_id: 'msg-' + n, threadId: 'th' + n, privateMode: true, agentId: 'ag', wsid: 'W' });

  it('applies each threadMode', () => {
    const t = base();
    expect(buildUserMessage({ ...t, threadMode: 'fresh' }, opts(1)).thread_id).toBe('th1');
    expect(buildUserMessage({ ...t, threadMode: 'omit' }, opts(1))).not.toHaveProperty('thread_id');
    expect(buildUserMessage({ ...t, threadMode: 'template' }, opts(1)).thread_id).toBe('captured');
  });

  it('fills sessionKeys, toggles and new ids; had_physical_input false last; no mutation', () => {
    const t = base();
    const before = JSON.stringify(t);
    const a = buildUserMessage(t, opts(1));
    const b = buildUserMessage(t, opts(2));
    expect(a.sid).toBe('W');
    expect(a.private_mode).toBe(true);
    expect(a.web_search).toBe(false);
    expect(a.enable_actions).toBe(false);
    expect(a.agent_id).toBe('ag');
    expect([a.text, a.traceId, a.message_id]).toEqual(['q1', 'tr1', 'msg-1']);
    expect(b.traceId).not.toBe(a.traceId);
    expect(b.message_id).not.toBe(a.message_id);
    expect(a.had_physical_input).toBe(false);
    expect(JSON.stringify(t)).toBe(before);
    const noAgent = buildUserMessage(t, { ...opts(3), agentId: '' });
    expect(noAgent.agent_id).toBe('fixed');
    const noWsid = buildUserMessage(t, { ...opts(3), wsid: '' });
    expect(noWsid.sid).toBe('');
  });
});

describe('validateStoredTemplate', () => {
  it('accepts an optional boolean demux and rejects a non-boolean one', () => {
    expect(validateStoredTemplate({ ...goodStored(), demux: false })).toEqual({ ok: true });
    expect(validateStoredTemplate({ ...goodStored(), demux: true })).toEqual({ ok: true });
    expect(validateStoredTemplate({ ...goodStored(), demux: 'no' })).toEqual({ ok: false, rule: 'demux' });
  });

  it('passes a Connect-produced template', () => {
    expect(validateStoredTemplate(goodStored())).toEqual({ ok: true });
  });

  const cases = [
    ['extra top-level key', (t) => { t.extra = 'VALUE_SENTINEL'; }],
    ['leftover capturedThread', (t) => { t.capturedThread = 'VALUE_SENTINEL'; }],
    ['payload csrf_token', (t) => { t.payload.csrf_token = 'VALUE_SENTINEL'; t.keys = safeKeyNames(t.payload); }],
    ['nested authToken', (t) => { t.payload.context.authToken = 'VALUE_SENTINEL'; }],
    ['top-level traceId', (t) => { t.payload.traceId = 'VALUE_SENTINEL'; t.keys = safeKeyNames(t.payload); }],
    ['sessionKeys entry not in payload', (t) => { t.sessionKeys = ['nope']; }],
    ['sessionKeys value not empty', (t) => { t.payload.workingSessionId = 'VALUE_SENTINEL'; }],
    ['sessionKeys entry equals threadKey', (t) => { t.payload.thread_id = ''; t.sessionKeys = ['thread_id']; }],
    ['11 sessionKeys', (t) => { for (let i = 0; i < 11; i++) t.payload['s' + i] = ''; t.sessionKeys = Array.from({ length: 11 }, (_, i) => 's' + i); t.keys = safeKeyNames(t.payload); }],
    ["threadKey 'x'", (t) => { t.threadKey = 'x'; }],
    ['toggle not a name of its group', (t) => { t.toggles.privateMode = 'web_search'; }],
    ['toggle name absent from payload', (t) => { t.toggles.actions = 'enable_actions'; }],
    ['17 KB payload', (t) => { for (let i = 0; i < 9; i++) t.payload['big' + i] = 'v'.repeat(1990); t.keys = safeKeyNames(t.payload); }],
    ['51 top-level keys', (t) => { for (let i = 0; i < 51; i++) t.payload['n' + i] = i; t.keys = safeKeyNames(t.payload); }],
    ['depth 5', (t) => { t.payload.context = { a: { b: { c: { d: 'VALUE_SENTINEL' } } } }; }],
    ['2001-char string', (t) => { t.payload.context.inner.keep = 'V'.repeat(2001); }],
    ['stale keys list', (t) => { t.keys = t.keys.slice(1); }],
  ];
  for (const [name, mutate] of cases) {
    it('fails: ' + name, () => {
      const t = goodStored();
      mutate(t);
      const r = validateStoredTemplate(t);
      expect(r.ok).toBe(false);
      expect(typeof r.rule).toBe('string');
      expect(r.rule).toMatch(/^[a-z_]+$/);
      expect(JSON.stringify(r)).not.toContain('VALUE_SENTINEL');
      expect(Object.keys(r).sort()).toEqual(['ok', 'rule']);
    });
  }

  it('never throws on null, arrays or primitives', () => {
    for (const v of [null, undefined, [], [1], 'x', 7, true]) {
      expect(() => validateStoredTemplate(v)).not.toThrow();
      expect(validateStoredTemplate(v).ok).toBe(false);
    }
    const cyclic = goodStored(); cyclic.payload.self = cyclic.payload;
    expect(() => validateStoredTemplate(cyclic)).not.toThrow();
    expect(validateStoredTemplate(cyclic).ok).toBe(false);
  });
});

describe('bridgeSource', () => {
  it('evaluates in a fresh vm context with a fake window and defines window[name]', () => {
    class FakeWS { constructor(url) { this.url = url; } addEventListener() {} send() {} }
    const fakeWindow = {
      WebSocket: FakeWS, setTimeout, clearTimeout, Date, crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    };
    const ctx = vm.createContext({ window: fakeWindow, TextEncoder, TextDecoder, URL });
    vm.runInContext(bridgeSource({ name: '__qb_test', maxActive: 2, seed: false }), ctx);
    expect(fakeWindow.__qb_test).toBeTruthy();
    expect(typeof fakeWindow.__qb_test.ask).toBe('function');
    expect(fakeWindow.__qb_test.state()).toMatchObject({ socket: 'none', template: false, active: 0, demux: true });
  });
});
