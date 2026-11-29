// tests/relay-reconcile-expire.test.js — offsite follow-up F5 (design §B17, AC21):
// relay_reconcile_apply.expireStalePending backs up the full pending document first, then
// marks pending items staged more than 14 days ago as expired. A backup failure changes nothing.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const tmpDir = path.join(os.tmpdir(), 'rr-expire-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const apply = require('../src/scrapers/relay_reconcile_apply');
const realStore = require('../src/store');

const DAY = 86400000;
const NOW = Date.parse('2026-11-28T15:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

function fakeStore(initial, opts = {}) {
  const data = JSON.parse(JSON.stringify(initial));
  const saves = [];
  return {
    data, saves,
    load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d),
    save: (k, v) => {
      if (opts.failBackup && k === 'relayReconcilePendingBackup') throw new Error('EPERM');
      saves.push(k); data[k] = JSON.parse(JSON.stringify(v));
    },
  };
}
const doc = () => ({ items: [
  { id: 'old1', equipmentId: 'U1', state: 'pending', stagedAt: iso(NOW - 20 * DAY), text: 'a' },
  { id: 'old2', equipmentId: 'U2', state: 'pending', stagedAt: iso(NOW - 15 * DAY), text: 'b' },
  { id: 'young', equipmentId: 'U3', state: 'pending', stagedAt: iso(NOW - 2 * DAY), text: 'c' },
  { id: 'posted', equipmentId: 'U4', state: 'posted', stagedAt: iso(NOW - 30 * DAY), text: 'd' },
  { id: 'bad', equipmentId: 'U5', state: 'pending', stagedAt: 'not a date', text: 'e' },
] });

describe('expireStalePending', () => {
  it('relayReconcilePendingBackup is registered in the store REGISTRY', () => {
    expect(typeof realStore.REGISTRY.relayReconcilePendingBackup).toBe('function');
    expect(path.basename(realStore.REGISTRY.relayReconcilePendingBackup())).toBe('relay_reconcile_pending.backup.json');
  });

  it('backup first (full pre-change doc), then > 14 d pending items expire; others untouched', () => {
    const store = fakeStore({ relayReconcilePending: doc() });
    const notifyRenderer = vi.fn();
    const r = apply.expireStalePending({ now: NOW }, { store, notifyRenderer });
    expect(r).toEqual({ expired: 2 });
    expect(store.saves).toEqual(['relayReconcilePendingBackup', 'relayReconcilePending']);
    expect(store.data.relayReconcilePendingBackup).toMatchObject({ savedAt: iso(NOW), reason: 'expire-by-age' });
    expect(store.data.relayReconcilePendingBackup.doc).toEqual(doc());
    const by = Object.fromEntries(store.data.relayReconcilePending.items.map((it) => [it.id, it]));
    for (const id of ['old1', 'old2']) expect(by[id]).toMatchObject({ state: 'expired', expiredAt: iso(NOW), expireReason: 'age', text: by[id].text });
    expect(by.young.state).toBe('pending');
    expect(by.posted.state).toBe('posted');
    expect(by.bad.state).toBe('pending');
    expect(store.data.relayReconcilePending.items).toHaveLength(5);
    expect(notifyRenderer).toHaveBeenCalledTimes(1);
  });

  it('idempotent: a second run expires nothing and writes nothing', () => {
    const store = fakeStore({ relayReconcilePending: doc() });
    apply.expireStalePending({ now: NOW }, { store, notifyRenderer() {} });
    store.saves.length = 0;
    expect(apply.expireStalePending({ now: NOW }, { store, notifyRenderer() {} })).toEqual({ expired: 0 });
    expect(store.saves).toEqual([]);
  });

  it('maxAgeMs is honoured', () => {
    const store = fakeStore({ relayReconcilePending: doc() });
    expect(apply.expireStalePending({ now: NOW, maxAgeMs: DAY }, { store, notifyRenderer() {} })).toEqual({ expired: 3 });
  });

  it('backup throw -> { expired: 0, error: BACKUP_FAILED } and no change', () => {
    const store = fakeStore({ relayReconcilePending: doc() }, { failBackup: true });
    const notifyRenderer = vi.fn();
    expect(apply.expireStalePending({ now: NOW }, { store, notifyRenderer })).toEqual({ expired: 0, error: 'BACKUP_FAILED' });
    expect(store.saves).toEqual([]);
    expect(store.data.relayReconcilePending).toEqual(doc());
    expect(notifyRenderer).not.toHaveBeenCalled();
  });

  it('missing doc / nothing stale -> { expired: 0 }, no backup', () => {
    const empty = fakeStore({});
    expect(apply.expireStalePending({ now: NOW }, { store: empty })).toEqual({ expired: 0 });
    expect(empty.saves).toEqual([]);
    const fresh = fakeStore({ relayReconcilePending: { items: [{ id: 'y', state: 'pending', stagedAt: iso(NOW - DAY) }] } });
    expect(apply.expireStalePending({ now: NOW }, { store: fresh })).toEqual({ expired: 0 });
    expect(fresh.saves).toEqual([]);
  });
});
