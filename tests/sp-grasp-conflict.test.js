// Conflict check (version before upload), evaluation order, dry run.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path';
const require = createRequire(import.meta.url);
const { createGraspSp } = require('../src/grasp/sharepoint');
const { GraspError } = require('../src/grasp/client');
const { makeWorld, makeStore, callNames, WB_PATH } = require('./fixtures/grasp/fake-world');
let dir, world, sp, edit, run;
const wb = { path: WB_PATH, name: 'ABE40' };
const res = (o) => Object.assign({ pushed: 1, updated: 2, removed: 0, errors: 0, log: ['x'] }, o);
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-cf-'));
  world = makeWorld({ dataDir: dir });
  edit = { out: { results: res(), newZip: Buffer.from('NEWZIP'), changed: true } };
  const editor = { editWorkbook: async () => edit.out, verifyBuffer: async () => ({ ok: true, sheets: [], errors: [], log: [] }) };
  sp = createGraspSp({ client: world.client, store: makeStore(), dataDir: () => dir, editor });
  run = { uploadsStarted: 0 };
});
const uploads = () => callNames(world).filter((n) => n === 'upload_file_content').length;
const ls = () => fs.readdirSync(path.join(dir, 'sp-dl'));

describe('version check before upload', () => {
  it('unchanged eTag: uploads once with the tmp path, increments uploadsStarted, deletes temp files', async () => {
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(uploads()).toBe(1);
    expect(run.uploadsStarted).toBe(1);
    expect(world.uploads[0].toString()).toBe('NEWZIP');
    expect(r).toMatchObject({ pushed: 1, updated: 2, errors: 0 });
    expect(r.uploadFailed).toBeUndefined();
    expect(ls()).toEqual([]);
    const up = world.calls.find((c) => c.name === 'upload_file_content').args;
    expect(up).toMatchObject({ driveId: 'D1', siteId: 'S1', itemId: 'ITEM1' });
    expect(path.dirname(up.localPath)).toBe(path.join(dir, 'sp-dl'));
  });
  it('eTag changed between download and upload blocks the upload (SP_WORKBOOK_CHANGED), no backup', async () => {
    let n = 0;
    world.on.get_drive_item = (a, w) => { n++; if (n >= 3) w.item.eTag = '"e2"'; };   // 1: resolve (cache miss walk getMeta), 2: ... see below
    // resolve does one getMeta; pushWorkbook's second getMeta is the conflict check
    world.on.get_drive_item = (a, w) => { n++; if (n === 2) w.item.eTag = '"e2"'; };
    await expect(sp.pushWorkbook(wb, [], { run })).rejects.toMatchObject({ code: 'SP_WORKBOOK_CHANGED' });
    expect(uploads()).toBe(0);
    expect(run.uploadsStarted).toBe(0);
    expect(fs.existsSync(path.join(dir, 'sp-backups'))).toBe(false);
    expect(ls()).toEqual([]);
  });
  it('no eTag: falls back to cTag, then lastModified+size', async () => {
    let n = 0;
    world.item.eTag = ''; world.item.cTag = 'c1';
    world.on.get_drive_item = (a, w) => { n++; if (n === 2) w.item.cTag = 'c2'; };
    await expect(sp.pushWorkbook(wb, [], { run })).rejects.toMatchObject({ code: 'SP_WORKBOOK_CHANGED' });
    n = 0; world.item.cTag = ''; world.item.eTag = '';
    world.on.get_drive_item = (a, w) => { n++; if (n === 2) w.item.size = 99; };
    sp = createGraspSp({ client: world.client, store: makeStore(), dataDir: () => dir, editor: { editWorkbook: async () => edit.out } });
    await expect(sp.pushWorkbook(wb, [], { run })).rejects.toMatchObject({ code: 'SP_WORKBOOK_CHANGED' });
    expect(uploads()).toBe(0);
  });
  it('no version field at all is GRASP_PROTOCOL, not a conflict', async () => {
    world.item = { id: 'ITEM1', name: 'ABE40.xlsx' };
    await expect(sp.pushWorkbook(wb, [], { run })).rejects.toMatchObject({ code: 'GRASP_PROTOCOL' });
    expect(uploads()).toBe(0);
  });
});

describe('evaluation order', () => {
  it('hard abort or every sheet errored: no upload, no backup, errors returned', async () => {
    edit.out = { results: res({ errors: 2, pushed: 0, updated: 0 }), newZip: null, changed: false };
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(r.errors).toBe(2);
    expect(uploads()).toBe(0);
    expect(callNames(world).filter((n) => n === 'get_drive_item').length).toBe(1);   // no conflict check either
    expect(fs.existsSync(path.join(dir, 'sp-backups'))).toBe(false);
    edit.out = { results: res({ errors: 1 }), newZip: null, changed: true };          // hard abort
    expect((await sp.pushWorkbook(wb, [], { run })).errors).toBe(1);
    expect(uploads()).toBe(0);
  });
  it('changed:false with no errors: no upload, no backup, no conflict check (caller verifies)', async () => {
    edit.out = { results: res({ pushed: 0, updated: 0 }), newZip: null, changed: false };
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(r).toMatchObject({ errors: 0, noChange: true });
    expect(uploads()).toBe(0);
    expect(fs.existsSync(path.join(dir, 'sp-backups'))).toBe(false);
  });
  it('sheet error plus a change: uploads, and the result carries errors>0 so the caller marks it failed', async () => {
    edit.out = { results: res({ errors: 1 }), newZip: Buffer.from('Z'), changed: true };
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(uploads()).toBe(1);
    expect(r.errors).toBe(1);
  });
});

describe('upload outcomes (never throws once the upload started)', () => {
  it('a definite tool error is uploadFailed with errors++', async () => {
    world.on.upload_file_content = () => { throw new GraspError('GRASP_TOOL_ERROR', 'upload_file_content'); };
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(r).toMatchObject({ uploadFailed: true, errors: 1, code: 'SP_UPLOAD_FAILED' });
    expect(r.uploadOutcomeUnknown).toBeUndefined();
    expect(run.uploadsStarted).toBe(1);
    expect(ls()).toEqual([]);
  });
  it.each(['GRASP_TIMEOUT', 'GRASP_CRASH', 'GRASP_RATE_LIMIT', 'GRASP_AUTH'])('%s after the call was sent is uploadOutcomeUnknown, never retried', async (code) => {
    world.on.upload_file_content = () => { throw new GraspError(code, 'upload_file_content'); };
    const r = await sp.pushWorkbook(wb, [], { run });
    expect(r).toMatchObject({ uploadOutcomeUnknown: true, code: 'SP_UPLOAD_UNKNOWN' });
    expect(r.uploadFailed).toBeUndefined();
    expect(world.calls.filter((c) => c.name === 'upload_file_content').length).toBe(1);   // one attempt
    expect(run.uploadsStarted).toBe(1);
  });
});

describe('dry run', () => {
  it('downloads and edits, but no upload, no backup, no conflict check, temp file removed', async () => {
    const r = await sp.pushWorkbook(wb, [], { run, dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(uploads()).toBe(0);
    expect(run.uploadsStarted).toBe(0);
    expect(fs.existsSync(path.join(dir, 'sp-backups'))).toBe(false);
    expect(ls()).toEqual([]);
  });
});
