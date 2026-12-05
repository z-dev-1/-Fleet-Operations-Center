// Backup: written after the version check and before the upload; retention; download path rules.
import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs'; import os from 'os'; import path from 'path'; import crypto from 'crypto';
const require = createRequire(import.meta.url);
const { createGraspSp } = require('../src/grasp/sharepoint');
const { makeWorld, makeStore, WB_PATH } = require('./fixtures/grasp/fake-world');
let dir, world, sp, edit, clock;
const wb = { path: WB_PATH, name: 'ABE40' };
const key = () => sp.workbookKey(wb);
const bdir = () => path.join(dir, 'sp-backups', key());
const baks = () => (fs.existsSync(bdir()) ? fs.readdirSync(bdir()).filter((f) => f.endsWith('.xlsx')).sort() : []);
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spg-bk-'));
  world = makeWorld({ dataDir: dir, bytes: Buffer.from('ORIGINAL-BYTES') });
  edit = { results: { pushed: 1, updated: 0, removed: 0, errors: 0, log: [] }, newZip: Buffer.from('NEW'), changed: true };
  clock = Date.parse('2026-12-05T12:00:00Z');
  sp = createGraspSp({ client: world.client, store: makeStore(), dataDir: () => dir, now: () => clock, editor: { editWorkbook: async () => edit } });
});

describe('backup timing and content', () => {
  it('is written after the version check and before the upload, with a json sidecar and matching sha256', async () => {
    const order = [];
    world.on.upload_file_content = () => { order.push('upload:backups=' + baks().length); };
    world.on.get_drive_item = () => { order.push('meta'); };
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } });
    expect(order[order.length - 1]).toBe('upload:backups=1');
    expect(baks().length).toBe(1);
    const f = baks()[0];
    expect(fs.readFileSync(path.join(bdir(), f)).toString()).toBe('ORIGINAL-BYTES');
    const meta = JSON.parse(fs.readFileSync(path.join(bdir(), f.replace('.xlsx', '.json')), 'utf8'));
    expect(meta).toMatchObject({ itemId: 'ITEM1', driveId: 'D1', size: 14, reason: 'push', version: 'eTag' });
    expect(meta.sha256).toBe(crypto.createHash('sha256').update('ORIGINAL-BYTES').digest('hex'));
    expect(f).toMatch(/^\d{8}T\d{9}-\d\d\.xlsx$/);
  });
  it('same-millisecond backups do not collide', async () => {
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } });
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } });
    expect(baks().length).toBe(2);
  });
  it('none on no-change, abort, conflict or dry run', async () => {
    edit = { results: { pushed: 0, updated: 0, removed: 0, errors: 0, log: [] }, newZip: null, changed: false };
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } });
    edit = { results: { pushed: 0, updated: 0, removed: 0, errors: 1, log: [] }, newZip: null, changed: true };
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } });
    edit = { results: { pushed: 1, updated: 0, removed: 0, errors: 0, log: [] }, newZip: Buffer.from('N'), changed: true };
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 }, dryRun: true });
    expect(baks().length).toBe(0);
  });
  it('a backup failure aborts before the upload (SP_BACKUP_FAILED)', async () => {
    fs.writeFileSync(path.join(dir, 'sp-backups'), 'a file where the directory should be');
    const run = { uploadsStarted: 0 };
    await expect(sp.pushWorkbook(wb, [], { run })).rejects.toMatchObject({ code: 'SP_BACKUP_FAILED' });
    expect(world.calls.some((c) => c.name === 'upload_file_content')).toBe(false);
    expect(run.uploadsStarted).toBe(0);
  });
});

describe('retention', () => {
  const seed = (n, ageDaysFn, size) => {
    fs.mkdirSync(bdir(), { recursive: true });
    for (let i = 0; i < n; i++) {
      const p = path.join(bdir(), '2026120' + (1 + (i % 9)) + 'T0000000' + String(i).padStart(2, '0') + '-01.xlsx');
      fs.writeFileSync(p, Buffer.alloc(size || 10)); fs.writeFileSync(p.replace('.xlsx', '.json'), '{}');
      const t = new Date(clock - ageDaysFn(i) * 86400000); fs.utimesSync(p, t, t);
    }
  };
  it('keeps the newest 5', () => {
    seed(8, () => 1);
    sp.pruneBackups(key(), clock);
    expect(baks().length).toBe(5);
  });
  it('drops older than 14 days but always keeps the newest 2', () => {
    seed(4, () => 30);
    sp.pruneBackups(key(), clock);
    expect(baks().length).toBe(2);
    expect(fs.readdirSync(bdir()).filter((f) => f.endsWith('.json')).length).toBe(2);
  });
  it('a recent backup is kept while older ones go', () => {
    seed(4, (i) => (i === 0 ? 1 : 20));
    sp.pruneBackups(key(), clock);
    expect(baks().length).toBe(3);   // newest 2 by name + the recent one
  });
  it('enforces the 1 GB cap across workbooks, oldest first, keeping 2 per workbook', () => {
    const other = path.join(dir, 'sp-backups', 'otherkey'); fs.mkdirSync(other, { recursive: true });
    seed(3, (i) => 1 + i, 1);
    // fake big files via sparse truncate (no real disk use)
    for (let i = 0; i < 4; i++) {
      const p = path.join(other, '2026120' + (i + 1) + 'T000000000-01.xlsx');
      fs.closeSync(fs.openSync(p, 'w')); fs.truncateSync(p, 400 * 1024 * 1024);
      const t = new Date(clock - (10 - i) * 3600000); fs.utimesSync(p, t, t);
    }
    sp.pruneBackups(key(), clock);
    const left = fs.readdirSync(other).filter((f) => f.endsWith('.xlsx'));
    expect(left.length).toBeLessThan(4);
    expect(left.length).toBeGreaterThanOrEqual(2);
  });
});

describe('download path rules', () => {
  it('downloads to exactly <dataDir>/sp-dl/<uuid>.xlsx and deletes it', async () => {
    await sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 }, dryRun: true });
    const dl = world.calls.find((c) => c.name === 'download_sharepoint_file').args;
    expect(dl.savePath).toMatch(/^[0-9a-f-]{36}\.xlsx$/);
    expect(dl).toMatchObject({ fileId: 'ITEM1', driveId: 'D1', siteId: 'S1', maxSizeBytes: 52428800 });
    expect(fs.readdirSync(path.join(dir, 'sp-dl'))).toEqual([]);
  });
  it('a generated name that fails the regex is refused', async () => {
    const bad = createGraspSp({ client: world.client, store: makeStore(), dataDir: () => dir, uuid: () => '../evil', editor: { editWorkbook: async () => edit } });
    await expect(bad.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } })).rejects.toMatchObject({ code: 'GRASP_PROTOCOL' });
    expect(world.calls.some((c) => c.name === 'download_sharepoint_file')).toBe(false);
  });
  it('oversize item is SP_SIZE_LIMIT before any download; empty file is SP_EDIT_FAILED', async () => {
    world.item.size = 60 * 1024 * 1024;
    await expect(sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } })).rejects.toMatchObject({ code: 'SP_SIZE_LIMIT' });
    expect(world.calls.some((c) => c.name === 'download_sharepoint_file')).toBe(false);
    world.item.size = 0; world.bytes = Buffer.alloc(0);
    await expect(sp.pushWorkbook(wb, [], { run: { uploadsStarted: 0 } })).rejects.toMatchObject({ code: 'SP_EDIT_FAILED' });
  });
  it('beginRun deletes only old uuid-named leftovers in sp-dl', () => {
    const d = path.join(dir, 'sp-dl'); fs.mkdirSync(d, { recursive: true });
    const old = path.join(d, '11111111-1111-1111-1111-111111111111.xlsx'); const fresh = path.join(d, '22222222-2222-2222-2222-222222222222.xlsx'); const other = path.join(d, 'notes.txt');
    for (const p of [old, fresh, other]) fs.writeFileSync(p, 'x');
    const t = new Date(clock - 2 * 3600000); fs.utimesSync(old, t, t); fs.utimesSync(other, t, t);
    fs.utimesSync(fresh, new Date(clock), new Date(clock));
    sp.beginRun(); sp.endRun();
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });
});
