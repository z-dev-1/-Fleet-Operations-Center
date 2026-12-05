// Transport selection, fallback rules and loop semantics in pushToSharePoint(). No electron, no GRASP process:
// a fake BrowserWindow and a fake grasp/sharepoint module are injected through require.cache.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-sel-'));
require('../src/config/paths').setDataDir(tmp);
const { GraspError } = require('../src/grasp/client');

const inject = (rel, exp) => { const p = require.resolve(rel); require.cache[p] = { id: p, filename: p, loaded: true, exports: exp }; };
const PATHS = ['/sites/AFP-FAS/Shared Documents/Folder/SecretBookA.xlsx', '/sites/AFP-FAS/Shared Documents/Folder/SecretBookB.xlsx', '/sites/AFP-FAS/Shared Documents/Folder/SecretBookC.xlsx'];
const wbCfg = (i) => ({ name: 'SecretBook' + 'ABC'[i], path: PATHS[i], headerRow: 16, carriers: [{ code: 'OP' + i, sheet: 'sheet1' }] });
const unitsFor = (n) => Array.from({ length: n }, (_, i) => ({ op: 'OP' + i, id: 'U' + i, atsState: 'Unavailable' }));

let env, sp, fake, realSetTimeout;
function makeEnv() {
  const e = { windows: 0, browserPush: 0, browserVerify: 0, digest: 0, authFail: false, push: null, verify: null };
  class BW {
    constructor() { e.windows++; this.h = {}; this.webContents = { on: (ev, fn) => { this.h[ev] = fn; }, executeJavaScript: async (s) => e.exec(s) }; }
    loadURL(u) { setImmediate(() => { if (e.authFail && /\/sites\/AFP-FAS$/.test(u)) { this.h['did-fail-load'] && this.h['did-fail-load'](null, -2, 'fail'); return; } this.h['did-navigate'] && this.h['did-navigate'](null, u); this.h['did-finish-load'] && this.h['did-finish-load'](); }); }
    close() {}
  }
  e.exec = async (s) => {
    if (s.includes('contextinfo')) { e.digest++; return 'DIGEST'; }
    if (s.includes(';spVerifyWorkbook(')) { e.browserVerify++; return e.verify ? e.verify() : okVerify(); }
    if (s.includes(';spPushWorksheet(')) { e.browserPush++; return e.push ? e.push() : { pushed: 1, updated: 0, errors: 0, log: ['b'] }; }
    return null;
  };
  e.BW = BW;
  return e;
}
const okVerify = () => ({ ok: true, sheets: [{ sheetName: 'sheet1', found: true, dataRows: 1, expectedMissing: [] }], errors: [], log: [] });

function makeFakeSp(over) {
  const f = {
    setting: 'auto', approved: true, ready: async () => {}, push: async () => ({ pushed: 1, updated: 0, errors: 0, log: ['g'] }), verify: async () => okVerify(),
    calls: { ensureReady: 0, push: 0, verify: 0, lastRun: [], begin: 0, end: 0 },
  };
  Object.assign(f, over);
  f.api = {
    getTransportSetting: () => f.setting, isWriteApproved: () => f.approved,
    ensureReady: async (wb) => { f.calls.ensureReady++; f.firstWb = wb; return f.ready(); },
    pushWorkbook: async (wb, sheets, o) => { f.calls.push++; return f.push(wb, sheets, o); },
    verifyWorkbook: async (wb, vs) => { f.calls.verify++; return f.verify(wb, vs); },
    beginRun: () => { f.calls.begin++; }, endRun: () => { f.calls.end++; }, setActiveTransport() {},
    saveLastRun: (r) => f.calls.lastRun.push(Object.assign({}, r)),
  };
  return f;
}

async function run(nWb, units) {
  fs.writeFileSync(require('../src/config/paths').P.spConfig, JSON.stringify(Array.from({ length: nWb }, (_, i) => wbCfg(i))));
  const logs = [];
  const R = await sp.pushToSharePoint(units || unitsFor(nWb), (m, t) => logs.push(String(m)));
  return { R, logs };
}

beforeEach(() => {
  realSetTimeout = global.setTimeout;
  // collapse the app's own settle/backoff delays (1.5 s auth, 2.5-6 s verify, 3 s retry); keep the long guards
  global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 1000 && ms < 10000 ? 0 : ms, ...a);
  env = makeEnv();
  inject('electron', { BrowserWindow: env.BW, session: { defaultSession: {} } });
  fake = makeFakeSp(); inject('../src/grasp/sharepoint', { getGraspSp: () => fake.api, createGraspSp() {} });
  delete require.cache[require.resolve('../src/scrapers/sharepoint_push')];
  sp = require('../src/scrapers/sharepoint_push');
});
afterEach(() => { global.setTimeout = realSetTimeout; });

describe('transport = grasp / auto, approved', () => {
  it('uses GRASP only: no browser window, verify through GRASP, status ok, same result keys', async () => {
    const { R, logs } = await run(1);
    expect(env.windows).toBe(0);
    expect(fake.calls.push).toBe(1); expect(fake.calls.verify).toBe(1);
    expect(R.status).toBe('ok'); expect(R.ok).toBe(true);
    expect(Object.keys(R).sort()).toEqual(Object.keys(sp._newSpResult()).sort());
    expect(logs.some((l) => /\[SP Push\] transport=grasp fellBack=false code=none/.test(l))).toBe(true);
    expect(fake.calls.lastRun[0]).toMatchObject({ transport: 'grasp', fellBack: false });
    expect(fake.calls.begin).toBe(1); expect(fake.calls.end).toBe(1);
  });
  it('ensureReady is given the first configured workbook (capability probe)', async () => {
    await run(1);
    expect(fake.firstWb.path).toBe(PATHS[0]);
  });
  it('grasp mode never touches the browser even when GRASP calls fail', async () => {
    fake.setting = 'grasp'; fake.push = async () => { throw new GraspError('GRASP_TIMEOUT', 'x'); };
    const { R } = await run(1);
    expect(env.windows).toBe(0);
    expect(R.workbooks[0].status).toBe('failed');
    expect(R.status).toBe('failed');
  });
});

describe('transport = browser', () => {
  it('never calls GRASP write/ready/verify, runs the browser prelude once', async () => {
    fake.setting = 'browser';
    const { R, logs } = await run(1);
    expect(fake.calls.ensureReady + fake.calls.push + fake.calls.verify).toBe(0);
    expect(env.digest).toBe(1); expect(env.browserPush).toBe(1); expect(env.browserVerify).toBe(1);
    expect(R.status).toBe('ok');
    expect(logs.some((l) => /transport=browser fellBack=false/.test(l))).toBe(true);
  });
});

describe('approval gate', () => {
  it('auto + not approved: browser, no GRASP calls, reason logged', async () => {
    fake.approved = false;
    const { R, logs } = await run(1);
    expect(fake.calls.ensureReady + fake.calls.push).toBe(0);
    expect(env.browserPush).toBe(1);
    expect(R.status).toBe('ok');
    expect(logs.some((l) => /reason=not-approved/.test(l))).toBe(true);
    expect(logs.some((l) => /code=SP_NOT_APPROVED/.test(l))).toBe(true);
  });
  it('grasp + not approved: failed with SP_NOT_APPROVED, nothing written anywhere', async () => {
    fake.approved = false; fake.setting = 'grasp';
    const { R } = await run(1);
    expect(R.status).toBe('failed'); expect(R.errors).toEqual(['grasp: SP_NOT_APPROVED']);
    expect(env.windows).toBe(0); expect(fake.calls.push).toBe(0);
  });
});

describe('ensureReady failures', () => {
  it.each(['GRASP_BINARY_MISSING', 'GRASP_AUTH', 'GRASP_TOOL_ERROR', 'GRASP_PROTOCOL', 'GRASP_INIT_FAILED'])('auto: %s sends the whole run to the browser', async (code) => {
    fake.ready = async () => { throw new GraspError(code, 'ready'); };
    const { R, logs } = await run(2);
    expect(fake.calls.push).toBe(0);
    expect(env.browserPush).toBe(2);
    expect(R.status).toBe('ok');
    expect(logs.some((l) => l.includes('fellBack=true code=' + code))).toBe(true);
    expect(fake.calls.lastRun[0]).toMatchObject({ transport: 'browser', fellBack: true, code });
  });
  it('grasp mode: GRASP_AUTH is auth-failed, anything else failed, browser untouched', async () => {
    fake.setting = 'grasp';
    fake.ready = async () => { throw new GraspError('GRASP_AUTH', 'ready'); };
    let { R } = await run(1);
    expect(R.status).toBe('auth-failed'); expect(R.errors).toEqual(['grasp: GRASP_AUTH']);
    fake.ready = async () => { throw new GraspError('GRASP_SPAWN_FAILED', 'ready'); };
    ({ R } = await run(1));
    expect(R.status).toBe('failed'); expect(R.errors).toEqual(['grasp: GRASP_SPAWN_FAILED']);
    expect(env.windows).toBe(0);
  });
});

describe('mid-run fallback (auto)', () => {
  it.each(['GRASP_TIMEOUT', 'GRASP_CRASH', 'GRASP_AUTH', 'GRASP_SPAWN_FAILED', 'GRASP_INIT_FAILED', 'GRASP_BINARY_MISSING'])('%s before any upload switches to the browser; prelude once; counters once', async (code) => {
    fake.push = async () => { throw new GraspError(code, 'x'); };
    const { R } = await run(2);
    expect(env.digest).toBe(1);                       // ensureSpAuth/getDigest once for the switch
    expect(env.browserPush).toBe(2);                  // this workbook and the next
    expect(R.workbooksAttempted).toBe(2); expect(R.sheetsAttempted).toBe(2);
    expect(R.status).toBe('ok');
    expect(fake.calls.lastRun[0]).toMatchObject({ transport: 'browser', fellBack: true, code });
  });
  it('a failing browser prelude on the switch ends the run like today (auth-failed / digest-failed)', async () => {
    fake.push = async () => { throw new GraspError('GRASP_TIMEOUT', 'x'); };
    env.authFail = true;
    const { R } = await run(1);
    expect(R.status).toBe('auth-failed');
    expect(R.errors[0]).toMatch(/^auth:/);
  });
  it.each(['SP_EDIT_FAILED', 'SP_WORKBOOK_CHANGED', 'GRASP_TOOL_ERROR', 'GRASP_PROTOCOL', 'SP_FILE_NOT_FOUND', 'SP_AMBIGUOUS', 'SP_BACKUP_FAILED', 'SP_SIZE_LIMIT', 'GRASP_RATE_LIMIT'])('%s does not fall back; the next workbook continues on GRASP', async (code) => {
    let n = 0;
    fake.push = async () => { n++; if (n === 1) throw new GraspError(code, 'x'); return { pushed: 1, updated: 0, errors: 0, log: [] }; };
    const { R } = await run(2);
    expect(env.windows).toBe(0);
    expect(R.workbooks[0]).toMatchObject({ status: 'failed', error: code });
    expect(R.workbooks[1].status).toBe('verified');
    expect(R.status).toBe('partial-failure');
  });
  it('no fallback once an upload started, even for an eligible code; the rest is not attempted', async () => {
    let n = 0;
    fake.push = async (wb, s, o) => {
      n++;
      if (n === 1) { o.run.uploadsStarted++; return { pushed: 1, updated: 0, errors: 0, log: [] }; }
      throw new GraspError('GRASP_TIMEOUT', 'x');
    };
    const { R } = await run(3);
    expect(env.windows).toBe(0);
    expect(R.workbooks.map((w) => w.status)).toEqual(['verified', 'failed', 'failed']);
    expect(R.workbooks[1].error).toBe('GRASP_TIMEOUT');
    expect(R.workbooks[2].error).toBe('not attempted');
    expect(fake.calls.push).toBe(2);
  });
});

describe('upload outcomes in the loop', () => {
  it('unknown outcome: read-back verify runs; verified ends verified, the rest is not attempted', async () => {
    fake.push = async (wb, s, o) => { o.run.uploadsStarted++; return { pushed: 1, updated: 0, errors: 0, log: [], uploadOutcomeUnknown: true }; };
    const { R } = await run(2);
    expect(fake.calls.verify).toBe(1);
    expect(R.workbooks.map((w) => w.status)).toEqual(['verified', 'failed']);
    expect(R.workbooks[1].error).toBe('not attempted');
    expect(fake.calls.push).toBe(1);
  });
  it('unknown outcome with a failing read-back is verification-pending "upload outcome unknown"', async () => {
    fake.push = async (wb, s, o) => { o.run.uploadsStarted++; return { pushed: 1, updated: 0, errors: 0, log: [], uploadOutcomeUnknown: true }; };
    fake.verify = async () => ({ ok: false, sheets: [], errors: ['x'], log: [] });
    const { R } = await run(1);
    expect(R.workbooks[0]).toMatchObject({ status: 'verification-pending', error: 'upload outcome unknown' });
    expect(R.status).toBe('verification-pending');
    expect(fake.calls.verify).toBe(3);
  });
  it('a definite upload failure is "upload failed" with no verify, and the loop continues', async () => {
    let n = 0;
    fake.push = async (wb, s, o) => { n++; if (n === 1) { o.run.uploadsStarted++; return { pushed: 0, updated: 0, errors: 1, log: [], uploadFailed: true }; } return { pushed: 1, updated: 0, errors: 0, log: [] }; };
    const { R } = await run(2);
    expect(R.workbooks[0]).toMatchObject({ status: 'failed', error: 'upload failed' });
    expect(fake.calls.verify).toBe(1);               // only workbook 2
    expect(R.workbooks[1].status).toBe('verified');
  });
  it('in-sheet errors still fail the workbook after the upload, as today', async () => {
    fake.push = async () => ({ pushed: 1, updated: 0, errors: 2, log: [] });
    const { R } = await run(1);
    expect(R.workbooks[0]).toMatchObject({ status: 'failed', error: '2 in-sheet error(s)' });
  });
});

describe('log and error hygiene on the GRASP path', () => {
  it('logs and R.errors carry no workbook name, path or error text from a failure', async () => {
    fake.push = async () => { throw Object.assign(new GraspError('GRASP_TOOL_ERROR', 'x'), { message: 'cannot open /sites/AFP-FAS/Shared Documents/Folder/SecretBookA.xlsx' }); };
    const { R, logs } = await run(1);
    const all = logs.join('\n') + '\n' + R.errors.join('\n');
    expect(all).not.toMatch(/SecretBook|\/sites\/|cannot open/);
    expect(R.errors).toEqual(['1: GRASP_TOOL_ERROR']);
    expect(logs.join('\n')).toMatch(/workbook #1/);
  });
  it('the browser path still logs the workbook name as today', async () => {
    fake.setting = 'browser';
    const { logs } = await run(1);
    expect(logs.join('\n')).toMatch(/SecretBookA/);
  });
});
