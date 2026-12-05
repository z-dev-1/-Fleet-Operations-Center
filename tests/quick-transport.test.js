// tests/quick-transport.test.js
// Main-process Quick transport (src/quick/transport.js, design 2.7). Every test passes a
// fake electron object, fake credentials and a spy injectCookies as deps: no real
// Electron, no window, no network. No vi.mock.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const {
  createQuickTransport, QUICK_HOST_RE, SSO_HOST_RE, NAV_ALLOW_HOSTS, isQuickHost, navAllowed, DEFAULT_CHAT_URL,
  IDLE_CLOSE_MS, ATTACH_TIMEOUT_MS,
} = require('../src/quick/transport');
const { sanitizeTemplate, validateStoredTemplate } = require('../src/quick/template');

const KEY = 'quickChatTemplate';

function storedTemplate(over = {}) {
  const c = sanitizeTemplate({ thread_id: 'T-CAPTURED', wsid: 'x', private_mode: true, agent_id: 'a1', foo: 'bar' }, { sessionKeys: ['wsid'] });
  const t = { ...c, threadMode: 'fresh', probedWith: { privateMode: true, agentSet: false }, ...over };
  delete t.capturedThread;
  return t;
}

function makeEnv(o = {}) {
  const logs = [];
  const order = [];
  const wins = [];
  const logger = {
    debug: (m) => logs.push(['debug', String(m)]),
    info: (m) => logs.push(['info', String(m)]),
    warn: (m) => logs.push(['warn', String(m)]),
    error: (m) => logs.push(['error', String(m)]),
  };
  const defaultSession = { tag: 'defaultSession' };
  const env = {
    logs, order, wins, keepWarm: false, sockOpen: true, bridge: true, attachThrows: o.attachThrows === true,
    land: (u) => u,
  };
  env.page = {
    state: () => ({ socket: env.sockOpen ? 'open' : 'closed', template: true, active: 0, demux: true, unattributed: 0, badFrames: 0, otherFrames: 0 }),
    setTemplate: () => true,
    ask: () => ({ ok: true, text: 'answer', segments: 1, demux: true, started: true, maxGapMs: 0 }),
    askProbe: () => ({ ok: true, started: true, sawDelta: true, threadSeen: true, threadChanged: true, titleGenerated: false, idMatched: true, types: ['messagestart', 'messagecomplete'], otherTypes: ['sessionupdate'], demux: true, segments: 1, maxGapMs: 0 }),
    captured: () => null,
    cancel: () => true,
  };
  const arg = (src, marker) => JSON.parse(src.slice(src.indexOf(marker) + marker.length, -1));
  class FakeWin {
    constructor(opts) {
      this.opts = opts;
      this.kind = opts.show ? 'seed' : 'hidden';
      this.h = {};
      this.dh = {};
      this.destroyed = false;
      this.url = '';
      this.calls = [];
      const self = this;
      this.webContents = {
        h: {},
        on(ev, fn) { (this.h[ev] = this.h[ev] || []).push(fn); },
        emit(ev, ...a) { for (const f of this.h[ev] || []) f(...a); },
        getURL: () => self.url,
        setWindowOpenHandler: vi.fn(),
        reload: vi.fn(() => { order.push('reload:' + self.kind); if (o.onReload) o.onReload(env, self); }),
        executeJavaScript: vi.fn(async (src) => {
          self.calls.push(src);
          if (src.startsWith('!!')) return env.bridge;
          if (src.includes('.askProbe(')) return env.page.askProbe(arg(src, '.askProbe('), self);
          if (src.includes('.ask(')) return env.page.ask(arg(src, '.ask('), self);
          if (src.includes('.setTemplate(')) return env.page.setTemplate(arg(src, '.setTemplate('), self);
          if (src.includes('.captured()')) return env.page.captured(self);
          if (src.includes('.cancel(')) return env.page.cancel(arg(src, '.cancel('), self);
          if (src.includes('.state()')) return env.bridge ? env.page.state(self) : null;
          return undefined;
        }),
        debugger: {
          attach: vi.fn((v) => {
            if (self.dbgAttached || env.attachThrows) throw new Error('Debugger is already attached to the target');
            self.dbgAttached = true;
            order.push('attach:' + v);
          }),
          isAttached: vi.fn(() => self.dbgAttached),
          detach: vi.fn(() => { self.dbgAttached = false; if (self.dh.detach) self.dh.detach({}, 'test'); }),
          // Like Electron (electron#14810): CDP commands never settle before the first load.
          sendCommand: vi.fn((m, p) => {
            if (self.url === '' || o.cdpHang === m) return new Promise(() => {});
            if (o.cdpReject === m) return Promise.reject(new TypeError('x'));
            if (m === 'Page.addScriptToEvaluateOnNewDocument') { self.bridgeSrc = p.source; order.push('addScript:' + self.kind); }
            return Promise.resolve();
          }),
          on: vi.fn((ev, fn) => { self.dh[ev] = fn; }),
        },
      };
      this.dbgAttached = o.preAttached === true;
      this.loadURL = vi.fn((u) => {
        if (u === 'about:blank') { order.push('blank:' + self.kind); self.url = 'about:blank'; return Promise.resolve(); }
        order.push('loadURL:' + self.kind);
        self.url = env.land(u, self);
        return Promise.resolve();
      });
      this.hide = vi.fn();
      this.focus = vi.fn();
      this.destroy = vi.fn(() => {
        if (self.destroyed) return;
        self.destroyed = true;
        order.push('destroy:' + self.kind);
        self.emit('closed');
      });
    }
    on(ev, fn) { (this.h[ev] = this.h[ev] || []).push(fn); }
    emit(ev, ...a) { for (const f of this.h[ev] || []) f(...a); }
    isDestroyed() { return this.destroyed; }
  }
  function BrowserWindow(opts) {
    const w = new FakeWin(opts);
    wins.push(w);
    order.push('new:' + w.kind);
    return w;
  }
  const app = { isReady: vi.fn(() => (o.appReady !== undefined ? o.appReady : true)), whenReady: vi.fn(() => Promise.resolve()) };
  const electron = { app, BrowserWindow, session: { defaultSession } };
  const store = {};
  if (o.stored !== undefined) store[KEY] = o.stored;
  else if (o.template !== false) store[KEY] = JSON.stringify(storedTemplate());
  const credentials = {
    list: vi.fn(() => Object.keys(store)),
    get: vi.fn(async (k) => (o.getValue !== undefined ? o.getValue : (k in store ? store[k] : null))),
    set: vi.fn(async (k, v) => { store[k] = v; }),
    delete: vi.fn(async (k) => { delete store[k]; }),
  };
  const injectCookies = o.injectCookies || vi.fn(async (s) => { order.push('inject'); expect(s).toBe(defaultSession); });
  const t = createQuickTransport({ electron, credentials, injectCookies, logger, keepWarm: () => env.keepWarm });
  return Object.assign(env, { t, electron, credentials, injectCookies, store, defaultSession, app, BrowserWindow });
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const jsCalls = (env, needle) => env.wins.flatMap((w) => w.calls).filter((s) => s.includes(needle));
const codeOf = async (p) => { try { await p; return 'resolved'; } catch (e) { return e.code; } };

let current = null;
beforeEach(() => { vi.useFakeTimers(); current = null; });
afterEach(() => {
  if (current) {
    for (const [, m] of current.logs) {
      expect(m).not.toContain('?');
      expect(m).not.toMatch(/mbtc|workingSessionId|https?:\/\//);
      expect(m).not.toContain('T-CAPTURED');
    }
  }
  vi.useRealTimers();
});
function setup(o) { current = makeEnv(o); return current; }

describe('constants and host rules', () => {
  it('exports the host constants', () => {
    expect(DEFAULT_CHAT_URL).toBe('https://us-east-1.quicksight.aws.amazon.com/sn/account/amazonbi/start/chat?sso_login=true');
    expect(QUICK_HOST_RE.test('us-east-1.quicksight.aws.amazon.com')).toBe(true);
    expect(QUICK_HOST_RE.test('quicksight.aws.amazon.com')).toBe(false);
    expect(SSO_HOST_RE.test('midway-auth.amazon.com/SSO/redirect')).toBe(true);
    expect(Array.isArray(NAV_ALLOW_HOSTS)).toBe(true);
  });
  it('navAllowed: anchored hosts, https only', () => {
    expect(navAllowed('https://us-east-1.quicksight.aws.amazon.com/sn/start')).toBe(true);
    expect(navAllowed('https://quicksight.aws.amazon.com/sn/start')).toBe(true);
    expect(navAllowed('https://midway-auth.amazon.com/SSO/redirect')).toBe(true);
    expect(navAllowed('https://idp.federate.amazon.com/x')).toBe(true);
    expect(navAllowed('https://us-east-1.signin.aws.amazon.com/x')).toBe(true);
    expect(navAllowed('https://evil.example/')).toBe(false);
    expect(navAllowed('http://us-east-1.quicksight.aws.amazon.com/')).toBe(false);
    expect(navAllowed('https://midway-auth.amazon.com.evil.example/')).toBe(false);
    expect(navAllowed('not a url')).toBe(false);
  });
  it('isQuickHost: regional https host only; unparsable counts as mismatch', () => {
    const w = (url) => ({ webContents: { getURL: () => url } });
    expect(isQuickHost(w('https://us-east-1.quicksight.aws.amazon.com/sn/x'))).toBe(true);
    expect(isQuickHost(w('https://quicksight.aws.amazon.com/sn/x'))).toBe(false);
    expect(isQuickHost(w('http://us-east-1.quicksight.aws.amazon.com/'))).toBe(false);
    expect(isQuickHost(w('::bad'))).toBe(false);
  });
});

describe('plain Node (inert)', () => {
  it('default electron in Node is inert: QUICK_NO_ELECTRON, no credentials call, auth never required', async () => {
    let authPath = null;
    let saved;
    try { authPath = require.resolve('../src/scrapers/auth'); } catch { authPath = null; }
    if (authPath) { saved = require.cache[authPath]; delete require.cache[authPath]; }
    try {
      const credentials = { list: vi.fn(() => [KEY]), get: vi.fn(), set: vi.fn(), delete: vi.fn() };
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const t = createQuickTransport({ credentials, logger });
      expect(t.state().env).toBe('node');
      expect(t.hasTemplate()).toBe(false);
      expect(t.ready()).toBe(false);
      for (const p of [t.warm(), t.ask({ id: 'a', text: 'x', coldOk: true }), t.connect({}), t.forget(), t.reloadTemplate()]) {
        expect(await codeOf(p)).toBe('QUICK_NO_ELECTRON');
      }
      t.idleCheck(); t.close(); t.cancel('a');
      expect(credentials.list).not.toHaveBeenCalled();
      expect(credentials.get).not.toHaveBeenCalled();
      if (authPath) expect(require.cache[authPath]).toBeUndefined();
    } finally {
      if (authPath && saved) require.cache[authPath] = saved;
    }
  });
  it('electron object without BrowserWindow is inert and never calls injectCookies', async () => {
    const injectCookies = vi.fn();
    const credentials = { list: vi.fn(() => [KEY]), get: vi.fn() };
    const t = createQuickTransport({ electron: { app: {} }, credentials, injectCookies, logger: { debug() {}, info() {}, warn() {}, error() {} } });
    expect(await codeOf(t.warm())).toBe('QUICK_NO_ELECTRON');
    expect(injectCookies).not.toHaveBeenCalled();
    expect(credentials.list).not.toHaveBeenCalled();
  });
});

describe('template presence and hidden window', () => {
  it('hasTemplate uses list only; no get and no window until warm (AC3)', async () => {
    const e = setup();
    expect(e.t.hasTemplate()).toBe(true);
    expect(e.t.hasTemplate()).toBe(true);
    expect(e.credentials.list).toHaveBeenCalledTimes(1);
    expect(e.credentials.get).not.toHaveBeenCalled();
    expect(e.wins).toHaveLength(0);
    expect(e.t.state()).toMatchObject({ env: 'electron', window: 'none', ready: false, connecting: false });
    await e.t.warm();
    expect(e.credentials.get).toHaveBeenCalledTimes(1);
    expect(e.wins).toHaveLength(1);
  });

  it('fresh install: no template key → hasTemplate false, nothing opened or decrypted', () => {
    const e = setup({ template: false });
    expect(e.t.hasTemplate()).toBe(false);
    expect(e.credentials.get).not.toHaveBeenCalled();
    expect(e.wins).toHaveLength(0);
  });

  it('warm: exact window options, guards, debugger script before cookie inject and loadURL, setTemplate, ready', async () => {
    const e = setup();
    await e.t.warm();
    const w = e.wins[0];
    expect(w.opts).toEqual({
      show: false, skipTaskbar: true, focusable: false, x: -32000, y: -32000, width: 1280, height: 900,
      paintWhenInitiallyHidden: true,
      webPreferences: { session: e.defaultSession, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    expect(w.webContents.setWindowOpenHandler).toHaveBeenCalled();
    expect(w.webContents.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' });
    expect(e.order.slice(0, 6)).toEqual(['new:hidden', 'attach:1.3', 'blank:hidden', 'addScript:hidden', 'inject', 'loadURL:hidden']);
    expect(w.webContents.debugger.sendCommand.mock.calls.map((c) => c[0])).toEqual(['Page.enable', 'Page.addScriptToEvaluateOnNewDocument']);
    const name = w.bridgeSrc.match(/"name":"([^"]+)"/)[1];
    expect(name).toMatch(/^__fleetQuick_[0-9a-f]{16}$/);
    expect(w.bridgeSrc).toContain('"maxActive":2');
    expect(w.bridgeSrc).toContain('"seed":false');
    expect(w.loadURL).toHaveBeenCalledWith(DEFAULT_CHAT_URL);
    expect(jsCalls(e, '.setTemplate(')).toHaveLength(1);
    expect(jsCalls(e, '.setTemplate(')[0]).toContain('window[' + JSON.stringify(name) + ']');
    expect(e.t.ready()).toBe(true);
    expect(e.t.state()).toMatchObject({ window: 'ready', ready: true, socket: 'open', demux: true });
    w.emit('show');
    expect(w.hide).toHaveBeenCalled();
  });

  it('awaits app.whenReady when the app is not ready', async () => {
    const e = setup({ appReady: false });
    await e.t.warm();
    expect(e.app.whenReady).toHaveBeenCalled();
  });

  it('ensureReady is single-flight', async () => {
    const e = setup();
    const a = e.t.ensureReady();
    const b = e.t.ensureReady();
    await Promise.all([a, b]);
    expect(e.wins).toHaveLength(1);
  });

  it('ready polling waits for socket open', async () => {
    const e = setup();
    e.sockOpen = false;
    const p = e.t.warm();
    await vi.advanceTimersByTimeAsync(2000);
    expect(e.t.ready()).toBe(false);
    e.sockOpen = true;
    await vi.advanceTimersByTimeAsync(600);
    await p;
    expect(e.t.ready()).toBe(true);
  });

  it('45 s load timeout → QUICK_LOAD_FAILED; warn line has bridge= and socket= and no URL', async () => {
    const e = setup();
    e.sockOpen = false;
    const p = e.t.warm();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(45500);
    expect(await codeOf(p)).toBe('QUICK_LOAD_FAILED');
    const line = e.logs.find(([l, m]) => l === 'warn' && m.includes('load timeout'));
    expect(line[1]).toBe('[quick] load timeout host=us-east-1.quicksight.aws.amazon.com bridge=yes socket=closed');
    expect(e.wins[0].destroyed).toBe(false);
  });

  it('did-fail-load (not -3) → QUICK_LOAD_FAILED; -3 is ignored', async () => {
    const e = setup();
    e.land = () => 'https://quicksight.aws.amazon.com/sn/start';
    const p = e.t.warm();
    p.catch(() => {});
    await flush();
    e.wins[0].webContents.emit('did-fail-load', {}, -3, 'aborted', 'https://quicksight.aws.amazon.com/', true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(e.t.state().window).toBe('loading');
    e.wins[0].webContents.emit('did-fail-load', {}, -105, 'name', 'https://quicksight.aws.amazon.com/', true);
    await vi.advanceTimersByTimeAsync(600);
    expect(await codeOf(p)).toBe('QUICK_LOAD_FAILED');
  });

  it('missing bridge 5 s after did-finish-load → QUICK_BRIDGE_MISSING (error logged once)', async () => {
    const e = setup();
    e.bridge = false;
    const p = e.t.warm();
    p.catch(() => {});
    await flush();
    e.wins[0].webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(5600);
    expect(await codeOf(p)).toBe('QUICK_BRIDGE_MISSING');
    expect(e.logs.filter(([l]) => l === 'error')).toHaveLength(1);
  });

  it('debugger detach → reattached on the next ensureReady', async () => {
    const e = setup();
    e.sockOpen = false;
    const p = e.t.warm();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(45500);
    expect(await codeOf(p)).toBe('QUICK_LOAD_FAILED');
    e.wins[0].webContents.debugger.detach();
    e.sockOpen = true;
    await e.t.warm();
    expect(e.wins[0].webContents.debugger.attach).toHaveBeenCalledTimes(2);
    expect(e.wins[0].loadURL.mock.calls.filter((c) => c[0] === 'about:blank')).toHaveLength(1);
    expect(e.wins).toHaveLength(1);
  });

  it('auth wall on host+pathname for 20 s → one clean retry (inject + reload), then QUICK_AUTH, window kept; recovery loadURL (after inject) on the same window', async () => {
    const e = setup();
    e.land = () => 'https://midway-auth.amazon.com/SSO/redirect';
    const p = e.t.warm();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(19000);
    expect(e.t.state().window).toBe('loading');
    e.order.length = 0;
    await vi.advanceTimersByTimeAsync(1500);
    // 20 s on the wall: the transport re-seeds Midway and reloads the chat URL once instead of giving up.
    expect(e.order).toEqual(['inject', 'loadURL:hidden']);
    expect(e.t.state().window).toBe('loading');
    await vi.advanceTimersByTimeAsync(21000);
    expect(await codeOf(p)).toBe('QUICK_AUTH');
    expect(e.t.state().window).toBe('auth');
    expect(e.wins[0].destroyed).toBe(false);
    e.land = (u) => u;
    e.order.length = 0;
    await e.t.warm();
    expect(e.wins).toHaveLength(1);
    expect(e.order).toEqual(['inject', 'loadURL:hidden']);
    expect(e.wins[0].loadURL).toHaveBeenLastCalledWith(DEFAULT_CHAT_URL);
    expect(e.t.ready()).toBe(true);
  });

  it('chat URL with ?sso_login=true is not an auth wall', async () => {
    const e = setup();
    e.sockOpen = false;
    const p = e.t.warm();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(30000);
    expect(e.t.state().window).toBe('loading');
    e.sockOpen = true;
    await vi.advanceTimersByTimeAsync(600);
    await p;
    expect(e.t.ready()).toBe(true);
  });
});

describe('stored template load checks', () => {
  const bad = [
    ['get resolves null', { getValue: null }],
    ['not json', { getValue: 'not json' }],
    ['"null"', { getValue: 'null' }],
    ['"[]"', { getValue: '[]' }],
    ['"42"', { getValue: '42' }],
    ['v:2', { getValue: '{"v":2}' }],
    ['missing threadMode', { getValue: JSON.stringify(storedTemplate({ threadMode: undefined })) }],
  ];
  for (const [label, o] of bad) {
    it(`${label} → QUICK_NEEDS_CONNECT without TypeError (AC33)`, async () => {
      const e = setup(o);
      let err = null;
      try { await e.t.warm(); } catch (x) { err = x; }
      expect(err).not.toBeInstanceOf(TypeError);
      expect(err.code).toBe('QUICK_NEEDS_CONNECT');
      expect(jsCalls(e, '.setTemplate(')).toHaveLength(0);
      expect(e.t.ready()).toBe(false);
    });
  }

  const invalid = [
    ['extra csrf_token payload key', () => { const t = storedTemplate(); t.payload = { ...t.payload, csrf_token: 'SECRETVAL' }; t.keys = [...t.keys, 'csrf_token']; return t; }],
    ['sessionKeys entry not in payload', () => storedTemplate({ sessionKeys: ['missing_key'] })],
    ['17 KB payload', () => { const t = storedTemplate(); const big = {}; for (let i = 0; i < 9; i++) big['k' + i] = 'SECRETVAL'.padEnd(1990, 'z'); t.payload = { ...t.payload, ...big }; t.keys = Object.keys(t.payload); return t; }],
  ];
  for (const [label, make] of invalid) {
    it(`${label} → QUICK_NEEDS_CONNECT, no setTemplate, warn has rule= and no value (AC34)`, async () => {
      const tpl = make();
      expect(validateStoredTemplate(tpl).ok).toBe(false);
      const e = setup({ getValue: JSON.stringify(tpl) });
      expect(await codeOf(e.t.warm())).toBe('QUICK_NEEDS_CONNECT');
      expect(jsCalls(e, '.setTemplate(')).toHaveLength(0);
      const w = e.logs.filter(([l, m]) => l === 'warn' && m.includes('rule='));
      expect(w).toHaveLength(1);
      expect(w[0][1]).not.toContain('SECRETVAL');
      expect(w[0][1]).not.toContain('missing_key');
    });
  }

  it('invalid probedWith ("yes") loads with probedWith unknown', async () => {
    const e = setup({ getValue: JSON.stringify(storedTemplate({ probedWith: 'yes' })) });
    await e.t.warm();
    expect(e.t.ready()).toBe(true);
    expect(e.t.templateInfo()).toMatchObject({ threadMode: 'fresh', threadKey: true, probedWith: null });
  });

  it('templateInfo is null before the first decrypt', () => {
    const e = setup();
    expect(e.t.templateInfo()).toBeNull();
  });
});

describe('ask', () => {
  it('not ready and not coldOk → QUICK_WARMING (no window)', async () => {
    const e = setup();
    expect(await codeOf(e.t.ask({ id: 'a', text: 'x' }))).toBe('QUICK_WARMING');
    expect(e.wins).toHaveLength(0);
  });

  it('coldOk ask opens the window and returns {text, segments}; args only via JSON.stringify', async () => {
    const e = setup();
    const quote = 'he said "hi"\'); alert(1); //';
    const r = await e.t.ask({ id: 'q1', text: quote, agentId: 'ag', privateMode: false, coldOk: true }, { timeoutMs: 30000 });
    expect(r).toEqual({ text: 'answer', segments: 1 });
    const src = jsCalls(e, '.ask(')[0];
    expect(src).toContain('.ask(' + JSON.stringify({ id: 'q1', text: quote, agentId: 'ag', privateMode: false, timeoutMs: 30000 }) + ')');
  });

  it('result validation: segments coerced, bad results → QUICK_BRIDGE_ERROR, codes propagate with started', async () => {
    const e = setup();
    await e.t.warm();
    e.page.ask = () => ({ ok: true, text: 'x', segments: 99, demux: true });
    expect(await e.t.ask({ id: 'a', text: 'p' })).toEqual({ text: 'x', segments: 1 });
    for (const r of [null, 'str', { ok: true, text: 5 }, { ok: true, text: 'x'.repeat(200001) }, { ok: false, code: 'lower' }, { ok: false, code: 'A'.repeat(41) }]) {
      e.page.ask = () => r;
      expect(await codeOf(e.t.ask({ id: 'a', text: 'p' }))).toBe('QUICK_BRIDGE_ERROR');
    }
    e.page.ask = () => ({ ok: false, code: 'QUICK_SERVER_ERROR', started: true, demux: false });
    let err;
    try { await e.t.ask({ id: 'a', text: 'p' }); } catch (x) { err = x; }
    expect(err.code).toBe('QUICK_SERVER_ERROR');
    expect(err.started).toBe(true);
    expect(e.t.state().demux).toBe(false);
  });

  it('executeJavaScript throwing with the window alive → QUICK_BRIDGE_ERROR', async () => {
    const e = setup();
    await e.t.warm();
    e.page.ask = () => { throw new Error('boom'); };
    expect(await codeOf(e.t.ask({ id: 'a', text: 'p' }))).toBe('QUICK_BRIDGE_ERROR');
  });

  it('crash → pending asks QUICK_WINDOW_GONE and ready=false; next warm opens a new window', async () => {
    const e = setup();
    await e.t.warm();
    e.page.ask = () => new Promise(() => {});
    const p = e.t.ask({ id: 'a', text: 'p' });
    p.catch(() => {});
    await flush();
    expect(e.t.state().activeAsks).toBe(1);
    e.wins[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(await codeOf(p)).toBe('QUICK_WINDOW_GONE');
    expect(e.t.ready()).toBe(false);
    expect(e.t.state().window).toBe('none');
    await e.t.warm();
    expect(e.wins).toHaveLength(2);
  });

  it('window closed → pending asks QUICK_WINDOW_GONE', async () => {
    const e = setup();
    await e.t.warm();
    e.page.ask = () => new Promise(() => {});
    const p = e.t.ask({ id: 'a', text: 'p' });
    p.catch(() => {});
    await flush();
    e.wins[0].emit('closed');
    expect(await codeOf(p)).toBe('QUICK_WINDOW_GONE');
    expect(e.t.ready()).toBe(false);
  });

  it('socket down → waits 15 s, then one reload (cookies injected first), then the ask runs', async () => {
    const e = setup({ onReload: (env) => { env.sockOpen = true; } });
    await e.t.warm();
    e.page.ask = () => ({ ok: false, code: 'QUICK_SOCKET_DOWN', demux: true });
    expect(await codeOf(e.t.ask({ id: 'a', text: 'p' }))).toBe('QUICK_SOCKET_DOWN');
    e.page.ask = () => ({ ok: true, text: 'back', segments: 1, demux: true });
    e.sockOpen = false;
    e.order.length = 0;
    const p = e.t.ask({ id: 'b', text: 'p' });
    await vi.advanceTimersByTimeAsync(14000);
    expect(e.wins[0].webContents.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toEqual({ text: 'back', segments: 1 });
    expect(e.wins[0].webContents.reload).toHaveBeenCalledTimes(1);
    expect(e.order).toEqual(['inject', 'reload:hidden']);
    expect(e.wins).toHaveLength(1);
  });

  it('socket still down after the reload → QUICK_SOCKET_DOWN', async () => {
    const e = setup();
    await e.t.warm();
    e.page.ask = () => ({ ok: false, code: 'QUICK_SOCKET_DOWN', demux: true });
    await codeOf(e.t.ask({ id: 'a', text: 'p' }));
    e.sockOpen = false;
    const p = e.t.ask({ id: 'b', text: 'p' });
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(15000 + 46000);
    expect(await codeOf(p)).toBe('QUICK_SOCKET_DOWN');
  });

  it('origin guard: non-QuickSight host → QUICK_LOAD_FAILED without a bridge ask (AC28)', async () => {
    const e = setup();
    await e.t.warm();
    e.wins[0].url = 'https://evil.example/';
    expect(await codeOf(e.t.ask({ id: 'a', text: 'p' }))).toBe('QUICK_LOAD_FAILED');
    expect(jsCalls(e, '.ask(')).toHaveLength(0);
    expect(e.t.ready()).toBe(false);
    expect(e.logs.some(([l, m]) => l === 'warn' && m.includes('host=evil.example'))).toBe(true);
  });

  it('apex host: navigation allowed, but no setTemplate during the ready poll and ask rejects without a bridge call', async () => {
    const e = setup();
    e.land = () => 'https://quicksight.aws.amazon.com/sn/start';
    const p = e.t.warm();
    p.catch(() => {});
    await flush();
    const ev = { preventDefault: vi.fn() };
    e.wins[0].webContents.emit('will-navigate', ev, 'https://quicksight.aws.amazon.com/sn/start');
    expect(ev.preventDefault).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(46000);
    expect(await codeOf(p)).toBe('QUICK_LOAD_FAILED');
    expect(jsCalls(e, '.setTemplate(')).toHaveLength(0);
    expect(jsCalls(e, '.state()')).toHaveLength(0);

    const e2 = setup();
    await e2.t.warm();
    e2.wins[0].url = 'https://quicksight.aws.amazon.com/sn/start';
    expect(await codeOf(e2.t.ask({ id: 'a', text: 'p' }))).toBe('QUICK_LOAD_FAILED');
    expect(jsCalls(e2, '.ask(')).toHaveLength(0);
  });

  it('cancel is best effort and JSON-encodes the id', async () => {
    const e = setup();
    await e.t.warm();
    e.page.cancel = () => { throw new Error('x'); };
    expect(() => e.t.cancel('id"1')).not.toThrow();
    await flush();
    expect(jsCalls(e, '.cancel(')[0]).toContain('.cancel("id\\"1")');
  });
});

describe('navigation guard', () => {
  it('blocks hosts outside NAV_ALLOW_HOSTS (will-navigate and will-redirect), logs each blocked host once', async () => {
    const e = setup();
    await e.t.warm();
    const wc = e.wins[0].webContents;
    const fire = (ev, url) => { const evt = { preventDefault: vi.fn() }; wc.emit(ev, evt, url); return evt.preventDefault.mock.calls.length > 0; };
    expect(fire('will-navigate', 'https://evil.example/')).toBe(true);
    expect(fire('will-redirect', 'https://evil.example/x')).toBe(true);
    expect(fire('will-navigate', 'http://us-east-1.quicksight.aws.amazon.com/')).toBe(true);
    expect(fire('will-redirect', 'https://midway-auth.amazon.com.evil.example/')).toBe(true);
    expect(fire('will-navigate', 'https://us-east-1.quicksight.aws.amazon.com/sn/x')).toBe(false);
    expect(fire('will-redirect', 'https://midway-auth.amazon.com/SSO/redirect')).toBe(false);
    expect(fire('will-navigate', 'https://idp.federate.amazon.com/api')).toBe(false);
    const blocked = e.logs.filter(([l, m]) => l === 'warn' && m.includes('navigation blocked'));
    expect(blocked.map(([, m]) => m)).toEqual([
      '[quick] navigation blocked host=evil.example',
      '[quick] navigation blocked host=us-east-1.quicksight.aws.amazon.com',
      '[quick] navigation blocked host=midway-auth.amazon.com.evil.example',
    ]);
  });

  it('uses event.url when Electron passes a details event', async () => {
    const e = setup();
    await e.t.warm();
    const evt = { url: 'https://evil.example/', preventDefault: vi.fn() };
    e.wins[0].webContents.emit('will-navigate', evt);
    expect(evt.preventDefault).toHaveBeenCalled();
  });
});

describe('idle close (AC27)', () => {
  it('a window that becomes ready and never gets an ask closes 15 min after ready when keepWarm is false', async () => {
    const e = setup();
    await e.t.warm();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1000);
    expect(e.wins[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.ready()).toBe(false);
    expect(e.t.state().window).toBe('none');
  });

  it('keepWarm true re-arms; then keepWarm false + idleCheck → destroyed 15 min after idleCheck', async () => {
    const e = setup();
    e.keepWarm = true;
    await e.t.warm();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS * 2);
    expect(e.wins[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS / 2);
    e.keepWarm = false;
    e.t.idleCheck();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1000);
    expect(e.wins[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(e.wins[0].destroyed).toBe(true);
  });

  it('idleCheck with an active ask does not destroy the window; active→0 re-arms', async () => {
    const e = setup();
    await e.t.warm();
    let release;
    e.page.ask = () => new Promise((r) => { release = r; });
    const p = e.t.ask({ id: 'a', text: 'p' });
    await flush();
    e.t.idleCheck();
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS + 1000);
    expect(e.wins[0].destroyed).toBe(false);
    release({ ok: true, text: 'x', segments: 1, demux: true });
    await p;
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1000);
    expect(e.wins[0].destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(e.wins[0].destroyed).toBe(true);
  });

  it('idleCheck with no window does nothing', () => {
    const e = setup();
    expect(() => e.t.idleCheck()).not.toThrow();
    expect(e.wins).toHaveLength(0);
  });
});

describe('cookie seeding (AC35)', () => {
  it('a rejected inject still lets loadURL run, with one debug line and no warn', async () => {
    const injectCookies = vi.fn(async () => { throw new TypeError('nope'); });
    const e = setup({ injectCookies });
    await e.t.warm();
    expect(e.wins[0].loadURL).toHaveBeenCalledWith(DEFAULT_CHAT_URL);
    const dbg = e.logs.filter(([l, m]) => l === 'debug' && m.includes('cookie inject skipped'));
    expect(dbg.map(([, m]) => m)).toEqual(['[quick] cookie inject skipped reason=TypeError']);
    expect(e.logs.filter(([l]) => l === 'warn')).toHaveLength(0);
  });

  it('a hung inject lets loadURL run after 10 s', async () => {
    const injectCookies = vi.fn(() => new Promise(() => {}));
    const e = setup({ injectCookies });
    const p = e.t.warm();
    await vi.advanceTimersByTimeAsync(9900);
    expect(e.wins[0].loadURL).not.toHaveBeenCalledWith(DEFAULT_CHAT_URL);
    await vi.advanceTimersByTimeAsync(200);
    await p;
    expect(e.wins[0].loadURL).toHaveBeenCalledWith(DEFAULT_CHAT_URL);
    expect(e.logs.filter(([l, m]) => l === 'debug' && m === '[quick] cookie inject skipped reason=timeout')).toHaveLength(1);
    expect(e.logs.filter(([l]) => l === 'warn')).toHaveLength(0);
  });
});

const CAPTURED = { payload: { thread_id: 'T-CAPTURED', wsid: 'WSIDVALUE', private_mode: true, agent_id: 'a1', foo: 'bar' }, sessionKeys: ['wsid'] };

describe('debugger attach', () => {
  const attachErrors = (e) => e.logs.filter(([l, m]) => l === 'error' && m.includes('debugger attach failed')).map(([, m]) => m);

  it("attaches with '1.3' once, primes about:blank, then Page.enable → addScript before the chat loadURL", async () => {
    const e = setup();
    await e.t.warm();
    const w = e.wins[0];
    const dbg = w.webContents.debugger;
    expect(dbg.attach).toHaveBeenCalledTimes(1);
    expect(dbg.attach).toHaveBeenCalledWith('1.3');
    expect(dbg.isAttached).toHaveBeenCalled();
    expect(w.loadURL.mock.calls[0][0]).toBe('about:blank');
    expect(dbg.sendCommand.mock.calls.map((c) => c[0])).toEqual(['Page.enable', 'Page.addScriptToEvaluateOnNewDocument']);
    expect(e.order.indexOf('blank:hidden')).toBeLessThan(e.order.indexOf('addScript:hidden'));
    expect(e.order.indexOf('addScript:hidden')).toBeLessThan(e.order.indexOf('loadURL:hidden'));
    expect(w.loadURL).toHaveBeenLastCalledWith(DEFAULT_CHAT_URL);
    expect(e.t.ready()).toBe(true);
  });

  it('double attach guarded: an already-attached debugger is not attached again', async () => {
    const e = setup({ preAttached: true });
    await e.t.warm();
    const dbg = e.wins[0].webContents.debugger;
    expect(dbg.attach).not.toHaveBeenCalled();
    expect(dbg.sendCommand.mock.calls.map((c) => c[0])).toContain('Page.addScriptToEvaluateOnNewDocument');
    expect(e.t.ready()).toBe(true);
  });

  it('thrown attach (warm) → QUICK_DEBUGGER_ATTACH_FAILED, window torn down, retry starts clean', async () => {
    const e = setup({ attachThrows: true });
    expect(await codeOf(e.t.warm())).toBe('QUICK_DEBUGGER_ATTACH_FAILED');
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.state().window).toBe('none');
    expect(e.t.ready()).toBe(false);
    expect(attachErrors(e)).toEqual(['[quick] debugger attach failed stage=attach reason=Error (QUICK_DEBUGGER_ATTACH_FAILED)']);
    expect(e.logs.some(([, m]) => m.includes('QUICK_BRIDGE_MISSING'))).toBe(false);
    e.attachThrows = false;
    await e.t.warm();
    expect(e.wins).toHaveLength(2);
    expect(e.wins[1].destroyed).toBe(false);
    expect(e.t.ready()).toBe(true);
  });

  it('hung CDP command times out instead of deadlocking; the next ensureReady opens a new window', async () => {
    const e = setup({ cdpHang: 'Page.enable' });
    const p = e.t.warm();
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(ATTACH_TIMEOUT_MS + 100);
    expect(await codeOf(p)).toBe('QUICK_DEBUGGER_ATTACH_FAILED');
    expect(attachErrors(e)).toEqual(['[quick] debugger attach failed stage=enable reason=timeout (QUICK_DEBUGGER_ATTACH_FAILED)']);
    expect(e.wins[0].destroyed).toBe(true);
    const p2 = e.t.ensureReady();
    p2.catch(() => {});
    await flush();
    expect(e.wins).toHaveLength(2);
  });

  it('rejected addScript → QUICK_DEBUGGER_ATTACH_FAILED stage=inject reason=TypeError, window destroyed', async () => {
    const e = setup({ cdpReject: 'Page.addScriptToEvaluateOnNewDocument' });
    expect(await codeOf(e.t.warm())).toBe('QUICK_DEBUGGER_ATTACH_FAILED');
    expect(attachErrors(e)).toEqual(['[quick] debugger attach failed stage=inject reason=TypeError (QUICK_DEBUGGER_ATTACH_FAILED)']);
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.wins[0].webContents.debugger.detach).toHaveBeenCalled();
  });

  it('thrown seed attach (Connect) → {ok:false, code} with a connect failed line; retry succeeds on a fresh seed', async () => {
    const e = setup();
    e.attachThrows = true;
    expect(await e.t.connect({})).toEqual({ ok: false, code: 'QUICK_DEBUGGER_ATTACH_FAILED' });
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.state().connecting).toBe(false);
    expect(e.logs.some(([l, m]) => l === 'warn' && m.startsWith('[quick] connect failed code=QUICK_DEBUGGER_ATTACH_FAILED'))).toBe(true);
    e.attachThrows = false;
    e.page.captured = () => CAPTURED;
    expect(await e.t.connect({})).toMatchObject({ ok: true });
    expect(e.wins[1].opts.show).toBe(true);
    expect(e.wins[1].destroyed).toBe(true);
  });

  it('did-finish-load on about:blank does not trip the bridge check', async () => {
    const e = setup({ injectCookies: vi.fn(() => new Promise(() => {})) });
    e.bridge = false;
    const p = e.t.warm();
    p.catch(() => {});
    await flush();
    expect(e.wins[0].url).toBe('about:blank');
    e.wins[0].webContents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(5600);
    expect(e.t.state().window).toBe('loading');
    expect(e.logs.some(([l, m]) => l === 'error' && m.includes('bridge missing'))).toBe(false);
    e.bridge = true;
    await vi.advanceTimersByTimeAsync(5000);
    await p;
    expect(e.t.ready()).toBe(true);
  });
});

describe('Connect', () => {

  it('success: hidden closed first, visible seed, seed closed before probe, fresh stored with probedWith, probe window kept', async () => {
    const e = setup();
    await e.t.warm();
    const first = e.wins[0];
    e.page.captured = () => CAPTURED;
    e.order.length = 0;
    const r = await e.t.connect({ privateMode: false, agentId: 'agent-77', chatUrl: '' });
    expect(r).toEqual({ ok: true, threadMode: 'fresh' });
    expect(first.destroyed).toBe(true);
    expect(e.order.indexOf('destroy:hidden')).toBeLessThan(e.order.indexOf('new:seed'));
    const seedW = e.wins[1];
    expect(seedW.opts).toMatchObject({ show: true, skipTaskbar: false, width: 1100, height: 800, title: 'Connect Amazon Quick — send any one message' });
    expect(seedW.opts.webPreferences.session).toBe(e.defaultSession);
    expect(seedW.bridgeSrc).toContain('"seed":true');
    expect(e.order.slice(0, 7)).toEqual(['destroy:hidden', 'new:seed', 'attach:1.3', 'blank:seed', 'addScript:seed', 'inject', 'loadURL:seed']);
    expect(e.order.indexOf('destroy:seed')).toBeLessThan(e.order.indexOf('new:hidden'));
    expect(e.wins).toHaveLength(3);
    // probe args
    const probes = jsCalls(e, '.askProbe(').map((s) => JSON.parse(s.slice(s.indexOf('.askProbe(') + 10, -1)));
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({ threadMode: 'fresh', privateMode: false, agentId: 'agent-77', capturedThread: 'T-CAPTURED', text: 'Reply with exactly PONG', timeoutMs: 60000 });
    // stored
    expect(e.credentials.set).toHaveBeenCalledTimes(1);
    const [k, json] = e.credentials.set.mock.calls[0];
    expect(k).toBe(KEY);
    const stored = JSON.parse(json);
    expect(stored.threadMode).toBe('fresh');
    expect(stored.probedWith).toEqual({ privateMode: false, agentSet: true });
    expect(stored.demux).toBe(true);
    expect('capturedThread' in stored).toBe(false);
    expect(json).not.toContain('WSIDVALUE');
    expect(json).not.toContain('agent-77');
    expect(stored.payload.wsid).toBe('');
    expect(validateStoredTemplate(stored).ok).toBe(true);
    // the kept probe window got the stored template
    const lastSet = jsCalls(e, '.setTemplate(').pop();
    expect(lastSet).toContain('"threadMode":"fresh"');
    expect(e.t.ready()).toBe(true);
    expect(e.t.state().connecting).toBe(false);
    expect(e.t.hasTemplate()).toBe(true);
    expect(e.t.templateInfo()).toMatchObject({ threadMode: 'fresh', probedWith: { privateMode: false, agentSet: true } });
    // log: key names only
    const line = e.logs.find(([l, m]) => l === 'info' && m.startsWith('[quick] connected'))[1];
    expect(line).toBe('[quick] connected keys=thread_id,wsid,private_mode,agent_id,foo threadKey=yes sessionKeys=1 threadMode=fresh '
      + 'acceptedThreadSignal=thread demux=yes toggles=private_mode,agent_id probedWith=private:off,agent:set tried=fresh:ok+started+delta+thread+ids types=messagestart,messagecomplete otherTypes=sessionupdate');
    // kept window closes 15 min later when not in a Quick mode (AC27)
    const probeW = e.wins[2];
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS);
    expect(probeW.destroyed).toBe(true);
  });

  it('probe order fresh → omit → template; first pass stored', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    const seen = [];
    e.page.askProbe = (a) => {
      seen.push(a.threadMode);
      if (a.threadMode === 'template') return { ok: true, started: true, sawDelta: true, threadSeen: true, threadChanged: true, types: [], otherTypes: [], demux: true };
      return { ok: false, code: 'QUICK_NO_RESPONSE', started: false, sawDelta: false, types: [], otherTypes: [], demux: true };
    };
    const r = await e.t.connect({ privateMode: true, agentId: '' });
    expect(r).toEqual({ ok: true, threadMode: 'template' });
    expect(seen).toEqual(['fresh', 'omit', 'template']);
    expect(JSON.parse(e.credentials.set.mock.calls[0][1]).threadMode).toBe('template');
    expect(e.wins).toHaveLength(2);
  });

  it('threadKey null runs only omit, and a completed reply passes', async () => {
    const e = setup({ template: false });
    e.page.captured = () => ({ payload: { foo: 'bar', private_mode: true }, sessionKeys: [] });
    const seen = [];
    let idMatched = false;
    e.page.askProbe = (a) => { seen.push(a.threadMode); return { ok: true, started: true, sawDelta: true, threadChanged: false, idMatched, types: [], otherTypes: [], demux: true }; };
    const r = await e.t.connect({});
    expect(r).toEqual({ ok: true, threadMode: 'omit' });
    expect(seen).toEqual(['omit']);
    expect(JSON.parse(e.credentials.set.mock.calls[0][1]).demux).toBe(false);
    expect(e.logs.find(([l, m]) => l === 'info' && m.startsWith('[quick] connected'))[1]).toContain('acceptedThreadSignal=nokey demux=no');
    idMatched = true;
    expect(await e.t.connect({})).toEqual({ ok: true, threadMode: 'omit' });
    expect(JSON.parse(e.credentials.set.mock.calls[1][1]).demux).toBe(true);
  });

  const classify = [
    ['only template ok without signal → QUICK_THREAD_UNSUPPORTED', (a) => (a.threadMode === 'template'
      ? { ok: true, started: true, sawDelta: true, threadChanged: false, titleGenerated: false }
      : { ok: false, code: 'QUICK_INCOMPLETE', started: true, sawDelta: true }), 'QUICK_THREAD_UNSUPPORTED', 3],
    ['all QUICK_INCOMPLETE with deltas → QUICK_PROBE_NO_COMPLETION', () => ({ ok: false, code: 'QUICK_INCOMPLETE', started: false, sawDelta: true }), 'QUICK_PROBE_NO_COMPLETION', 3],
    ['all QUICK_NO_RESPONSE → QUICK_PROBE_NO_REPLY', () => ({ ok: false, code: 'QUICK_NO_RESPONSE', started: false, sawDelta: false }), 'QUICK_PROBE_NO_REPLY', 3],
    ['first QUICK_THROTTLED → stops early', () => ({ ok: false, code: 'QUICK_THROTTLED', started: false, sawDelta: false }), 'QUICK_THROTTLED', 1],
  ];
  for (const [label, probe, code, n] of classify) {
    it(`${label}; nothing stored (AC25)`, async () => {
      const e = setup({ template: false });
      e.page.captured = () => CAPTURED;
      e.page.askProbe = (a) => ({ types: ['messagestart'], otherTypes: ['status'], demux: true, ...probe(a) });
      const r = await e.t.connect({ privateMode: true, agentId: '' });
      expect(r).toEqual({ ok: false, code });
      expect(jsCalls(e, '.askProbe(')).toHaveLength(n);
      expect(e.credentials.set).not.toHaveBeenCalled();
      expect(e.wins[1].destroyed).toBe(true);
      expect(e.t.state()).toMatchObject({ connecting: false, ready: false, window: 'none' });
      expect(e.t.hasTemplate()).toBe(false);
      const line = e.logs.find(([l, m]) => l === 'warn' && m.startsWith('[quick] connect failed'))[1];
      expect(line).toContain(`code=${code}`);
      expect(line).toContain('tried=fresh:');
      expect(line).toContain('types=messagestart');
      expect(line).toContain('otherTypes=status');
      expect(line).toContain('keys=thread_id,wsid,private_mode,agent_id,foo');
      expect(line).toContain('threadKey=yes');
      expect(line).toContain('acceptedThreadSignal=none');
    });
  }

  // Real quick.log transcript: every mode answers, content frames carry no thread id
  // and no request ids; title_generated is the only new-conversation signal.
  const realProbe = (over = {}) => (a) => ({
    ok: true, started: true, sawDelta: true, threadSeen: false, threadChanged: false, idMatched: false,
    titleGenerated: a.threadMode === 'fresh',
    types: ['messagestart', 'textdelta', 'textcomplete', 'messagecomplete'],
    otherTypes: ['task_list_update', 'runs_updated', 'title_generated', 'turn_usage'],
    demux: true, segments: 1, maxGapMs: 0, ...over,
  });

  it('real-log transcript connects in fresh mode on title_generated, demux=no without id echo', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    e.page.askProbe = realProbe();
    expect(await e.t.connect({})).toEqual({ ok: true, threadMode: 'fresh' });
    expect(jsCalls(e, '.askProbe(')).toHaveLength(1);
    const stored = JSON.parse(e.credentials.set.mock.calls[0][1]);
    expect(stored.threadMode).toBe('fresh');
    expect(stored.demux).toBe(false);
    expect(validateStoredTemplate(stored).ok).toBe(true);
    expect(e.t.state().demux).toBe(false);
    const line = e.logs.find(([l, m]) => l === 'info' && m.startsWith('[quick] connected'))[1];
    expect(line).toContain('keys=thread_id,wsid,private_mode,agent_id,foo threadKey=yes sessionKeys=1');
    expect(line).toContain('threadMode=fresh acceptedThreadSignal=title demux=no');
    expect(line).toContain('tried=fresh:ok+started+delta+title');
    expect(line).toContain('types=messagestart,textdelta,textcomplete,messagecomplete');
    expect(line).toContain('otherTypes=task_list_update,runs_updated,title_generated,turn_usage');
  });

  it('real-log transcript with id echo stores demux=yes', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    e.page.askProbe = realProbe({ idMatched: true });
    expect(await e.t.connect({})).toEqual({ ok: true, threadMode: 'fresh' });
    expect(JSON.parse(e.credentials.set.mock.calls[0][1]).demux).toBe(true);
    expect(e.t.state().demux).toBe(true);
    const line = e.logs.find(([l, m]) => l === 'info' && m.startsWith('[quick] connected'))[1];
    expect(line).toContain('acceptedThreadSignal=title demux=yes');
    expect(line).toContain('tried=fresh:ok+started+delta+title+ids');
  });

  it('title only in the omit probe → omit accepted', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    const seen = [];
    const base = realProbe();
    e.page.askProbe = (a) => { seen.push(a.threadMode); return { ...base(a), titleGenerated: a.threadMode === 'omit' }; };
    expect(await e.t.connect({})).toEqual({ ok: true, threadMode: 'omit' });
    expect(seen).toEqual(['fresh', 'omit']);
  });

  it('all modes ok with no signal → connects on fresh with acceptedThreadSignal=none demux=no', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    e.page.askProbe = realProbe({ titleGenerated: false, idMatched: true });
    expect(await e.t.connect({})).toEqual({ ok: true, threadMode: 'fresh' });
    expect(jsCalls(e, '.askProbe(')).toHaveLength(3);
    expect(JSON.parse(e.credentials.set.mock.calls[0][1]).demux).toBe(false);
    expect(e.t.state().demux).toBe(false);
    const line = e.logs.find(([l, m]) => l === 'info' && m.startsWith('[quick] connected'))[1];
    expect(line).toContain('threadMode=fresh acceptedThreadSignal=none demux=no');
    expect(line).toContain('tried=fresh:ok+started+delta+ids,omit:ok+started+delta+ids,template:ok+started+delta+ids');
  });

  it('title only in the template probe is not accepted → QUICK_THREAD_UNSUPPORTED', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    e.page.askProbe = (a) => (a.threadMode === 'template'
      ? realProbe({ titleGenerated: true })(a)
      : { ok: false, code: 'QUICK_NO_RESPONSE', started: false, sawDelta: false, types: [], otherTypes: [], demux: true });
    expect(await e.t.connect({})).toEqual({ ok: false, code: 'QUICK_THREAD_UNSUPPORTED' });
    expect(e.credentials.set).not.toHaveBeenCalled();
    const line = e.logs.find(([l, m]) => l === 'warn' && m.startsWith('[quick] connect failed'))[1];
    expect(line).toContain('acceptedThreadSignal=none');
    expect(line).toContain('template:ok+started+delta+title');
  });

  it('stored template with demux:false keeps the transport at demux=false after warm', async () => {
    const e = setup({ stored: JSON.stringify(storedTemplate({ demux: false })) });
    await e.t.warm();
    expect(e.t.ready()).toBe(true);
    expect(e.t.state().demux).toBe(false);
  });

  it('Connect lock (AC26): warm, ensureReady, cold ask and forget → QUICK_CONNECTING; windows = seed + probe; single flight', async () => {
    const e = setup();
    const p = e.t.connect({});
    await flush();
    expect(e.t.state().connecting).toBe(true);
    expect(await codeOf(e.t.warm())).toBe('QUICK_CONNECTING');
    expect(await codeOf(e.t.ensureReady())).toBe('QUICK_CONNECTING');
    expect(await codeOf(e.t.ask({ id: 'a', text: 'x', coldOk: true }))).toBe('QUICK_CONNECTING');
    expect(await e.t.forget()).toEqual({ ok: false, code: 'QUICK_CONNECTING' });
    expect(e.credentials.delete).not.toHaveBeenCalled();
    expect(e.wins).toHaveLength(1);
    const p2 = e.t.connect({});
    expect(p2).toBe(p);
    expect(e.wins[0].focus).toHaveBeenCalled();
    e.page.captured = () => CAPTURED;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toEqual({ ok: true, threadMode: 'fresh' });
    expect(e.wins).toHaveLength(2);
    expect(e.t.state().connecting).toBe(false);
  });

  it('captured() polling on a non-QuickSight host returns nothing', async () => {
    const e = setup({ template: false });
    e.land = () => 'https://evil.example/';
    e.page.captured = () => CAPTURED;
    const p = e.t.connect({});
    await vi.advanceTimersByTimeAsync(5000);
    expect(jsCalls(e, '.captured()')).toHaveLength(0);
    e.wins[0].emit('closed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toEqual({ ok: false, code: 'QUICK_CONNECT_CANCELLED' });
  });

  it('user closes the seed window → QUICK_CONNECT_CANCELLED, connecting cleared', async () => {
    const e = setup({ template: false });
    const p = e.t.connect({});
    await vi.advanceTimersByTimeAsync(3000);
    e.wins[0].emit('closed');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toEqual({ ok: false, code: 'QUICK_CONNECT_CANCELLED' });
    expect(e.t.state().connecting).toBe(false);
    expect(e.credentials.set).not.toHaveBeenCalled();
  });

  it('5 min without a message → QUICK_CONNECT_TIMEOUT, seed destroyed, connecting cleared', async () => {
    const e = setup({ template: false });
    const p = e.t.connect({});
    await vi.advanceTimersByTimeAsync(300000 + 1000);
    expect(await p).toEqual({ ok: false, code: 'QUICK_CONNECT_TIMEOUT' });
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.state().connecting).toBe(false);
  });

  it('invalid captured payload → QUICK_TEMPLATE_INVALID', async () => {
    const e = setup({ template: false });
    e.page.captured = () => ({ payload: {}, sessionKeys: [] });
    expect(await e.t.connect({})).toEqual({ ok: false, code: 'QUICK_TEMPLATE_INVALID' });
    expect(e.wins).toHaveLength(1);
    expect(e.t.state().connecting).toBe(false);
  });

  it('probe window that hits an SSO wall → QUICK_AUTH, nothing stored', async () => {
    const e = setup({ template: false });
    e.page.captured = () => CAPTURED;
    let n = 0;
    e.land = (u) => (++n === 1 ? u : 'https://midway-auth.amazon.com/SSO/redirect');
    const p = e.t.connect({});
    // 20 s on the wall, one clean retry, 20 s more, then QUICK_AUTH.
    await vi.advanceTimersByTimeAsync(43000);
    expect(await p).toEqual({ ok: false, code: 'QUICK_AUTH' });
    expect(e.credentials.set).not.toHaveBeenCalled();
    expect(e.wins[1].destroyed).toBe(true);
  });
});

describe('forget / reloadTemplate / state', () => {
  it('forget deletes the credential, destroys the window and clears hasTemplate', async () => {
    const e = setup();
    await e.t.warm();
    expect(await e.t.forget()).toEqual({ ok: true });
    expect(e.credentials.delete).toHaveBeenCalledWith(KEY);
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.hasTemplate()).toBe(false);
    expect(e.t.templateInfo()).toBeNull();
  });

  it('reloadTemplate refreshes hasTemplate from list and re-sends setTemplate when ready', async () => {
    const e = setup();
    expect(e.t.hasTemplate()).toBe(true);
    await e.t.warm();
    await e.t.reloadTemplate();
    expect(e.credentials.list).toHaveBeenCalledTimes(2);
    expect(jsCalls(e, '.setTemplate(')).toHaveLength(2);
  });

  it('close destroys the hidden window', async () => {
    const e = setup();
    await e.t.warm();
    e.t.close();
    expect(e.wins[0].destroyed).toBe(true);
    expect(e.t.ready()).toBe(false);
  });

  it('state() shape', async () => {
    const e = setup();
    expect(Object.keys(e.t.state()).sort()).toEqual(['activeAsks', 'connecting', 'demux', 'env', 'ready', 'socket', 'window']);
  });
});
