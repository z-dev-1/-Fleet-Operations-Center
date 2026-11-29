// tests/preload-unsubscribe.test.js — every on*() bridge method in preload.js
// returns a cleanup function that removes the exact ipcRenderer listener it
// added (renderer listener-leak fix, perf A2). electron is a stub with a
// counting ipcRenderer; contextBridge.exposeInMainWorld records the APIs.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PRELOAD = path.join(__dirname, '..', 'preload.js');

const listeners = new Map(); // channel -> handler[]
const ipcRenderer = {
  on(ch, h) { if (!listeners.has(ch)) listeners.set(ch, []); listeners.get(ch).push(h); return ipcRenderer; },
  once(ch, h) { return ipcRenderer.on(ch, h); },
  removeListener(ch, h) { const a = listeners.get(ch) || []; const i = a.indexOf(h); if (i >= 0) a.splice(i, 1); return ipcRenderer; },
  removeAllListeners(ch) { listeners.delete(ch); return ipcRenderer; },
  invoke: async () => undefined,
  send() {},
  sendSync() {},
};
const count = (ch) => (listeners.get(ch) || []).length;
const total = () => [...listeners.values()].reduce((n, a) => n + a.length, 0);
const emit = (ch, ...args) => (listeners.get(ch) || []).slice().forEach((h) => h({}, ...args));

const exposed = {};
let electronPath;
let prevElectron;

beforeAll(() => {
  electronPath = require.resolve('electron');
  prevElectron = require.cache[electronPath];
  require.cache[electronPath] = {
    id: electronPath, filename: electronPath, loaded: true,
    exports: { ipcRenderer, contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } }, webFrame: {} },
  };
  delete require.cache[PRELOAD];
  require(PRELOAD);
});

afterAll(() => {
  delete require.cache[PRELOAD];
  if (prevElectron) require.cache[electronPath] = prevElectron; else delete require.cache[electronPath];
});

describe('preload on*() bridge methods return a working unsubscribe', () => {
  it('fleet.onNotesUpdated: adds one notes:updated listener, delivers data, and the off-fn removes it', () => {
    const got = [];
    const before = count('notes:updated');
    const off = exposed.fleet.onNotesUpdated((d) => got.push(d));
    expect(typeof off).toBe('function');
    expect(count('notes:updated')).toBe(before + 1);
    emit('notes:updated', { unitId: 'U1', timeline: 'x' });
    expect(got).toEqual([{ unitId: 'U1', timeline: 'x' }]);
    off();
    expect(count('notes:updated')).toBe(before);
    emit('notes:updated', { unitId: 'U1' });
    expect(got.length).toBe(1);
  });

  it('subscribe/unsubscribe 50 times leaves zero notes:updated listeners', () => {
    const before = count('notes:updated');
    for (let i = 0; i < 50; i++) exposed.fleet.onNotesUpdated(() => {})();
    expect(count('notes:updated')).toBe(before);
  });

  it('bubble.onOpacityChanged and fleet.onMidwayStatus now return off-fns (previously returned nothing usable)', () => {
    const seen = [];
    const offO = exposed.bubble.onOpacityChanged((v) => seen.push(v));
    emit('bubble:opacity-changed', 0.7);
    expect(seen).toEqual([0.7]);
    expect(typeof offO).toBe('function');
    offO();
    expect(count('bubble:opacity-changed')).toBe(0);

    const st = [];
    const offM = exposed.fleet.onMidwayStatus((d) => st.push(d.status));
    emit('app:midway-renewing', {}); emit('app:midway-renewed', {}); emit('app:midway-expired', {});
    expect(st).toEqual(['renewing', 'renewed', 'expired']);
    offM();
    expect(count('app:midway-renewing') + count('app:midway-renewed') + count('app:midway-expired')).toBe(0);
  });

  it('every exposed on[A-Z]* method returns a function that removes all listeners it added', () => {
    const checked = [];
    for (const [ns, api] of Object.entries(exposed)) {
      for (const [k, fn] of Object.entries(api || {})) {
        if (!/^on[A-Z]/.test(k) || typeof fn !== 'function') continue;
        const before = total();
        const off = fn(() => {});
        const added = total() - before;
        if (added === 0) continue; // not an IPC subscription
        expect(typeof off, ns + '.' + k).toBe('function');
        off();
        expect(total(), ns + '.' + k).toBe(before);
        checked.push(ns + '.' + k);
      }
    }
    expect(checked).toContain('fleet.onNotesUpdated');
    expect(checked.length).toBeGreaterThan(20);
  });
});
