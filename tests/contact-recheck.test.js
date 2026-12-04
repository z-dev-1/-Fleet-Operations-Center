// Slice 12: 7-day Slack re-check of auto-added contacts (DESIGN 22, AC-20).
// Part 1: schedule logic with a fake clock, fake sync and fake contact book.
// Part 2: the real contact-sync + contact-book on a temp-dir store with a fake Slack profile (locks hold).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-recheck-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const recheck = require('../src/slack/contact-recheck');
const realStore = require('../src/store');
const contactBook = require('../src/services/contact-book');
const slackSend = require('../src/scrapers/slack_send');

const DAY = 24 * 3600 * 1000;
const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

function harness(contacts, over) {
  const data = { contacts };
  const store = { load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
  const writes = [];
  const contactBookFake = { upsert: (patch, opts) => { writes.push({ patch, opts }); const i = data.contacts.findIndex(c => c.id === patch.id); if (i > -1) Object.assign(data.contacts[i], patch); return { ok: true }; } };
  const synced = [];
  const h = { clock: T0, auth: true, leader: true, fail: new Set() };
  const deps = {
    store, contactBook: contactBookFake, avatars: null, logger: { warn() {}, info() {} },
    sync: { syncSender: async (id, o) => { synced.push({ id, o }); return h.fail.has(id) ? { ok: false, error: 'x' } : { ok: true, action: 'none' }; } },
    cluster: { mayRunProduction: () => h.leader }, isAuthenticated: () => h.auth, now: () => h.clock,
  };
  Object.assign(deps, over || {});
  return Object.assign(h, { deps, writes, synced, data });
}
const auto = (id, ageDays, over) => Object.assign({ id, slackId: 'S' + id, name: id, autoAddedAt: iso(T0 - ageDays * DAY) }, over || {});

describe('schedule', () => {
  it('is not due at 6 days 23 h, due at 7 days, and again 7 days after lastRecheckAt', () => {
    const c = auto('a', 0);
    expect(recheck.dueContacts([c], T0 + 7 * DAY - 3600000)).toHaveLength(0);
    expect(recheck.dueContacts([c], T0 + 7 * DAY)).toHaveLength(1);
    const again = Object.assign({}, c, { lastRecheckAt: iso(T0 + 7 * DAY) });
    expect(recheck.dueContacts([again], T0 + 14 * DAY - 1)).toHaveLength(0);
    expect(recheck.dueContacts([again], T0 + 14 * DAY)).toHaveLength(1);
  });

  it('counts auto-added by marker, source or permissionSource, using addedAt/createdAt when autoAddedAt is missing', () => {
    const old = iso(T0 - 8 * DAY);
    const list = [
      { id: '1', slackId: 'S1', source: 'dm-autoreply', addedAt: old },
      { id: '2', slackId: 'S2', permissionSource: 'dm-discovery', createdAt: old },
      { id: '3', slackId: 'S3', permissionSource: 'auto-classified-v1', createdAt: old },
      { id: '4', slackId: 'S4', permissionSource: 'operator-edit', createdAt: old },   // added by hand
      { id: '5', slackId: 'S5', createdAt: old },                                       // roster / legacy
      { id: '6', permissionSource: 'dm-discovery', createdAt: old },                    // no slack id
    ];
    expect(recheck.dueContacts(list, T0).map(c => c.id)).toEqual(['1', '2', '3']);
  });
});

describe('runOnce', () => {
  it('does nothing when this host is not the production leader or Slack is not authenticated', async () => {
    const h = harness([auto('a', 8)]);
    h.leader = false;
    expect(await recheck.runOnce(h.deps)).toMatchObject({ ran: false, reason: 'not-leader' });
    h.leader = true; h.auth = false;
    expect(await recheck.runOnce(h.deps)).toMatchObject({ ran: false, reason: 'not-authenticated' });
    expect(h.synced).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it('checks due contacts through syncSender (force, via recheck), stamps lastRecheckAt, and caps at 20', async () => {
    const h = harness(Array.from({ length: 25 }, (_, i) => auto('c' + i, 8 + i * 0.01)));
    const r = await recheck.runOnce(h.deps);
    expect(r).toMatchObject({ ran: true, due: 20, checked: 20, failed: 0 });
    expect(h.synced).toHaveLength(20);
    expect(h.synced[0].o).toMatchObject({ force: true, via: 'recheck' });
    const stamps = h.writes.filter(w => w.patch.lastRecheckAt);
    expect(stamps).toHaveLength(20);
    for (const w of h.writes) expect(w.opts).toMatchObject({ operator: false });
    expect(stamps[0].patch.lastRecheckAt).toBe(iso(T0));
    // the 20 just checked are not due again; the other 5 still are
    expect(recheck.dueContacts(h.data.contacts, T0)).toHaveLength(5);
  });

  it('a failed check is retried after 1 day, not 7', async () => {
    const h = harness([auto('a', 8)]);
    h.fail.add('Sa');
    const r = await recheck.runOnce(h.deps);
    expect(r).toMatchObject({ checked: 0, failed: 1 });
    expect(recheck.dueContacts(h.data.contacts, T0 + DAY - 1000)).toHaveLength(0);
    expect(recheck.dueContacts(h.data.contacts, T0 + DAY)).toHaveLength(1);
  });

  it('never writes identity or permission fields itself', async () => {
    const h = harness([auto('a', 8)]);
    await recheck.runOnce(h.deps);
    for (const w of h.writes) {
      for (const k of Object.keys(w.patch)) expect(['id', 'slackId', 'lastRecheckAt', 'suggestedChanges']).toContain(k);
    }
  });

  it('suggests archiving a newly deactivated person (never archives)', async () => {
    const h = harness([auto('a', 8)]);
    h.deps.sync.syncSender = async () => { h.data.contacts[0].slackFlags = { deleted: true }; return { ok: true }; };
    await recheck.runOnce(h.deps);
    const sug = h.writes.find(w => w.patch.suggestedChanges);
    expect(sug.patch.suggestedChanges.archived).toMatchObject({ value: true, source: 'recheck' });
    expect(sug.opts.via).toBe('suggest');
    expect(h.writes.some(w => 'archived' in w.patch)).toBe(false);
  });

  it('start arms an unref hourly timer', () => {
    const calls = [];
    const timer = { unref: vi.fn() };
    const h = harness([]);
    recheck.start({}, Object.assign({}, h.deps, { setInterval: (fn, ms) => { calls.push(ms); return timer; } }));
    expect(calls).toEqual([3600000]);
    expect(timer.unref).toHaveBeenCalled();
  });
});

describe('with the real contact-sync and contact-book (locks hold)', () => {
  beforeEach(() => {
    realStore.save('contacts', []);
    realStore.save('contactsTombstones', []);
    realStore.save('slackIdentityChangeLog', []);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('a due re-check leaves a manual MCS Buddy as MCS Buddy and records the automatic value as a suggestion', async () => {
    const d = contactBook.discoverFromDM({ slackId: 'U_RC1', name: 'RC One', channelId: 'D1' });
    contactBook.update({ id: d.id, identityType: 'mcs', email: 'rc1@amazon.com', operators: ['TUZR'], domiciles: ['ABE40'], lifecyclePermission: 'may_request', createWrPermission: 'not_allowed' });
    // make the discovery old enough to be due
    const all = realStore.load('contacts', []);
    all.find(c => c.id === d.id).autoAddedAt = iso(Date.now() - 8 * DAY);
    realStore.save('contacts', all);
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue({
      slackId: 'U_RC1', realName: 'RC One', displayName: 'rc', email: 'rc1@amazon.com', emailDomain: 'amazon.com', title: 'Fleet Specialist',
      timezone: 'UTC', customFields: {}, retrievedAt: iso(Date.now()), source: 'slack.users.info',
    });
    const r = await recheck.runOnce({ cluster: { mayRunProduction: () => true }, isAuthenticated: () => true, avatars: null });
    expect(r).toMatchObject({ ran: true, due: 1, checked: 1 });
    const c = realStore.load('contacts', []).find(x => x.id === d.id);
    expect(c.identityType).toBe('mcs');
    expect(c.operators).toEqual(['TUZR']);
    expect(c.suggestedChanges.identityType.value).toBe('internal');
    expect(Date.parse(c.lastRecheckAt)).toBeGreaterThan(Date.now() - 60000);
    expect(c.lifecyclePermission).not.toBe('trusted_autonomous');
    expect(c.coverMe).toBeFalsy();
    expect(c.autoReply).toBeUndefined();
  });
});
