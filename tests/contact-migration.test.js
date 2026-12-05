import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-mig-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');
const mig = require('../src/services/contact-migrations');

const okProfiles = { migrateSenderProfilesToContacts: () => ({ merged: 0, created: 0, failures: [] }) };
const run = (extra) => mig.runContactBookMigration(Object.assign({ senderProfiles: okProfiles, emit: () => {} }, extra || {}));
const load = () => store.load('contacts', []);
const backupDir = () => path.join(tmpDir, 'backups', 'contact-book-redesign');
const files = (prefix) => (fs.existsSync(backupDir()) ? fs.readdirSync(backupDir()).filter((f) => f.startsWith(prefix) && !f.endsWith('.tmp')) : []);

const SEED = () => ([
  { id: 's1', type: 'slack', slackId: 'U1', name: 'MCS Buddy', identityType: 'mcs', operators: ['TUZR'], domiciles: ['ABE40'], permissionSource: 'operator-edit', lifecyclePermission: 'may_request' },
  { id: 's2', type: 'slack', slackId: 'U2', name: 'Auto Internal', identityType: 'internal', operators: [], domiciles: [], permissionSource: 'auto-classified-v1' },
  { id: 's3', type: 'slack', slackId: 'U3', name: 'Carrier Cat', identityType: 'carrier', operators: ['SAPB'], domiciles: ['PHL40'] },
  { id: 's4', type: 'slack', slackId: 'U4', name: 'Auto Carrier', identityType: 'carrier', operators: ['SAPB'], domiciles: [], permissionSource: 'auto-classified-v1' },
  { id: 'v1', type: 'vendor', name: 'Bergeys', street: '1 Main', domiciles: ['ABE40'], makes: ['VOLVO'] },
  { id: 'v2', type: 'vendor', name: 'Gabrielli', street: '2 Main' },
  { id: 'v3', type: 'vendor', name: 'Hodgkins', street: '3 Main' },
  { id: 'v4', type: 'vendor', slackId: 'UV4', name: 'Vendor Person', identityType: 'vendor' },
  { id: 'd1', type: 'domicile', name: 'ABE40', street: '1 Yard Rd', gateCode: '1234' },
  { id: 'd2', type: 'domicile', name: 'PHL40', street: '2 Yard Rd', keyLocation: 'lockbox' },
  { id: 'r1', type: 'person', name: 'Roster Person', email: 'rp@amazon.com', identityType: 'internal', domiciles: ['ABE40'], operators: ['TUZR'], source: 'fas-roster' },
]);

beforeEach(() => {
  mig._resetRetiredCache();
  try { fs.rmSync(path.join(tmpDir, 'backups'), { recursive: true }); } catch (_) {}
  store.save('contacts', SEED());
  store.save('contactsMigrationState', { version: 1 });
  store.save('slackSenderProfiles', { U1: { slackId: 'U1', type: 'internal' } });
  store.save('slackIdentityChangeLog', []);
});
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('verified backup and vendor wipe (AC-9)', () => {
  it('writes and verifies the backups, removes only vendor cards without a slackId, keeps everything else', () => {
    const original = SEED();
    const r = run();
    expect(r.ok).toBe(true);

    const cf = files('contacts-');
    expect(cf.length).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(backupDir(), cf[0]), 'utf8'))).toEqual(original);
    expect(files('sender-profiles-').length).toBe(1);
    const vf = files('vendors-only-');
    const vend = JSON.parse(fs.readFileSync(path.join(backupDir(), vf[0]), 'utf8'));
    expect(vend.count).toBe(3);
    expect(vend.vendors.map((v) => v.id).sort()).toEqual(['v1', 'v2', 'v3']);

    const after = load();
    expect(after.map((c) => c.id)).toEqual(['s1', 's2', 's3', 's4', 'v4', 'd1', 'd2', 'r1']);
    // Roster-imported people (type 'person') are kept untouched.
    expect(JSON.stringify(after.find((c) => c.id === 'r1'))).toBe(JSON.stringify(original.find((c) => c.id === 'r1')));
    // Domicile entries are byte-identical to the backup.
    for (const id of ['d1', 'd2']) expect(JSON.stringify(after.find((c) => c.id === id))).toBe(JSON.stringify(original.find((c) => c.id === id)));
    // Slack entries differ only by locks.
    for (const c of after.filter((x) => x.slackId)) {
      const o = original.find((x) => x.id === c.id);
      const rest = Object.assign({}, c); delete rest.locks;
      expect(rest).toEqual(o);
    }
    const st = store.load('contactsMigrationState', {});
    expect(st.vendorWipe.done).toBe(true);
    expect(st.vendorWipe.removed).toBe(3);
    expect(st.vendorWipe.keptSlackIdVendors).toBe(1);
    expect(st.vendorWipe.kept).toEqual({ slack: 5, domicile: 2, other: 1 });
    expect(st.legacyProfiles.done).toBe(true);
    expect(st.manualLocks.done).toBe(true);
  });

  it('is idempotent: a second run changes nothing and writes no new backup', () => {
    run();
    const json = JSON.stringify(load());
    const n = fs.readdirSync(backupDir()).length;
    const r2 = run();
    expect(r2.ok).toBe(true);
    expect(r2.noop).toBe(true);
    expect(JSON.stringify(load())).toBe(json);
    expect(fs.readdirSync(backupDir()).length).toBe(n);
  });

  it('a backup that cannot be written aborts everything: no change, no marker, retried next launch (AC-10)', () => {
    const before = JSON.stringify(load());
    const brokenFs = Object.assign({}, fs, { renameSync: () => { throw new Error('EPERM'); } });
    const r = run({ fs: brokenFs });
    expect(r.ok).toBe(false);
    expect(r.code).toBe('BACKUP_FAILED');
    expect(JSON.stringify(load())).toBe(before);
    const st = store.load('contactsMigrationState', {});
    expect(st.vendorWipe).toBeUndefined();
    expect(st.manualLocks).toBeUndefined();
    expect(run().ok).toBe(true); // next launch succeeds
    expect(load().some((c) => c.id === 'v1')).toBe(false);
  });

  it('a backup that reads back different aborts too', () => {
    const before = JSON.stringify(load());
    const lyingFs = Object.assign({}, fs, { readFileSync: (f, e) => (String(f).includes('contacts-') ? '[]' : fs.readFileSync(f, e)) });
    const r = run({ fs: lyingFs });
    expect(r.code).toBe('BACKUP_FAILED');
    expect(JSON.stringify(load())).toBe(before);
  });

  it('refuses a contacts store that is not an array', () => {
    const r = run({ store: { load: (k, d) => (k === 'contacts' ? { not: 'array' } : store.load(k, d)), save: store.save } });
    expect(r.code).toBe('BAD_CONTACTS');
  });

  it('an aborted legacy profile step leaves no marker and is retried; the other steps still run', () => {
    let calls = 0;
    const flaky = { migrateSenderProfilesToContacts: () => { calls++; return calls === 1 ? { aborted: 'backup-failed', failures: ['x'] } : { merged: 1, created: 0, failures: [] }; } };
    run({ senderProfiles: flaky });
    let st = store.load('contactsMigrationState', {});
    expect(st.legacyProfiles).toBeUndefined();
    expect(st.vendorWipe.done).toBe(true);
    run({ senderProfiles: flaky });
    st = store.load('contactsMigrationState', {});
    expect(st.legacyProfiles.done).toBe(true);
    expect(st.legacyProfiles.result.merged).toBe(1);
  });

  it('runs against the real legacy profile migration too (it merges into contacts before the wipe)', () => {
    const r = mig.runContactBookMigration({ emit: () => {} });
    expect(r.ok).toBe(true);
    expect(store.load('contactsMigrationState', {}).legacyProfiles.done).toBe(true);
  });
});

describe('manual role stamping (step 2)', () => {
  it('locks the fields a person set, by migration, and nothing else', () => {
    run();
    const by = Object.fromEntries(load().map((c) => [c.id, c]));
    expect(Object.keys(by.s1.locks).sort()).toEqual(['createWrPermission'].concat(['domiciles', 'identityType', 'lifecyclePermission', 'operators']).sort().filter((f) => by.s1[f] !== undefined));
    expect(by.s1.locks.identityType).toEqual({ by: 'migration', at: expect.any(String), via: 'migration' });
    expect(by.s3.locks.identityType).toBeTruthy(); // carrier with scope and no auto-classified source
    expect(by.s2.locks).toBeUndefined();            // automatic internal
    expect(by.s4.locks).toBeUndefined();            // automatic carrier
    expect(by.d1.locks).toBeUndefined();
  });

  it('locks identityType when the change log shows an automatic internal that the user corrected', () => {
    store.save('slackIdentityChangeLog', [{ slackId: 'U4', change: 'identity', from: 'unknown', to: 'internal' }]);
    run();
    expect(load().find((c) => c.id === 's4').locks.identityType).toBeTruthy();
  });

  it('MCS Buddy stays MCS Buddy after the migration and a later @amazon.com automatic write (AC-32)', () => {
    run();
    cb.upsert({ id: 's1', identityType: 'internal', email: 'buddy@amazon.com' }, { operator: false, via: 'contact-sync' });
    expect(load().find((c) => c.id === 's1').identityType).toBe('mcs');
  });
});

describe('retired vendor cards', () => {
  it('upsert refuses a vendor card without a slackId after the wipe; one with a slackId is a person and allowed', () => {
    run();
    expect(cb.upsert({ type: 'vendor', name: 'New Dealer Card' })).toEqual({ ok: false, error: 'VENDOR_CARDS_RETIRED' });
    expect(cb.upsert({ type: 'vendor', slackId: 'UV9', name: 'Mechanic' }).ok).toBe(true);
    expect(cb.upsert({ type: 'domicile', name: 'EWR45' }).ok).toBe(true);
  });

  it('bulkSave drops vendor cards without a slackId after the wipe', () => {
    run();
    const res = cb.bulkSave([{ id: 'x1', type: 'vendor', name: 'Card' }, { id: 'x2', type: 'domicile', name: 'ABE40' }]);
    expect(res.count).toBe(1);
  });

  it('before the wipe vendor cards can still be written', () => {
    expect(cb.upsert({ type: 'vendor', name: 'Old Flow' }).ok).toBe(true);
  });

  it('the sweep removes a vendor card that arrives later and writes the resurrected backup first', () => {
    run();
    store.save('contacts', load().concat([{ id: 'v9', type: 'vendor', name: 'Back Again' }]));
    const s = mig.sweepResurrectedVendors({ emit: () => {} });
    expect(s.removed).toBe(1);
    expect(load().some((c) => c.id === 'v9')).toBe(false);
    expect(files('vendors-resurrected-').length).toBe(1);
    expect(mig.sweepResurrectedVendors({ emit: () => {} }).removed).toBe(0);
  });

  it('the sweep does nothing before the wipe is done', () => {
    expect(mig.sweepResurrectedVendors({ emit: () => {} }).removed).toBe(0);
    expect(load().some((c) => c.id === 'v1')).toBe(true);
  });

  it('startup sweep: run() after a later vendor arrival removes it', () => {
    run();
    store.save('contacts', load().concat([{ id: 'v8', type: 'vendor', name: 'Late' }]));
    const r = run();
    expect(r.swept).toBe(1);
  });
});

describe('sync-apply sweep hook', () => {
  it('registerSyncSweep registers a contacts post-apply callback that sweeps', async () => {
    run();
    const reg = {};
    mig.registerSyncSweep({ emit: () => {} }, { setPostApply: (k, fn) => { reg[k] = fn; } });
    expect(typeof reg.contacts).toBe('function');
    store.save('contacts', load().concat([{ id: 'v7', type: 'vendor', name: 'Synced In' }]));
    reg.contacts();
    expect(load().some((c) => c.id === 'v7')).toBe(false);
  });

  it('SyncEngine.pull calls the registered post-apply for contacts only', async () => {
    const { SyncEngine, setPostApply } = require('../src/cluster/sync-engine');
    const seen = [];
    setPostApply('contacts', (doc) => seen.push(doc));
    const saved = [];
    const eng = new SyncEngine({
      instanceId: 'me',
      store: { load: () => ({}), save: (k, v) => saved.push(k), update: (k, fn, d) => fn(d) },
      coord: { readEventsSince: async () => ({ events: [
        { seq: 1, key: 'contacts', version: 1, doc: [{ id: 'a' }], instanceId: 'other' },
        { seq: 2, key: 'dealerFlags', version: 1, doc: {}, instanceId: 'other' },
      ], lastSeq: 2 }) },
    });
    await eng.pull();
    setPostApply('contacts', null);
    expect(seen).toEqual([[{ id: 'a' }]]);
    expect(saved).toEqual(['contacts', 'dealerFlags']);
  });

  it('post-apply refuses non-shared keys', () => {
    const { setPostApply } = require('../src/cluster/sync-engine');
    expect(() => setPostApply('contactsMigrationState', () => {})).toThrow();
  });
});

describe('store registration', () => {
  it('contactsMigrationState is a registered key and device-local', () => {
    const { isShared } = require('../src/cluster/sync-engine');
    expect(() => store.save('contactsMigrationState', { version: 1 })).not.toThrow();
    expect(isShared('contactsMigrationState')).toBe(false);
  });
});
