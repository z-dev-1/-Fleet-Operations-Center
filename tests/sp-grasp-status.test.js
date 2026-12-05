// Transport status, settings helpers, ensureReady probe.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const { createGraspSp } = require('../src/grasp/sharepoint');
const { GraspError } = require('../src/grasp/client');
const { makeWorld, makeStore, callNames, WB_PATH } = require('./fixtures/grasp/fake-world');
let dir, world, store, sp, t;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-st-')); t = 1000000;
  world = makeWorld({ dataDir: dir }); store = makeStore();
  sp = createGraspSp({ client: world.client, store, dataDir: () => dir, now: () => t });
});
const profiles = () => callNames(world).filter((n) => n === 'get_profile').length;

describe('getTransportStatus', () => {
  it('browser transport: state unknown and no client call at all', async () => {
    sp.setTransport('browser');
    const s = await sp.getTransportStatus();
    expect(s).toMatchObject({ transport: 'browser', state: 'unknown', writesApproved: false });
    expect(world.calls.length).toBe(0); expect(world.started).toBe(0);
  });
  it('default is auto; ready via get_profile with appContext file; cached 30 s; refresh forces a check', async () => {
    expect(sp.getTransportSetting()).toBe('auto');
    expect((await sp.getTransportStatus()).state).toBe('ready');
    expect(world.calls[0]).toMatchObject({ name: 'get_profile', args: { appContext: 'file' } });
    await sp.getTransportStatus(); expect(profiles()).toBe(1);
    t += 31000; await sp.getTransportStatus(); expect(profiles()).toBe(2);
    await sp.getTransportStatus({ refresh: true }); expect(profiles()).toBe(3);
  });
  it.each([['GRASP_AUTH', 'auth-needed'], ['GRASP_BINARY_MISSING', 'binary-missing'], ['GRASP_TIMEOUT', 'unavailable'], ['GRASP_TOOL_ERROR', 'unavailable']])('%s -> %s', async (code, state) => {
    world.on.get_profile = () => { throw new GraspError(code, 'get_profile'); };
    expect((await sp.getTransportStatus()).state).toBe(state);
  });
  it('makes no client call while a push is active', async () => {
    sp.beginRun();
    const s = await sp.getTransportStatus({ refresh: true });
    sp.endRun();
    expect(world.calls.length).toBe(0);
    expect(s.state).toBe('unknown');
  });
  it('reports the approval flag, lastRun and backup dir', async () => {
    sp.approveWrites(); sp.setTransport('grasp'); sp.saveLastRun({ transport: 'browser', fellBack: true, code: 'GRASP_TIMEOUT' });
    const s = await sp.getTransportStatus();
    expect(s.writesApproved).toBe(true); expect(s.transport).toBe('grasp');
    expect(s.lastRun).toMatchObject({ transport: 'browser', fellBack: true, code: 'GRASP_TIMEOUT' });
    expect(s.backupDir).toBe(path.join(dir, 'sp-backups'));
  });
});

describe('settings helpers merge instead of overwriting', () => {
  it('setTransport / approve / lastRun keep each other and unrelated settings', () => {
    store.save('settings', { keep: 1 });
    sp.approveWrites(); sp.setTransport('grasp'); sp.saveLastRun({ transport: 'grasp', fellBack: false });
    sp.setTransport('auto');
    const s = store.load('settings', {});
    expect(s.keep).toBe(1);
    expect(s.sharepoint).toMatchObject({ transport: 'auto', graspWriteApproved: true });
    expect(s.sharepoint.lastRun.transport).toBe('grasp');
  });
  it('an invalid stored transport reads as auto; approval needs the literal true', () => {
    store.save('settings', { sharepoint: { transport: 'weird', graspWriteApproved: 'yes' } });
    expect(sp.getTransportSetting()).toBe('auto'); expect(sp.isWriteApproved()).toBe(false);
  });
});

describe('ensureReady', () => {
  it('starts the client, checks the file profile, probes the first workbook once', async () => {
    await sp.ensureReady({ path: WB_PATH });
    expect(world.calls[0]).toMatchObject({ name: 'get_profile', args: { appContext: 'file' } });
    const n = world.calls.length;
    await sp.ensureReady({ path: WB_PATH });
    expect(world.calls.length - n).toBe(1);        // probe cached: only get_profile again
  });
  it('a workbook reply without any version field is GRASP_PROTOCOL (sends auto to the browser)', async () => {
    world.item = { id: 'ITEM1', name: 'ABE40.xlsx' };
    await expect(sp.ensureReady({ path: WB_PATH })).rejects.toMatchObject({ code: 'GRASP_PROTOCOL' });
  });
  it('lastModified plus size is a usable version', async () => {
    world.item = { id: 'ITEM1', name: 'ABE40.xlsx', size: 3, lastModifiedDateTime: 'T' };
    await expect(sp.ensureReady({ path: WB_PATH })).resolves.toBe(true);
  });
});
