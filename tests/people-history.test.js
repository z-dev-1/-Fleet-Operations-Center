import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-history-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');
const audit = require('../src/services/contact-audit');
const { registerPeopleHandlers } = require('../src/ipc/people');

const handlers = {};
registerPeopleHandlers({}, { handle: (ch, fn) => { handlers[ch] = fn; } });
const call = (ch, arg) => handlers[ch]({}, arg);

beforeEach(() => { store.save('contacts', []); store.save('contactAuditLog', []); store.save('slackIdentityChangeLog', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('contactAuditLog', () => {
  it('the key is registered in the store', () => {
    expect(() => store.save('contactAuditLog', [])).not.toThrow();
  });

  it('writes an entry per changed audited field, newest first, with actor and via', () => {
    const c = cb.upsert({ id: 'a', slackId: 'UA', name: 'Ann', identityType: 'internal' }, { operator: true, via: 'edit' }).contact;
    store.save('contactAuditLog', []);
    cb.upsert({ id: c.id, identityType: 'carrier', operators: ['TUZR'], title: 'Lead' }, { operator: true, via: 'role' });
    const log = store.load('contactAuditLog', []);
    expect(log.map((e) => e.field).sort()).toEqual(['identityType', 'operators', 'title']);
    const idEntry = log.find((e) => e.field === 'identityType');
    expect(idEntry).toMatchObject({ actor: 'operator', via: 'role', contactId: 'a', slackId: 'UA', from: 'internal', to: 'carrier' });
    expect(log.find((e) => e.field === 'operators').to).toBe('TUZR');
    expect(typeof idEntry.at).toBe('string');
  });

  it('an unchanged save and non-audited fields write nothing; an automatic write is actor auto', () => {
    cb.upsert({ id: 'a', slackId: 'UA', name: 'Ann' });
    store.save('contactAuditLog', []);
    cb.upsert({ id: 'a', name: 'Ann B' });
    expect(store.load('contactAuditLog', [])).toEqual([]);
    cb.upsert({ id: 'a', title: 'Dispatcher' }, { operator: false, via: 'backfill' });
    expect(store.load('contactAuditLog', [])).toEqual([expect.objectContaining({ actor: 'auto', via: 'backfill', field: 'title' })]);
  });

  it('phones are stored as the last four digits only', () => {
    cb.upsert({ id: 'a', slackId: 'UA', identityType: 'carrier' });
    store.save('contactAuditLog', []);
    cb.upsert({ id: 'a', phone: '+12155551234' });
    const e = store.load('contactAuditLog', []).find((x) => x.field === 'phone');
    expect(e.to).toBe('***-1234');
    expect(JSON.stringify(store.load('contactAuditLog', []))).not.toMatch(/215555/);
  });

  it('is a ring of 1000, newest first', () => {
    const entries = Array.from({ length: 1100 }, (_, i) => ({ at: new Date(i * 1000).toISOString(), actor: 'operator', via: 'edit', contactId: 'a', slackId: '', field: 'title', from: '', to: String(i) }));
    audit.appendAudit(store, entries.slice(0, 600));
    audit.appendAudit(store, entries.slice(600));
    const log = store.load('contactAuditLog', []);
    expect(log.length).toBe(1000);
    expect(log[0].to).toBe('1099');
  });

  it('a bulk save audits only what changed', () => {
    cb.upsert({ id: 'a', slackId: 'UA', identityType: 'internal' });
    store.save('contactAuditLog', []);
    cb.bulkSave([{ id: 'a', slackId: 'UA', identityType: 'internal', enabled: false }]);
    const log = store.load('contactAuditLog', []);
    expect(log.map((e) => [e.field, e.via])).toEqual([['enabled', 'bulk']]);
  });
});

describe('merged history', () => {
  const at = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

  it('merges the audit log and the automatic identity log by time', () => {
    const a = [{ at: at(10), actor: 'operator', via: 'edit', contactId: 'c1', slackId: 'U1', field: 'title', from: '', to: 'Lead' }];
    const i = [
      { at: at(30), slackId: 'U1', change: 'identity', from: 'unknown', to: 'carrier', source: 'auto-classified-v1' },
      { at: at(20), slackId: 'U1', change: 'identity-suggested', suggested: 'vendor' },
      { at: at(5), slackId: 'U1', change: 'unlocked', field: 'x' },   // People-tab rows are not part of this log
    ];
    const h = audit.mergeHistory(a, i, {});
    expect(h.map((e) => e.at)).toEqual([at(30), at(20), at(10)]);
    expect(h[0]).toMatchObject({ source: 'auto-identity', actor: 'auto', field: 'identityType', from: 'unknown', to: 'carrier', note: '' });
    expect(h[1]).toMatchObject({ source: 'auto-identity', note: 'suggested vendor' });
    expect(h[2]).toMatchObject({ source: 'audit', field: 'title', to: 'Lead' });
  });

  it('shows an automatic identity change once when both logs have it within 5 seconds', () => {
    const a = [{ at: at(31), actor: 'auto', via: 'backfill', contactId: 'c1', slackId: 'U1', field: 'identityType', from: 'unknown', to: 'carrier' }];
    const i = [{ at: at(30), slackId: 'U1', change: 'identity', from: 'unknown', to: 'carrier' }];
    expect(audit.mergeHistory(a, i, {}).map((e) => e.source)).toEqual(['auto-identity']);
    const far = [Object.assign({}, a[0], { at: at(60) })];
    expect(audit.mergeHistory(far, i, {}).length).toBe(2);
    const other = [Object.assign({}, a[0], { to: 'vendor' })];
    expect(audit.mergeHistory(other, i, {}).length).toBe(2);
  });

  it('filters by contact and caps the limit', () => {
    const a = [
      { at: at(1), actor: 'operator', via: 'edit', contactId: 'c1', slackId: 'U1', field: 'title', from: '', to: 'a' },
      { at: at(2), actor: 'operator', via: 'edit', contactId: 'c2', slackId: 'U2', field: 'title', from: '', to: 'b' },
    ];
    const i = [{ at: at(3), slackId: 'U1', change: 'identity', from: 'unknown', to: 'internal' }, { at: at(4), slackId: 'U2', change: 'identity', from: 'unknown', to: 'vendor' }];
    const h = audit.mergeHistory(a, i, { contactId: 'c1', slackId: 'U1' });
    expect(h.map((e) => e.slackId)).toEqual(['U1', 'U1']);
    expect(audit.mergeHistory(a, i, { limit: 1 }).length).toBe(1);
  });

  it('people:history reads both logs for a contact and validates input', async () => {
    cb.upsert({ id: 'c1', slackId: 'U1', identityType: 'internal' });
    cb.upsert({ id: 'c1', title: 'Lead' });
    store.save('slackIdentityChangeLog', [{ at: new Date().toISOString(), slackId: 'U1', change: 'identity', from: 'unknown', to: 'internal', source: 'auto-classified-v1' }]);
    const r = await call('people:history', { contactId: 'c1', limit: 50 });
    expect(r.ok).toBe(true);
    expect(r.entries.some((e) => e.source === 'auto-identity')).toBe(true);
    expect(r.entries.some((e) => e.field === 'title')).toBe(true);
    expect(await call('people:history', { limit: 501 })).toMatchObject({ ok: false, field: 'limit' });
    expect(await call('people:history', { contactId: '../x' })).toMatchObject({ ok: false, field: 'contactId' });
    expect(await call('people:history', { extra: 1 })).toMatchObject({ ok: false, field: 'extra' });
    expect((await call('people:history')).ok).toBe(true);
  });
});
