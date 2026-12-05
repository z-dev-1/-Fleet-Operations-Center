// New store key + reserved settings key + DEVICE_KEYS registration.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-store-'));
require('../src/config/paths').setDataDir(tmp);
const store = require('../src/store');
afterAll(() => { try { fs.rmSync(tmp, { recursive: true }); } catch (_) {} });

describe('spGraspIds store key', () => {
  it('is registered, resolves under the data dir, and is not a SQLite key', () => {
    expect(typeof store.REGISTRY.spGraspIds).toBe('function');
    expect(store.REGISTRY.spGraspIds()).toBe(path.join(tmp, 'sp-grasp-ids.json'));
    expect(store.SQLITE_KEYS.has('spGraspIds')).toBe(false);
  });
  it('save / load round trip does not throw', () => {
    expect(() => store.save('spGraspIds', { '/sites/x/y/z.xlsx': { siteId: 's', driveId: 'd', itemId: 'i' } })).not.toThrow();
    expect(store.load('spGraspIds', {})['/sites/x/y/z.xlsx'].itemId).toBe('i');
  });
  it('is device-local (in DEVICE_KEYS, not shared)', () => {
    const se = require('../src/cluster/sync-engine');
    expect(se.DEVICE_KEYS).toContain('spGraspIds');
    expect(se.isShared('spGraspIds')).toBe(false);
  });
});

describe('settings.sharepoint is reserved and survives other settings writers', () => {
  it('settings:save of the sharepoint key throws ConfigError', async () => {
    const handlers = {};
    const safe = require('../src/ipc/_safe');
    const orig = safe.handle;
    const mod = require.resolve('../src/ipc/settings');
    delete require.cache[mod];
    safe.handle = (ch, fn) => { handlers[ch] = fn; };
    try {
      require('../src/ipc/settings').registerSettingsIPC({ sendToWindow() {} });
    } finally { safe.handle = orig; delete require.cache[mod]; }
    expect(typeof handlers['settings:save']).toBe('function');
    await expect(Promise.resolve().then(() => handlers['settings:save']({}, 'sharepoint', { transport: 'grasp', graspWriteApproved: true }))).rejects.toThrow(/reserved/);
  });
  it('store.update merges keep graspWriteApproved and lastRun', () => {
    store.save('settings', { sharepoint: { transport: 'auto', graspWriteApproved: true, lastRun: { at: 'x' } }, other: 1 });
    store.update('settings', (s) => { s.sharepoint = Object.assign({}, s.sharepoint, { transport: 'grasp' }); return s; }, {});
    expect(store.load('settings', {}).sharepoint).toEqual({ transport: 'grasp', graspWriteApproved: true, lastRun: { at: 'x' } });
  });
});
