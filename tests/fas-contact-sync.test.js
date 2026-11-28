import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'fas-sync-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const enrich = require('../src/slack/profile-enrichment');
const idResolver = require('../src/slack/identity-resolver');
const sync = require('../src/slack/contact-sync');
const profiles = require('../src/orcha/fas/sender-profiles');
const slackSend = require('../src/scrapers/slack_send');
const contactBook = require('../src/services/contact-book');

beforeEach(() => { store.save('contacts', []); store.save('slackIdentityMappings', {}); store.save('slackIdentityChangeLog', []); });
afterEach(() => { vi.restoreAllMocks(); try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} fs.mkdirSync(tmpDir, { recursive: true }); });

// ── profile-enrichment freshness gate (spec #9) ─────────────────────────────
describe('profile-enrichment — shouldEnrich', () => {
  it('first contact (no profile) → enrich', () => {
    expect(enrich.shouldEnrich(null, {}).enrich).toBe(true);
    expect(enrich.shouldEnrich({}, {}).reason).toBe('first-contact');
  });
  it('fresh profile within TTL → skip', () => {
    const r = enrich.shouldEnrich({ slackProfileRetrievedAt: new Date().toISOString() }, { needClassification: false });
    expect(r.enrich).toBe(false);
  });
  it('stale profile (older than TTL) → enrich', () => {
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const r = enrich.shouldEnrich({ slackProfileRetrievedAt: old }, {});
    expect(r.enrich).toBe(true);
    expect(r.reason).toMatch(/stale/);
  });
  it('force → enrich even if fresh', () => {
    const r = enrich.shouldEnrich({ slackProfileRetrievedAt: new Date().toISOString() }, { force: true });
    expect(r.enrich).toBe(true);
  });
  it('fresh profile + missing critical field + needClassification → skip (fresh wins)', () => {
    const r = enrich.shouldEnrich({ slackProfileRetrievedAt: new Date().toISOString(), email: '' }, { needClassification: true });
    expect(r.enrich).toBe(false);
    expect(r.reason).toBe('fresh profile within TTL (missing fields unfillable)');
  });
  it('A1 regression: fresh profile with empty org (never returned by Slack) → skip', () => {
    const c = { slackProfileRetrievedAt: new Date().toISOString(), email: 'z@amazon.com', title: 'Fleet Specialist', org: '', organization: '' };
    const r = enrich.shouldEnrich(c, { needClassification: true });
    expect(r.enrich).toBe(false);
    expect(r.reason).toMatch(/fresh profile within TTL/);
  });
  it('no profile + needClassification → enrich (first-contact)', () => {
    const r = enrich.shouldEnrich({ email: '', org: '' }, { needClassification: true });
    expect(r.enrich).toBe(true);
    expect(r.reason).toBe('first-contact');
  });
  it('stale profile with missing fields + needClassification → enrich (stale)', () => {
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const r = enrich.shouldEnrich({ slackProfileRetrievedAt: old, org: '' }, { needClassification: true });
    expect(r.enrich).toBe(true);
    expect(r.reason).toMatch(/stale/);
  });
  it('force and highRiskAction still enrich a fresh profile with missing fields', () => {
    const c = { slackProfileRetrievedAt: new Date().toISOString(), org: '' };
    expect(enrich.shouldEnrich(c, { needClassification: true, force: true }).enrich).toBe(true);
    const hr = enrich.shouldEnrich(c, { needClassification: true, highRiskAction: true });
    expect(hr.enrich).toBe(true);
    expect(hr.reason).toMatch(/high-risk/);
  });
  it('org is not a field that can force a re-fetch', () => {
    expect(enrich.CRITICAL_FIELDS).not.toContain('org');
  });
});

// ── identity-resolver classification (spec #11) ─────────────────────────────
describe('identity-resolver — classify', () => {
  it('amazon.com email → internal, high confidence', () => {
    const c = idResolver.classify({ slackId: 'U1', email: 'z@amazon.com', emailDomain: 'amazon.com' });
    expect(c.identityType).toBe('internal');
    expect(c.confidence).toBeGreaterThanOrEqual(0.95);
  });
  it('restricted amazon guest → internal but SUGGEST-tier confidence', () => {
    const c = idResolver.classify({ slackId: 'U2', email: 'g@amazon.com', emailDomain: 'amazon.com', isRestricted: true });
    expect(c.identityType).toBe('internal');
    expect(c.confidence).toBeLessThan(0.95);
  });
  it('known vendor domain mapping → vendor, high confidence', () => {
    store.save('slackIdentityMappings', { vendorDomains: { 'amerit.com': 'Amerit Fleet' }, domicilesByDomain: { 'amerit.com': ['ABE40'] } });
    const c = idResolver.classify({ slackId: 'U3', email: 'm@amerit.com', emailDomain: 'amerit.com' });
    expect(c.identityType).toBe('vendor');
    expect(c.vendor).toBe('Amerit Fleet');
  });
  it('bot/app account → unknown, low confidence', () => {
    const c = idResolver.classify({ slackId: 'U4', isBot: true });
    expect(c.identityType).toBe('unknown');
    expect(c.confidence).toBeLessThan(0.75);
  });
  it('operator-confirmed existing identity wins with confidence 1.0', () => {
    const c = idResolver.classify({ slackId: 'U5', email: 'x@carrier.com', emailDomain: 'carrier.com' },
      { existing: { identityType: 'internal', permissionSource: 'ui-edited', organization: 'Amazon' } });
    expect(c.identityType).toBe('internal');
    expect(c.confidence).toBe(1.0);
  });
  it('external unmapped domain → unknown, conservative confidence', () => {
    const c = idResolver.classify({ slackId: 'U6', email: 'x@randomco.com', emailDomain: 'randomco.com' });
    expect(c.identityType).toBe('unknown');
    expect(c.confidence).toBeLessThan(0.75);
  });
});

// ── contact-sync orchestration (spec #8/#9/#11/#15/#16) ──────────────────────
describe('contact-sync — syncSender', () => {
  it('AUTO_APPLY: internal @amazon.com auto-classifies, writes metadata + identity, NO trusted', async () => {
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue({
      slackId: 'U_INT', realName: 'Zila S', displayName: 'zila', email: 'zila@amazon.com', emailDomain: 'amazon.com',
      title: 'Fleet Specialist', timezone: 'America/New_York', customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    });
    const res = await sync.syncSender('U_INT', { name: 'Zila' });
    expect(res.ok).toBe(true);
    expect(res.action).toBe('applied');
    expect(res.identityType).toBe('internal');
    const p = profiles.resolveSender('U_INT', 'Zila');
    expect(p.type).toBe('internal');
    expect(p.lifecyclePermission).toBe('not_allowed'); // classification NEVER grants trusted/action
    // metadata persisted
    const c = store.load('contacts', []).find(x => x.slackId === 'U_INT');
    expect(c.email).toBe('zila@amazon.com');
    expect(c.slackProfileRetrievedAt).toBeTruthy();
    expect(c.permissionSource).toBe('auto-classified-v1');
    // provenance logged
    expect(sync.getChangeLog().some(e => e.slackId === 'U_INT' && e.change === 'identity')).toBe(true);
  });

  it('SUGGEST: weak signal stores a proposal, does NOT change effective permissions', async () => {
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue({
      slackId: 'U_SUG', realName: 'Driver Dan', displayName: 'dan', email: '', emailDomain: '',
      title: 'Driver', org: '', customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    });
    const res = await sync.syncSender('U_SUG', { name: 'Dan' });
    expect(res.action).toBe('suggested');
    const c = store.load('contacts', []).find(x => x.slackId === 'U_SUG');
    expect(c.suggestedIdentity).toBeTruthy();
    expect(c.suggestedIdentity.identityType).toBe('carrier');
    // effective identity stays unknown (not widened)
    const p = profiles.resolveSender('U_SUG', 'Dan');
    expect(p.type).toBe('unknown');
  });

  it('automated sync can NEVER persist trusted even if policy somehow returned it (gate)', async () => {
    // Force a trusted actors map but through the AUTOMATED path — the contact
    // book gate (operator:false) strips it on write.
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue({
      slackId: 'U_T', realName: 'T', email: 't@amazon.com', emailDomain: 'amazon.com', customFields: {}, retrievedAt: new Date().toISOString(),
    });
    await sync.syncSender('U_T', { trustedActors: { U_T: { lifecyclePermission: 'trusted_autonomous', createWrPermission: 'trusted_autonomous' } } });
    const p = profiles.resolveSender('U_T', 'T');
    // policy would apply the trusted map, but the automated contact-book write
    // gate downgrades it to may_request.
    expect(p.lifecyclePermission).toBe('may_request');
    expect(p.createWrPermission).toBe('may_request');
  });

  it('fresh profile → sync skips enrichment (no Slack call)', async () => {
    store.save('contacts', [{ id: 'c1', type: 'slack', slackId: 'U_FRESH', name: 'Fresh', identityType: 'internal',
      email: 'f@amazon.com', title: 'x', organization: 'Amazon', slackProfileRetrievedAt: new Date().toISOString() }]);
    const spy = vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue(null);
    const res = await sync.syncSender('U_FRESH', {});
    expect(res.action).toBe('none');
    expect(spy).not.toHaveBeenCalled();
  });

  it('A1: fresh contact with empty org → no Slack call, no upsert, no contacts.json rewrite', async () => {
    store.save('contacts', [{ id: 'c3', type: 'slack', slackId: 'U_NOORG', name: 'NoOrg', identityType: 'internal',
      email: 'n@amazon.com', title: 'x', slackProfileRetrievedAt: new Date().toISOString() }]);
    const fetchSpy = vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue(null);
    const upsertSpy = vi.spyOn(contactBook, 'upsert');
    const saveSpy = vi.spyOn(store, 'save');
    const res = await sync.syncSender('U_NOORG', {});
    expect(res.ok).toBe(true);
    expect(res.action).toBe('none');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(saveSpy.mock.calls.some(c => c[0] === 'contacts')).toBe(false);
  });

  it('A1: repeated polls after first contact fetch Slack once and write once', async () => {
    const fetchSpy = vi.spyOn(slackSend, 'fetchUserProfile').mockImplementation(async () => ({
      slackId: 'U_POLL', realName: 'Poll', email: 'p@amazon.com', emailDomain: 'amazon.com',
      title: 'Fleet Specialist', customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    }));
    const upsertSpy = vi.spyOn(contactBook, 'upsert');
    for (let i = 0; i < 5; i++) await sync.syncSender('U_POLL', { name: 'Poll' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).toHaveBeenCalledTimes(1);
  });

  it('A1: forced refresh where only retrievedAt changed → no upsert, no contacts.json rewrite', async () => {
    const prof = () => ({
      slackId: 'U_SAME', realName: 'Same', email: 's@amazon.com', emailDomain: 'amazon.com',
      title: 'Fleet Specialist', customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    });
    vi.spyOn(slackSend, 'fetchUserProfile').mockImplementation(async () => prof());
    await sync.syncSender('U_SAME', { name: 'Same' });           // first contact writes
    const before = store.load('contacts', []).find(x => x.slackId === 'U_SAME');
    const upsertSpy = vi.spyOn(contactBook, 'upsert');
    const saveSpy = vi.spyOn(store, 'save');
    const res = await sync.syncSender('U_SAME', { force: true }); // same data, new retrievedAt
    expect(res.ok).toBe(true);
    expect(res.enriched).toBe(true);
    expect(res.action).toBe('none');
    expect(upsertSpy).not.toHaveBeenCalled();
    expect(saveSpy.mock.calls.some(c => c[0] === 'contacts')).toBe(false);
    const after = store.load('contacts', []).find(x => x.slackId === 'U_SAME');
    expect(after).toEqual(before);
  });

  it('A1: forced refresh with a real data change still writes', async () => {
    let title = 'Fleet Specialist';
    vi.spyOn(slackSend, 'fetchUserProfile').mockImplementation(async () => ({
      slackId: 'U_CHG', realName: 'Chg', email: 'c@amazon.com', emailDomain: 'amazon.com',
      title, customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    }));
    await sync.syncSender('U_CHG', { name: 'Chg' });
    title = 'Fleet Manager';
    const upsertSpy = vi.spyOn(contactBook, 'upsert');
    await sync.syncSender('U_CHG', { force: true });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(store.load('contacts', []).find(x => x.slackId === 'U_CHG').title).toBe('Fleet Manager');
  });

  it('A1: stale profile with unchanged data still advances retrievedAt so later polls skip', async () => {
    const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const prof = () => ({
      slackId: 'U_STALE', realName: 'Stale', email: 'st@amazon.com', emailDomain: 'amazon.com',
      title: 'Fleet Specialist', customFields: {}, retrievedAt: new Date().toISOString(), source: 'slack.users.info',
    });
    const fetchSpy = vi.spyOn(slackSend, 'fetchUserProfile').mockImplementation(async () => prof());
    await sync.syncSender('U_STALE', { name: 'Stale' });
    const all = store.load('contacts', []);
    all.find(x => x.slackId === 'U_STALE').slackProfileRetrievedAt = old;
    store.save('contacts', all);
    await sync.syncSender('U_STALE', {});                         // stale -> fetch + stamp
    const c = store.load('contacts', []).find(x => x.slackId === 'U_STALE');
    expect(c.slackProfileRetrievedAt).not.toBe(old);
    await sync.syncSender('U_STALE', {});                         // fresh again -> skip
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('operator-confirmed identity is not downgraded by a weaker auto classification', async () => {
    store.save('contacts', [{ id: 'c2', type: 'slack', slackId: 'U_OP', name: 'Op', identityType: 'internal',
      permissionSource: 'ui-edited', organization: 'Amazon' }]);
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue({
      slackId: 'U_OP', realName: 'Op', email: 'x@randomco.com', emailDomain: 'randomco.com', customFields: {}, retrievedAt: new Date().toISOString(),
    });
    await sync.syncSender('U_OP', { force: true });
    const p = profiles.resolveSender('U_OP', 'Op');
    expect(p.type).toBe('internal'); // stayed internal (operator identity won)
  });
});
