// tests/credentials-reserved-key.test.js — AC34 (IPC half): renderer IPC can
// neither write nor delete the main-process-only `quickChatTemplate` key.
// Harness: require.cache injection (tests/aap-escalation-ipc.test.js), never
// vi.mock. The REAL src/ipc/_safe.js wrapper runs, so a reserved-key call
// resolves { ok:false, code:'CONFIG_ERROR' } instead of rejecting.
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const handlers = {};
const saved = new Map();
function injectFake(relPath, exportsObj) {
  const resolved = require.resolve(relPath);
  if (!saved.has(resolved)) saved.set(resolved, require.cache[resolved]);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj };
}

const fakeCreds = { set: vi.fn(async () => {}), delete: vi.fn(async () => {}), get: vi.fn(async () => null), list: () => [] };
injectFake('electron', { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, BrowserWindow: function () {} });
injectFake('../src/security/credentials', fakeCreds);

const credIpcPath = require.resolve('../src/ipc/credentials');
const prevCredIpc = require.cache[credIpcPath];
delete require.cache[credIpcPath];
const credIpc = require('../src/ipc/credentials');
credIpc.registerCredentialIPC();

afterAll(() => {
  delete require.cache[credIpcPath];
  if (prevCredIpc) require.cache[credIpcPath] = prevCredIpc;
  for (const [resolved, prev] of saved) {
    if (prev) require.cache[resolved] = prev; else delete require.cache[resolved];
  }
});

beforeEach(() => { fakeCreds.set.mockClear(); fakeCreds.delete.mockClear(); });

const e = {};

describe('credentials IPC reserved-key guard', () => {
  it('exports RESERVED_KEYS with quickChatTemplate and _rejectReserved', () => {
    expect(credIpc.RESERVED_KEYS.has('quickChatTemplate')).toBe(true);
    expect(() => credIpc._rejectReserved('quickChatTemplate')).toThrow('reserved key');
    expect(() => credIpc._rejectReserved('vendor.paccar.username')).not.toThrow();
  });

  it('credentials:set naming quickChatTemplate resolves CONFIG_ERROR and writes nothing', async () => {
    const r = await handlers['credentials:set'](e, 'quickChatTemplate', 'x');
    expect(r).toMatchObject({ ok: false, code: 'CONFIG_ERROR' });
    expect(fakeCreds.set).not.toHaveBeenCalled();
  });

  it('credentials:save naming quickChatTemplate resolves CONFIG_ERROR and writes nothing', async () => {
    const r = await handlers['credentials:save'](e, { key: 'quickChatTemplate', value: 'x' });
    expect(r).toMatchObject({ ok: false, code: 'CONFIG_ERROR' });
    expect(fakeCreds.set).not.toHaveBeenCalled();
  });

  it('credentials:delete naming quickChatTemplate resolves CONFIG_ERROR and deletes nothing', async () => {
    const r = await handlers['credentials:delete'](e, 'quickChatTemplate');
    expect(r).toMatchObject({ ok: false, code: 'CONFIG_ERROR' });
    expect(fakeCreds.delete).not.toHaveBeenCalled();
  });

  it('other keys behave as before', async () => {
    const r = await handlers['credentials:set'](e, 'vendor.paccar.username', 'x');
    expect(r).toEqual({ ok: true });
    expect(fakeCreds.set).toHaveBeenCalledTimes(1);
    expect(fakeCreds.set).toHaveBeenCalledWith('vendor.paccar.username', 'x');
  });
});
