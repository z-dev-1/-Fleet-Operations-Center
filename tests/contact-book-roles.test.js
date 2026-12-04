import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-roles-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');
const { registerPeopleHandlers } = require('../src/ipc/people');

const handlers = {};
registerPeopleHandlers({}, { handle: (ch, fn) => { handlers[ch] = fn; } });
const call = (ch, arg) => handlers[ch]({}, arg);
const get = (id) => store.load('contacts', []).find((c) => c.id === id);
const seed = (list) => store.save('contacts', list);
const SC = { operators: ['TUZR'], domiciles: ['ABE40'] };

beforeEach(() => { store.save('contacts', []); store.save('contactAuditLog', []); store.save('slackIdentityChangeLog', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('covering rule (post-merge invariant)', () => {
  it('vendor never covers, even through a partial patch', () => {
    seed([{ id: 'v', slackId: 'UV', identityType: 'vendor', operators: ['T'], domiciles: ['A'] }]);
    const r = cb.upsert({ id: 'v', coverMe: true, lifecyclePermission: 'may_request' }, { operator: true });
    expect(r.ok).toBe(true);
    expect(get('v')).toMatchObject({ coverMe: false, lifecyclePermission: 'not_allowed', createWrPermission: 'not_allowed' });
  });

  it('covering is kept for internal / MCS Buddy and for All/All, cleared for a narrow carrier', () => {
    seed([
      { id: 'i', slackId: 'UI', identityType: 'internal', scopeVersion: 2, operators: ['T'], domiciles: ['A'] },
      { id: 'c', slackId: 'UC', identityType: 'carrier', scopeVersion: 2, operators: ['*'], domiciles: ['*'] },
      { id: 'n', slackId: 'UN', identityType: 'carrier', scopeVersion: 2, operators: ['T'], domiciles: ['A'] },
    ]);
    expect(cb.upsert({ id: 'i', coverMe: true }).coverMeCleared).toBe(false);
    expect(get('i').coverMe).toBe(true);
    expect(cb.upsert({ id: 'c', coverMe: true }).contact.coverMe).toBe(true);
    const r = cb.upsert({ id: 'n', coverMe: true });
    expect(r.coverMeCleared).toBe(true);
    expect(get('n').coverMe).toBe(false);
  });

  it('narrowing the scope of a covering carrier clears coverMe and says so', () => {
    seed([{ id: 'c', slackId: 'UC', identityType: 'carrier', scopeVersion: 2, operators: ['*'], domiciles: ['*'], coverMe: true }]);
    const r = cb.upsert({ id: 'c', operators: ['TUZR'] });
    expect(r.coverMeCleared).toBe(true);
    expect(get('c').coverMe).toBe(false);
  });

  it('automation can never set coverMe', () => {
    seed([{ id: 'i', slackId: 'UI', identityType: 'internal' }]);
    cb.upsert({ id: 'i', coverMe: true }, { operator: false, via: 'recheck' });
    expect(get('i').coverMe).toBeFalsy();
  });
});

describe('per-scope MCS Buddy overlap', () => {
  const mcs = (id, slackId, scope) => Object.assign({ id, slackId, name: id, identityType: 'mcs', scopeVersion: 2, enabled: true }, scope);

  it('two enabled MCS Buddies coexist only with disjoint scopes', () => {
    seed([mcs('m1', 'U1', { operators: ['*'], domiciles: ['ABE40'] })]);
    const ok = cb.upsert(mcs('m2', 'U2', { operators: ['*'], domiciles: ['AVP40'] }));
    expect(ok.ok).toBe(true);
    const clash = cb.upsert(mcs('m3', 'U3', { operators: ['TUZR'], domiciles: ['ABE40'] }));
    expect(clash).toMatchObject({ ok: false, error: 'MCS_SCOPE_OVERLAP' });
    expect(clash.conflicts).toEqual([{ id: 'm1', name: 'm1' }]);
    expect(get('m3')).toBeUndefined();
  });

  it('a disabled buddy does not conflict; an edit that does not touch scope is not blocked', () => {
    seed([mcs('m1', 'U1', { operators: ['*'], domiciles: ['*'] }), mcs('m2', 'U2', { operators: ['*'], domiciles: ['*'], enabled: false })]);
    expect(cb.upsert({ id: 'm2', title: 'x' }).ok).toBe(true);
    expect(cb.upsert({ id: 'm2', enabled: true })).toMatchObject({ ok: false, error: 'MCS_SCOPE_OVERLAP' });
  });
});

describe('contacts:role-preview / role-apply', () => {
  it('previews, applies on a matching hash, locks the written fields and audits them', async () => {
    seed([{ id: 'a', slackId: 'UA', name: 'Ann', identityType: 'unknown', updatedAt: 't0' }]);
    const pv = await call('contacts:role-preview', { id: 'a', role: 'carrier', scope: SC });
    expect(pv.ok).toBe(true);
    expect(pv.blocked).toEqual([]);
    expect(pv.changes.map((c) => c.field)).toEqual(expect.arrayContaining(['identityType', 'operators', 'domiciles', 'scopeVersion']));
    expect(pv.scopeText).toBe('Can ask about TUZR units at ABE40.');
    const r = await call('contacts:role-apply', { id: 'a', role: 'carrier', scope: SC, expectHash: pv.hash });
    expect(r.ok).toBe(true);
    expect(get('a')).toMatchObject({ identityType: 'carrier', operators: ['TUZR'], domiciles: ['ABE40'], scopeVersion: 2, lifecyclePermission: 'not_allowed' });
    expect(get('a').locks.identityType).toMatchObject({ by: 'operator', via: 'role' });
    expect(store.load('contactAuditLog', []).some((e) => e.field === 'identityType' && e.via === 'role' && e.to === 'carrier')).toBe(true);
  });

  it('a stale hash writes nothing', async () => {
    seed([{ id: 'a', slackId: 'UA', identityType: 'unknown', updatedAt: 't0' }]);
    const pv = await call('contacts:role-preview', { id: 'a', role: 'internal' });
    cb.upsert({ id: 'a', title: 'changed meanwhile' });
    const r = await call('contacts:role-apply', { id: 'a', role: 'internal', expectHash: pv.hash });
    expect(r).toMatchObject({ ok: false, code: 'STALE_PREVIEW' });
    expect(get('a').identityType).toBe('unknown');
  });

  it('a carrier role needs a scope: preview reports it blocked and apply refuses', async () => {
    seed([{ id: 'a', slackId: 'UA', identityType: 'unknown' }]);
    const pv = await call('contacts:role-preview', { id: 'a', role: 'carrier' });
    expect(pv.blocked.length).toBe(1);
    expect(await call('contacts:role-apply', { id: 'a', role: 'carrier', expectHash: pv.hash })).toMatchObject({ ok: false, code: 'BLOCKED' });
  });

  it('changing a trusted carrier to Vendor forces not_allowed and no covering', async () => {
    seed([{ id: 'a', slackId: 'UA', identityType: 'internal', lifecyclePermission: 'trusted_autonomous', coverMe: true, updatedAt: 't0' }]);
    const pv = await call('contacts:role-preview', { id: 'a', role: 'vendor', scope: SC });
    await call('contacts:role-apply', { id: 'a', role: 'vendor', scope: SC, expectHash: pv.hash });
    expect(get('a')).toMatchObject({ identityType: 'vendor', lifecyclePermission: 'not_allowed', createWrPermission: 'not_allowed', coverMe: false });
  });

  it('MCS overlap: refused unless demoteConflicting, then the other buddy becomes Internal (both audited)', async () => {
    seed([
      { id: 'm1', slackId: 'U1', name: 'Old', identityType: 'mcs', scopeVersion: 2, operators: ['*'], domiciles: ['*'], updatedAt: 't0' },
      { id: 'a', slackId: 'UA', name: 'New', identityType: 'unknown', updatedAt: 't0' },
    ]);
    const pv = await call('contacts:role-preview', { id: 'a', role: 'mcs' });
    expect(pv.conflicts).toEqual([{ id: 'm1', name: 'Old' }]);
    expect(await call('contacts:role-apply', { id: 'a', role: 'mcs', expectHash: pv.hash })).toMatchObject({ ok: false, code: 'MCS_SCOPE_OVERLAP' });
    expect(get('a').identityType).toBe('unknown');
    const r = await call('contacts:role-apply', { id: 'a', role: 'mcs', expectHash: pv.hash, demoteConflicting: true });
    expect(r.ok).toBe(true);
    expect(r.demoted).toEqual(['m1']);
    expect(get('m1').identityType).toBe('internal');
    expect(get('a').identityType).toBe('mcs');
    const audit = store.load('contactAuditLog', []).filter((e) => e.field === 'identityType');
    expect(audit.map((e) => e.contactId).sort()).toEqual(['a', 'm1']);
  });

  it('rejects extra keys and bad input', async () => {
    seed([{ id: 'a', slackId: 'UA' }]);
    expect(await call('contacts:role-preview', { id: 'a', role: 'boss' })).toMatchObject({ ok: false, code: 'INVALID_INPUT', field: 'role' });
    expect(await call('contacts:role-preview', { id: 'a', role: 'mcs', extra: 1 })).toMatchObject({ ok: false, field: 'extra' });
    expect(await call('contacts:role-preview', { id: 'a', role: 'carrier', scope: { operators: ['<x>'], domiciles: [] } })).toMatchObject({ ok: false, field: 'scope' });
    expect(await call('contacts:role-apply', { id: 'a', role: 'mcs', expectHash: 'zz' })).toMatchObject({ ok: false, field: 'expectHash' });
    expect(await call('contacts:role-preview', { id: 'nope', role: 'mcs' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
});

describe('bulk edit', () => {
  const people = () => [
    { id: 'a', slackId: 'UA', name: 'A', identityType: 'carrier', scopeVersion: 2, operators: ['T'], domiciles: ['X'], updatedAt: 't0' },
    { id: 'b', slackId: 'UB', name: 'B', identityType: 'carrier', scopeVersion: 2, operators: ['T'], domiciles: ['X'], lifecyclePermission: 'may_request', updatedAt: 't0' },
    { id: 'v', slackId: 'UV', name: 'V', identityType: 'vendor', scopeVersion: 2, operators: ['T'], domiciles: ['X'], updatedAt: 't0' },
  ];

  it('previews every contact old -> new, reports vendor-locked ones as skipped, applies on a matching hash', async () => {
    seed(people());
    const input = { ids: ['a', 'b', 'v'], change: { lifecyclePermission: 'may_request' } };
    const pv = await call('contacts:bulk-preview', input);
    expect(pv.ok).toBe(true);
    expect(pv.items.map((i) => i.id)).toEqual(['a']);
    expect(pv.items[0].changes[0]).toMatchObject({ field: 'lifecyclePermission', from: 'not_allowed', to: 'may_request', widening: true });
    expect(pv.skipped).toEqual(expect.arrayContaining([{ id: 'v', reason: 'VENDOR_LOCKED' }, { id: 'b', reason: 'NO_CHANGE' }]));
    const r = await call('contacts:bulk-apply', Object.assign({ expectHash: pv.hash }, input));
    expect(r).toMatchObject({ ok: true, applied: 1, failed: [] });
    expect(get('a').lifecyclePermission).toBe('may_request');
    expect(get('v').lifecyclePermission).not.toBe('may_request');
    expect(get('a').locks.lifecyclePermission.via).toBe('bulk');
  });

  it('a stale hash applies nothing', async () => {
    seed(people());
    const input = { ids: ['a'], change: { autoReply: 'off' } };
    const pv = await call('contacts:bulk-preview', input);
    cb.upsert({ id: 'a', title: 'x' });
    expect(await call('contacts:bulk-apply', Object.assign({ expectHash: pv.hash }, input))).toMatchObject({ ok: false, code: 'STALE_PREVIEW' });
    expect(get('a').autoReply).toBeUndefined();
  });

  it('covering in bulk is skipped for a narrow carrier; Trusted is never accepted in bulk; ids are capped', async () => {
    seed(people());
    const pv = await call('contacts:bulk-preview', { ids: ['a'], change: { coverMe: true } });
    expect(pv.items).toEqual([]);
    expect(pv.skipped).toEqual([{ id: 'a', reason: 'COVER_NEEDS_ALL_SCOPE' }]);
    expect(await call('contacts:bulk-preview', { ids: ['a'], change: { lifecyclePermission: 'trusted_autonomous' } })).toMatchObject({ ok: false, field: 'change.lifecyclePermission' });
    const many = Array.from({ length: 201 }, (_, i) => 'id' + i);
    expect(await call('contacts:bulk-preview', { ids: many, change: { enabled: false } })).toMatchObject({ ok: false, field: 'ids' });
    expect(await call('contacts:bulk-preview', { ids: ['a'], change: { bogus: 1 } })).toMatchObject({ ok: false, field: 'change.bogus' });
  });

  it('a bulk scope change needs both dimensions', async () => {
    seed(people());
    const pv = await call('contacts:bulk-preview', { ids: ['a'], change: { scope: { operators: ['T'], domiciles: [] } } });
    expect(pv.items).toEqual([]);
    expect(pv.skipped[0].id).toBe('a');
  });
});

describe('people:overview', () => {
  it('counts capabilities per role', async () => {
    seed([
      { id: 'a', slackId: 'UA', identityType: 'carrier', scopeVersion: 2, operators: ['T'], domiciles: ['X'], lifecyclePermission: 'may_request', primaryForTickets: true },
      { id: 'b', slackId: 'UB', identityType: 'internal', autoReply: 'off', coverMe: true, enabled: false },
      { id: 'n', identityType: 'internal' },   // no Slack id: not a person row
    ]);
    const { roles } = await call('people:overview');
    expect(roles.carrier).toMatchObject({ total: 1, scopeLimited: 1, primaryForTickets: 1 });
    expect(roles.carrier.lifecycle.may_request).toBe(1);
    expect(roles.internal).toMatchObject({ total: 1, scopeAll: 1, autoReplyOff: 1, coverOn: 1, disabled: 1 });
  });
});
