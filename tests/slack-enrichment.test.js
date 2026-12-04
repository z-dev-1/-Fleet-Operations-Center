// Slice 11: Slack profile enrichment (users.info capture), safe-metadata patch and the contact backfill.
// Injected fakes only: a scripted raw transport for slack_send, an in-memory store, a fake contact book.
// No network, no Slack, no Electron.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const enrichment = require('../src/slack/profile-enrichment');
const backfill = require('../src/slack/contact-backfill');
const { createTeamCache } = require('../src/slack/team-cache');

const FORBIDDEN = ['identityType', 'operators', 'domiciles', 'lifecyclePermission', 'createWrPermission', 'coverMe',
  'enabled', 'autoReply', 'phone', 'primaryForTickets', 'scopeVersion', 'permissionSource', 'allowedDataCategories',
  'permittedRequestTypes', 'locks', 'suggestedChanges'];

function memStore(seed) {
  const data = Object.assign({}, seed || {});
  return {
    load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d),
    save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); },
    _data: data,
  };
}

let ss; let raw; let calls;
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slk-enrich-'));
  require('../src/config/paths').setDataDir(dir);
  fs.writeFileSync(path.join(dir, 'slack_config.json'), JSON.stringify({ token: 'xoxc-test', allCookieHeader: 'd=test' }));
  const p = require.resolve('../src/scrapers/slack_send.js');
  delete require.cache[p];
  ss = require('../src/scrapers/slack_send.js');
});
beforeEach(() => {
  calls = [];
  raw = {};
  ss._resetForTests();
  ss._setRawRequestForTests(async (method, params) => {
    calls.push([method, params]);
    const r = raw[method];
    return typeof r === 'function' ? r(params) : (r || { ok: false, error: 'unscripted:' + method });
  });
});

const slackUser = (over) => Object.assign({
  id: 'U1', team_id: 'TOWN', tz: 'America/New_York', tz_label: 'Eastern Standard Time', real_name: 'Pat Doe',
  profile: {
    real_name: 'Pat Doe', display_name: 'pat', email: 'Pat@Amazon.com', title: 'Fleet Specialist', phone: '(484) 555-0199',
    image_72: 'https://avatars.slack-edge.com/a/72.png', image_192: 'https://avatars.slack-edge.com/a/192.png',
    fields: { Xf1: { value: 'Operations', alt: '' }, Xf2: { value: 'x'.repeat(300) }, Xf9: { value: 'secret hobby' } },
  },
}, over || {});

describe('fetchUserProfileDetailed', () => {
  it('captures email, title, tz, custom fields, flags, team id and photo URLs from one users.info call (AC-16)', async () => {
    raw['users.info'] = { ok: true, user: slackUser({ is_restricted: true, is_stranger: false, is_enterprise_user: true }) };
    const r = await ss.fetchUserProfileDetailed('U1', { schema: { Xf1: 'Department', Xf2: 'What I Do' } });
    expect(r.ok).toBe(true);
    const p = r.profile;
    expect(p).toMatchObject({ email: 'Pat@Amazon.com', emailDomain: 'amazon.com', title: 'Fleet Specialist', timezone: 'America/New_York',
      timezoneLabel: 'Eastern Standard Time', team: 'TOWN', isRestricted: true, isStranger: false, isEnterpriseUser: true });
    expect(p.photoUrls).toEqual({ p72: 'https://avatars.slack-edge.com/a/72.png', p192: 'https://avatars.slack-edge.com/a/192.png' });
    expect(p.imageUrl).toBe('https://avatars.slack-edge.com/a/192.png');
    expect(p.slackPhone).toBe('(484) 555-0199');
    expect(p.customFields.Department).toBe('Operations');
    expect(p.customFields['What I Do']).toHaveLength(200);
    expect(Object.keys(p.customFields)).not.toContain('Xf9');          // unlabeled / not allow-listed
    expect(calls.map(c => c[0])).toEqual(['users.info']);               // no extra call
  });

  it('rejects non-https and over-long photo URLs and odd phone text', async () => {
    raw['users.info'] = { ok: true, user: slackUser({ profile: { image_72: 'http://x.slack-edge.com/a.png', image_192: 'https://x/' + 'a'.repeat(600), phone: '<script>' } }) };
    const p = (await ss.fetchUserProfileDetailed('U1')).profile;
    expect(p.photoUrls).toEqual({ p72: '', p192: '' });
    expect(p.slackPhone).toBe('');
  });

  it('tells a gone person from a failed request', async () => {
    raw['users.info'] = { ok: false, error: 'user_not_found' };
    expect(await ss.fetchUserProfileDetailed('U1')).toEqual({ ok: false, error: 'user_not_found' });
    raw['users.info'] = { ok: false, error: 'account_inactive' };
    expect((await ss.fetchUserProfileDetailed('U1')).error).toBe('account_inactive');
    raw['users.info'] = { ok: false, error: 'fatal_error' };
    expect((await ss.fetchUserProfileDetailed('U1')).error).toBe('transport');
  });

  it('fetchUserProfile stays a thin wrapper (profile or null)', async () => {
    raw['users.info'] = { ok: true, user: slackUser() };
    expect((await ss.fetchUserProfile('U1')).email).toBe('Pat@Amazon.com');
    raw['users.info'] = { ok: false, error: 'user_not_found' };
    expect(await ss.fetchUserProfile('U1')).toBeNull();
  });
});

describe('team.info and team.profile.get fetchers', () => {
  it('validate the response shape', async () => {
    raw['team.info'] = { ok: true, team: { id: 'T9', name: 'Sharpfleet LLC', domain: 'sharpfleet' } };
    expect(await ss.fetchTeamInfo('T9')).toEqual({ ok: true, team: { id: 'T9', name: 'Sharpfleet LLC', domain: 'sharpfleet' } });
    raw['team.info'] = { ok: true, team: { name: 'n'.repeat(121) } };
    expect((await ss.fetchTeamInfo('T9')).ok).toBe(false);
    expect((await ss.fetchTeamInfo('bad id!')).ok).toBe(false);
    raw['team.profile.get'] = { ok: true, profile: { fields: [{ id: 'Xf1', label: 'Department' }, { id: 5, label: 'x' }] } };
    expect(await ss.fetchTeamProfileSchema()).toEqual({ ok: true, fields: [{ id: 'Xf1', label: 'Department' }] });
  });
});

describe('safeMetadataPatch', () => {
  const profile = () => ({
    slackId: 'U1', email: 'a@b.com', title: 'T', timezone: 'UTC', timezoneLabel: 'UTC', customFields: { Department: 'Ops' },
    imageUrl: 'https://x.slack-edge.com/1.png', photoUrls: { p72: 'https://x.slack-edge.com/1.png', p192: '' }, team: 'TOTHER',
    isBot: false, deleted: false, isRestricted: false, isUltraRestricted: false, isStranger: true, slackPhone: '555-0100',
    retrievedAt: '2026-01-01T00:00:00.000Z', source: 'slack.users.info', phone: '555-0199', org: 'X',
  });
  it('only returns allow-listed fields and never copies Slack phone into phone', () => {
    const patch = enrichment.safeMetadataPatch(profile(), { company: 'Sharpfleet LLC', ownTeamId: 'TOWN' });
    for (const k of Object.keys(patch)) expect(enrichment.SAFE_FIELDS).toContain(k);
    for (const k of FORBIDDEN) expect(patch).not.toHaveProperty(k);
    expect(patch).toMatchObject({ slackPhone: '555-0100', slackTeamId: 'TOTHER', slackTeamName: 'Sharpfleet LLC', slackLookup: 'ok' });
    expect(patch.slackFlags).toEqual({ bot: false, deleted: false, guest: false, ultraGuest: false, stranger: true, connect: true });
  });
  it('omits blanks so the no-blank merge never sees them', () => {
    const patch = enrichment.safeMetadataPatch({ slackId: 'U1', email: '', title: '', retrievedAt: 'x', source: 's' });
    expect(Object.keys(patch).sort()).toEqual(['slackLookup', 'slackProfileRetrievedAt']);
  });
});

describe('backfillContacts', () => {
  const profileFor = (id, team) => ({
    slackId: id, email: id.toLowerCase() + '@x.com', title: 'Dispatcher', timezone: 'UTC', timezoneLabel: 'UTC', customFields: {},
    imageUrl: '', photoUrls: { p72: 'https://avatars.slack-edge.com/' + id + '.png', p192: '' }, team,
    isBot: false, deleted: false, isRestricted: false, isUltraRestricted: false, isStranger: team !== 'TOWN',
    slackPhone: '', retrievedAt: '2026-02-02T00:00:00.000Z', source: 'slack.users.info',
  });
  function harness(contacts, slackImpl) {
    const store = memStore({ contacts });
    const upserts = [];
    const infoCalls = [];
    const slack = {
      fetchTeamInfo: async (t) => { infoCalls.push(t); return { ok: true, team: { id: t, name: 'Org ' + t, domain: 'd' } }; },
      fetchTeamProfileSchema: async () => ({ ok: true, fields: [{ id: 'Xf1', label: 'Department' }] }),
      checkLiveAuth: async () => ({ authenticated: true, teamId: 'TOWN' }),
      isAuthenticated: () => true,
      fetchUserProfileDetailed: slackImpl,
    };
    const contactBook = { upsert: (patch, opts) => { upserts.push({ patch, opts }); return { ok: true, id: patch.id }; } };
    const progress = [];
    const deps = { store, slack, contactBook, teamCache: createTeamCache({ store, slack }), emit: () => {}, logger: { warn() {}, info() {} },
      now: () => '2026-03-03T00:00:00.000Z', cluster: { mayRunProduction: () => true } };
    return { store, upserts, infoCalls, progress, deps, slack };
  }
  const people = () => [
    { id: 'c1', slackId: 'U1', name: 'A' },
    { id: 'c2', slackId: 'U2', name: 'B', email: 'b@x.com', title: 't', timezone: 'UTC', slackProfileRetrievedAt: 'x', photoUrls: { p72: 'https://x.slack-edge.com/b.png' } },
    { id: 'c3', slackId: 'U3', name: 'C' },
    { id: 'c4', slackId: 'U4', name: 'D' },
    { id: 'c5', name: 'No Slack id' },
  ];

  it('writes metadata only: patch keys are allow-listed, via backfill, automated (AC-16, AC-19, AC-20)', async () => {
    const h = harness(people(), async (id) => ({ ok: true, profile: profileFor(id, 'TOTHER') }));
    const r = await backfill.backfillContacts({ onProgress: (p) => h.progress.push(p) }, h.deps);
    expect(r).toMatchObject({ ok: true, total: 3, done: 3, failed: 0 });
    expect(h.upserts).toHaveLength(3);
    for (const u of h.upserts) {
      expect(u.opts).toEqual({ operator: false, via: 'backfill' });
      for (const k of Object.keys(u.patch)) expect(['id', 'slackId', ...enrichment.SAFE_FIELDS]).toContain(k);
      for (const k of FORBIDDEN) expect(u.patch).not.toHaveProperty(k);
    }
    expect(h.progress[h.progress.length - 1]).toEqual({ done: 3, total: 3 });
  });

  it('calls team.info once per distinct team id (AC-17) and skips our own team', async () => {
    const h = harness(people(), async (id) => ({ ok: true, profile: profileFor(id, id === 'U4' ? 'TOWN' : 'TOTHER') }));
    await backfill.backfillContacts({}, h.deps);
    expect(h.infoCalls).toEqual(['TOTHER']);
    expect(h.upserts.find(u => u.patch.slackId === 'U1').patch.slackTeamName).toBe('Org TOTHER');
    expect(h.upserts.find(u => u.patch.slackId === 'U4').patch).not.toHaveProperty('slackTeamName');
    const cache = h.store.load('slackTeamCache', null);
    expect(cache.byTeam.TOTHER.ok).toBe(true);
    expect(cache.ownTeamId).toBe('TOWN');
  });

  it('one failing contact never stops the pass; gone people get a lookup marker', async () => {
    const h = harness(people(), async (id) => {
      if (id === 'U1') return { ok: false, error: 'transport' };
      if (id === 'U3') return { ok: false, error: 'user_not_found' };
      return { ok: true, profile: profileFor(id, 'TOWN') };
    });
    const r = await backfill.backfillContacts({}, h.deps);
    expect(r).toMatchObject({ total: 3, done: 1, failed: 1, gone: 1 });
    const gone = h.upserts.find(u => u.patch.slackId === 'U3').patch;
    expect(gone.slackLookup).toBe('user_not_found');
    expect(Object.keys(gone).sort()).toEqual(['id', 'slackId', 'slackLookup', 'slackProfileRetrievedAt']);
    expect(h.upserts.some(u => u.patch.slackId === 'U1')).toBe(false);
  });

  it('force includes contacts that already have everything', async () => {
    const h = harness(people(), async (id) => ({ ok: true, profile: profileFor(id, 'TOWN') }));
    const r = await backfill.backfillContacts({ force: true }, h.deps);
    expect(r.total).toBe(4);
  });

  it('autoRun waits for the migration marker, runs once, and needs auth and the leader', async () => {
    const impl = async (id) => ({ ok: true, profile: profileFor(id, 'TOWN') });
    let h = harness(people(), impl);
    expect(await backfill.autoRun(h.deps)).toEqual({ ran: false, reason: 'migration-pending' });
    h.store.save('contactsMigrationState', { version: 1, vendorWipe: { done: true } });
    h.deps.cluster = { mayRunProduction: () => false };
    expect((await backfill.autoRun(h.deps)).reason).toBe('not-leader');
    h.deps.cluster = { mayRunProduction: () => true };
    h.deps.isAuthenticated = () => false;
    expect((await backfill.autoRun(h.deps)).reason).toBe('not-authenticated');
    h.deps.isAuthenticated = () => true;
    const first = await backfill.autoRun(h.deps);
    expect(first.ran).toBe(true);
    expect(h.store.load('slackBackfillState', {}).doneVersion).toBe(backfill.BACKFILL_VERSION);
    expect(await backfill.autoRun(h.deps)).toEqual({ ran: false, reason: 'already-done' });
  });
});
