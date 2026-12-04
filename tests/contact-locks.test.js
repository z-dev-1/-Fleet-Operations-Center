import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-locks-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');
const locks = require('../src/services/contact-locks');
const { registerPeopleHandlers } = require('../src/ipc/people');

const handlers = {};
registerPeopleHandlers({}, { handle: (ch, fn) => { handlers[ch] = fn; } });
const call = (ch, arg) => handlers[ch]({}, arg);
const get = (id) => store.load('contacts', []).find((c) => c.id === id);

beforeEach(() => { store.save('contacts', []); store.save('slackIdentityChangeLog', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('contact-locks (pure helpers)', () => {
  it('lists the lockable fields and the system-owned ones', () => {
    for (const f of ['identityType', 'operators', 'domiciles', 'scopeVersion', 'lifecyclePermission', 'createWrPermission', 'coverMe', 'autoReply', 'enabled', 'phone', 'primaryForTickets', 'hidden', 'archived', 'name', 'organization', 'title', 'email']) {
      expect(locks.LOCKABLE).toContain(f);
    }
    expect(locks.SYSTEM_FIELDS.sort()).toEqual(['autoAddedAt', 'lastManualReplyAt', 'lastRecheckAt', 'locks', 'roleSuggestionDismissed', 'suggestedChanges']);
  });

  it('isManual reads locks[field]; manual:true is not stored', () => {
    expect(locks.isManual({ locks: { phone: { by: 'operator' } } }, 'phone')).toBe(true);
    expect(locks.isManual({ locks: {} }, 'phone')).toBe(false);
    expect(locks.isManual({ manual: true }, 'phone')).toBe(false);
    expect(locks.isManual(null, 'phone')).toBe(false);
  });

  it('sameValue treats blanks as equal and compares arrays by content', () => {
    expect(locks.sameValue(undefined, '')).toBe(true);
    expect(locks.sameValue([], undefined)).toBe(true);
    expect(locks.sameValue(['A'], ['A'])).toBe(true);
    expect(locks.sameValue(['A'], ['B'])).toBe(false);
  });

  it('addSuggestion keeps one entry per field, newest wins, cap 10, same value is not a change', () => {
    let m = {};
    let r = locks.addSuggestion(m, 'identityType', 'internal', { source: 'a', at: '2026-01-01T00:00:00Z' });
    expect(r.changed).toBe(true);
    m = r.map;
    r = locks.addSuggestion(m, 'identityType', 'internal', { source: 'b', at: '2026-01-02T00:00:00Z' });
    expect(r.changed).toBe(false);
    expect(r.map.identityType.source).toBe('a');
    r = locks.addSuggestion(m, 'identityType', 'carrier', { source: 'c', at: '2026-01-03T00:00:00Z' });
    expect(r.map.identityType.value).toBe('carrier');
    let big = {};
    for (let i = 0; i < 14; i++) big = locks.addSuggestion(big, 'f' + i, i, { source: 's', at: '2026-01-' + String(i + 1).padStart(2, '0') }).map;
    expect(Object.keys(big).length).toBe(10);
    expect(big.f0).toBeUndefined();
    expect(big.f13).toBeDefined();
  });
});

describe('locks through contact-book.upsert', () => {
  it('an operator edit locks exactly the changed lockable fields and marks permissionSource operator-edit', () => {
    const r = cb.upsert({ slackId: 'U1', name: 'Pat', identityType: 'carrier', operators: ['tuzr'] });
    let c = get(r.id);
    expect(Object.keys(c.locks).sort()).toEqual(['identityType', 'name', 'operators']);
    expect(c.locks.identityType.by).toBe('operator');
    expect(c.permissionSource).toBe('operator-edit');
    cb.update({ id: r.id, name: 'Pat', title: 'Lead' }); // name unchanged, title is new
    c = get(r.id);
    expect(c.locks.title).toBeTruthy();
    expect(c.locks.name.at).toBe(get(r.id).locks.name.at);
  });

  it('automation cannot change a locked field; the value is kept as a suggestion and reported', () => {
    const r = cb.upsert({ slackId: 'U1', name: 'Pat', title: 'Fleet Lead' });
    const res = cb.upsert({ slackId: 'U1', title: 'Driver' }, { operator: false, via: 'contact-sync' });
    expect(res.suggested).toEqual(['title']);
    const c = get(r.id);
    expect(c.title).toBe('Fleet Lead');
    expect(c.suggestedChanges.title.value).toBe('Driver');
    expect(c.suggestedChanges.title.source).toBe('contact-sync');
  });

  it('automation still fills an unlocked field', () => {
    const d = cb.discoverFromDM({ slackId: 'U2', name: 'Sam', channelId: 'D1' });
    cb.upsert({ slackId: 'U2', title: 'Dispatcher' }, { operator: false, via: 'contact-sync' });
    expect(get(d.id).title).toBe('Dispatcher');
  });

  it('a stale full-object editor save does not remove a lock', () => {
    const r = cb.upsert({ slackId: 'U1', name: 'Pat', title: 'Lead' });
    const stale = Object.assign({}, get(r.id), { locks: {}, suggestedChanges: { x: 1 } });
    cb.update(stale);
    expect(get(r.id).locks.title).toBeTruthy();
    expect(get(r.id).suggestedChanges).toBeUndefined();
  });
});

describe('people handlers: accept, dismiss, unlock', () => {
  function withSuggestion() {
    const r = cb.upsert({ slackId: 'U1', name: 'Pat', title: 'Lead' });
    cb.upsert({ slackId: 'U1', title: 'Driver' }, { operator: false, via: 'contact-sync' });
    return r.id;
  }

  it('accept applies the value as an operator write, locks it, clears the suggestion and audits', async () => {
    const id = withSuggestion();
    const res = await call('contacts:accept-suggestion', { id, field: 'title' });
    expect(res.ok).toBe(true);
    const c = get(id);
    expect(c.title).toBe('Driver');
    expect(c.locks.title.via).toBe('suggestion-accept');
    expect(c.suggestedChanges).toBeUndefined();
    expect(store.load('slackIdentityChangeLog', []).some((e) => e.change === 'suggestion-accepted' && e.field === 'title')).toBe(true);
  });

  it('dismiss removes only that suggestion and keeps the lock', async () => {
    const id = withSuggestion();
    const res = await call('contacts:dismiss-suggestion', { id, field: 'title' });
    expect(res.ok).toBe(true);
    const c = get(id);
    expect(c.title).toBe('Lead');
    expect(c.suggestedChanges || {}).toEqual({});
    expect(c.locks.title).toBeTruthy();
  });

  it('unlock removes the lock so automation can update the field again', async () => {
    const id = withSuggestion();
    const res = await call('contacts:unlock', { id, field: 'title' });
    expect(res.ok).toBe(true);
    expect(get(id).locks.title).toBeUndefined();
    cb.upsert({ slackId: 'U1', title: 'Driver' }, { operator: false, via: 'contact-sync' });
    expect(get(id).title).toBe('Driver');
  });

  it('validates input and reports missing things without throwing', async () => {
    const id = withSuggestion();
    expect((await call('contacts:unlock', { id, field: 'bogus' })).code).toBe('INVALID_INPUT');
    expect((await call('contacts:unlock', { id, field: 'phone' })).code).toBe('NOT_LOCKED');
    expect((await call('contacts:unlock', { id, field: 'title', extra: 1 })).code).toBe('INVALID_INPUT');
    expect((await call('contacts:unlock', null)).code).toBe('INVALID_INPUT');
    expect((await call('contacts:accept-suggestion', { id: 'nope', field: 'title' })).code).toBe('NOT_FOUND');
    expect((await call('contacts:accept-suggestion', { id, field: 'email' })).code).toBe('NO_SUGGESTION');
  });
});
