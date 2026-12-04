import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-inv-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');

const get = (id) => store.load('contacts', []).find((c) => c.id === id);
const AUTO = { operator: false, via: 'contact-sync' };

beforeEach(() => { store.save('contacts', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('vendor lock on the merged contact (partial patches)', () => {
  it('{lifecyclePermission:may_request} on a stored vendor stays not_allowed', () => {
    const r = cb.upsert({ slackId: 'UV', identityType: 'vendor' });
    cb.upsert({ id: r.id, lifecyclePermission: 'may_request', createWrPermission: 'may_request' });
    expect(get(r.id).lifecyclePermission).toBe('not_allowed');
    expect(get(r.id).createWrPermission).toBe('not_allowed');
  });

  it('{coverMe:true} on a stored vendor is forced false', () => {
    const r = cb.upsert({ slackId: 'UV', identityType: 'vendor', coverMe: false });
    cb.upsert({ id: r.id, coverMe: true });
    expect(get(r.id).coverMe).toBe(false);
  });

  it('turning a stored carrier into a vendor by partial patch applies the lock', () => {
    const r = cb.upsert({ slackId: 'UC', identityType: 'carrier', lifecyclePermission: 'may_request', coverMe: true });
    cb.upsert({ id: r.id, identityType: 'vendor' });
    const c = get(r.id);
    expect(c.lifecyclePermission).toBe('not_allowed');
    expect(c.coverMe).toBe(false);
  });

  it('non-vendors keep the permissions an operator set', () => {
    const r = cb.upsert({ slackId: 'UI', identityType: 'internal', lifecyclePermission: 'may_request', coverMe: true });
    cb.upsert({ id: r.id, title: 'Lead' });
    expect(get(r.id).lifecyclePermission).toBe('may_request');
    expect(get(r.id).coverMe).toBe(true);
  });
});

describe('automated writes (operator:false)', () => {
  it('lifecyclePermission trusted_autonomous never persists', () => {
    const d = cb.discoverFromDM({ slackId: 'UA', name: 'A', channelId: 'D1' });
    cb.upsert({ id: d.id, lifecyclePermission: 'trusted_autonomous', createWrPermission: 'trusted_autonomous' }, AUTO);
    expect(get(d.id).lifecyclePermission).toBe('may_request');
    expect(get(d.id).createWrPermission).toBe('may_request');
  });

  it('scopeVersion, autoReply, coverMe, primaryForTickets and phone from automation never apply', () => {
    const r = cb.upsert({ slackId: 'UB', identityType: 'internal' });
    cb.upsert({ id: r.id, scopeVersion: 2, autoReply: 'off', coverMe: true, primaryForTickets: true, phone: '555-0100' }, AUTO);
    const c = get(r.id);
    expect(c.scopeVersion).toBeUndefined();
    expect(c.autoReply).toBeUndefined();
    expect(c.coverMe).toBeFalsy();
    expect(c.primaryForTickets).toBeUndefined();
    expect(c.phone).toBeUndefined();
    expect(c.suggestedChanges.phone.value).toBe('555-0100');
  });

  it('identityType changes only from unknown/absent to a classified type', () => {
    const d = cb.discoverFromDM({ slackId: 'UD', name: 'D', channelId: 'D1' });
    cb.upsert({ id: d.id, identityType: 'carrier', operators: ['TUZR'] }, AUTO);
    expect(get(d.id).identityType).toBe('carrier');
    cb.upsert({ id: d.id, identityType: 'internal', operators: ['SAPB'] }, AUTO);
    const c = get(d.id);
    expect(c.identityType).toBe('carrier');
    expect(c.operators).toEqual(['TUZR']);
    expect(c.suggestedChanges.identityType.value).toBe('internal');
  });

  it('{identityType:internal} with operator:false on a locked mcs is reverted and suggested', () => {
    const r = cb.upsert({ slackId: 'UM', identityType: 'mcs', operators: ['TUZR'] });
    const res = cb.upsert({ id: r.id, identityType: 'internal' }, AUTO);
    expect(get(r.id).identityType).toBe('mcs');
    expect(res.suggested).toContain('identityType');
  });

  it('a roster phone fills an empty phone of a non-carrier contact, but never replaces one', () => {
    const a = cb.upsert({ slackId: 'UR1', identityType: 'internal' });
    cb.upsert({ id: a.id, phone: '555-1111' }, { operator: false, via: 'roster' });
    expect(get(a.id).phone).toBe('555-1111');
    cb.upsert({ id: a.id, phone: '555-2222' }, { operator: false, via: 'roster' });
    expect(get(a.id).phone).toBe('555-1111');
    expect(get(a.id).suggestedChanges.phone.value).toBe('555-2222');
  });

  it('a roster phone does not fill a carrier contact', () => {
    const c = cb.upsert({ slackId: 'UR2', identityType: 'carrier' });
    cb.upsert({ id: c.id, phone: '555-3333' }, { operator: false, via: 'roster' });
    expect(get(c.id).phone).toBeUndefined();
  });

  it('operator:false never replaces an operator permissionSource', () => {
    const r = cb.upsert({ slackId: 'UP', identityType: 'internal' });
    expect(get(r.id).permissionSource).toBe('operator-edit');
    cb.upsert({ id: r.id, permissionSource: 'auto-classified-v1', title: 'x' }, AUTO);
    expect(get(r.id).permissionSource).toBe('operator-edit');
  });
});

describe('operator phone clearing and enums', () => {
  it('an operator patch with phone:"" clears the phone and keeps its lock; an automated blank does not', () => {
    const r = cb.upsert({ slackId: 'UK', identityType: 'internal', phone: '555-9999' });
    cb.upsert({ id: r.id, phone: '' }, AUTO);
    expect(get(r.id).phone).toBe('555-9999');
    cb.upsert({ id: r.id, phone: '' });
    const c = get(r.id);
    expect(c.phone).toBe('');
    expect(c.locks.phone).toBeTruthy();
  });

  it('autoReply is on, off, or removed', () => {
    const r = cb.upsert({ slackId: 'UE', identityType: 'internal', autoReply: 'off' });
    expect(get(r.id).autoReply).toBe('off');
    cb.upsert({ id: r.id, autoReply: 'maybe' });
    expect(get(r.id).autoReply).toBeUndefined();
  });
});

describe('system-owned fields', () => {
  function seed() {
    const r = cb.upsert({ slackId: 'US', identityType: 'internal', title: 'Lead' });
    cb.upsert({ id: r.id, title: 'Driver' }, AUTO); // creates a suggestion
    const all = store.load('contacts', []);
    const c = all.find((x) => x.id === r.id);
    c.autoAddedAt = '2026-01-01T00:00:00Z';
    c.lastRecheckAt = '2026-01-02T00:00:00Z';
    c.lastManualReplyAt = '2026-01-03T00:00:00Z';
    c.roleSuggestionDismissed = { internal: true };
    store.save('contacts', all);
    return r.id;
  }

  it('a patch with locks:{} is ignored', () => {
    const id = seed();
    cb.update({ id, locks: {}, name: 'N' });
    expect(Object.keys(get(id).locks).length).toBeGreaterThan(0);
  });

  it('suggestedChanges, autoAddedAt, lastRecheckAt, lastManualReplyAt, roleSuggestionDismissed in an edit patch keep the stored values', () => {
    const id = seed();
    const before = get(id);
    cb.update({ id, suggestedChanges: {}, autoAddedAt: 'x', lastRecheckAt: 'x', lastManualReplyAt: 'x', roleSuggestionDismissed: {} });
    const c = get(id);
    expect(c.suggestedChanges).toEqual(before.suggestedChanges);
    expect(c.autoAddedAt).toBe('2026-01-01T00:00:00Z');
    expect(c.lastRecheckAt).toBe('2026-01-02T00:00:00Z');
    expect(c.lastManualReplyAt).toBe('2026-01-03T00:00:00Z');
    expect(c.roleSuggestionDismissed).toEqual({ internal: true });
  });

  it('each owning via can change its own field', () => {
    const id = seed();
    cb.upsert({ id, lastRecheckAt: 'R' }, { operator: false, via: 'recheck' });
    expect(get(id).lastRecheckAt).toBe('R');
    cb.upsert({ id, lastManualReplyAt: 'M' }, { operator: false, via: 'reply-seen' });
    expect(get(id).lastManualReplyAt).toBe('M');
    cb.upsert({ id, roleSuggestionDismissed: {} }, { operator: true, via: 'dismiss-suggestion' });
    expect(get(id).roleSuggestionDismissed).toEqual({});
    const l = Object.assign({}, get(id).locks); delete l.title;
    cb.upsert({ id, locks: l }, { operator: true, via: 'unlock' });
    expect(get(id).locks.title).toBeUndefined();
  });

  it('autoAddedAt can be set only on create by discovery', () => {
    const r = cb.upsert({ slackId: 'UN', autoAddedAt: 'T' }, { operator: false, via: 'discovery' });
    expect(get(r.id).autoAddedAt).toBe('T');
    cb.upsert({ id: r.id, autoAddedAt: 'T2' }, { operator: false, via: 'discovery' });
    expect(get(r.id).autoAddedAt).toBe('T');
    const e = cb.upsert({ slackId: 'UN2', autoAddedAt: 'T' });
    expect(get(e.id).autoAddedAt).toBeUndefined();
  });

  it('bulkSave of a whole book keeps system fields from the stored entries', () => {
    const id = seed();
    const book = store.load('contacts', []).map((c) => { const x = Object.assign({}, c); delete x.locks; delete x.suggestedChanges; delete x.autoAddedAt; return x; });
    cb.bulkSave(book);
    const c = get(id);
    expect(c.locks.identityType).toBeTruthy();
    expect(c.suggestedChanges.title.value).toBe('Driver');
    expect(c.autoAddedAt).toBe('2026-01-01T00:00:00Z');
  });

  it('bulkSave locks the fields an operator changed against the stored entry', () => {
    const r = cb.upsert({ slackId: 'UBK', identityType: 'internal' });
    const book = store.load('contacts', []).map((c) => (c.id === r.id ? Object.assign({}, c, { identityType: 'carrier' }) : c));
    cb.bulkSave(book);
    expect(get(r.id).locks.identityType.via).toBe('bulk');
  });
});
