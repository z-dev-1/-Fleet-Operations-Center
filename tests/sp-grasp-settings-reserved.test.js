// Other settings writers (load-then-save) must not clobber settings.sharepoint.
import { describe, it, expect, afterAll } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-set-'));
require('../src/config/paths').setDataDir(tmp);
const store = require('../src/store');
afterAll(() => { try { fs.rmSync(tmp, { recursive: true }); } catch (_) {} });

describe('email:set-test-mode keeps settings.sharepoint', () => {
  it('graspWriteApproved stays true', () => {
    const safe = require('../src/ipc/_safe');
    const handlers = {}; const orig = safe.handle;
    const mod = require.resolve('../src/ipc/misc');
    delete require.cache[mod];
    safe.handle = (ch, fn) => { handlers[ch] = fn; };
    try { require('../src/ipc/misc').registerMiscIPC({ sendToWindow() {}, getMainWindow: () => null }); }
    finally { safe.handle = orig; delete require.cache[mod]; }
    store.save('settings', { sharepoint: { transport: 'grasp', graspWriteApproved: true, lastRun: { at: 'x' } } });
    handlers['email:set-test-mode']({}, true);
    const s = store.load('settings', {});
    expect(s.emailTestMode).toBe(true);
    expect(s.sharepoint).toEqual({ transport: 'grasp', graspWriteApproved: true, lastRun: { at: 'x' } });
  });
});
