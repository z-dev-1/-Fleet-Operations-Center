// Regression (DESIGN 24.1): a contact the operator set to "MCS Buddy" through the editor path
// (contactBook.update) must stay MCS Buddy, with its scope and permissions, after every AUTOMATIC
// writer that sees an @amazon.com Slack profile. On the base commit the editor path never marks the
// contact manual, so identity-resolver classifies it "internal" at 0.96 and contact-sync writes it.
// Everything is local: temp-dir store, fake Slack profile, no network.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-lock-reg-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

// Capture IPC handlers (fas-roster registers through ipcMain.handle).
const handlers = {};
const electronPath = require.resolve('electron');
require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } } };

const store = require('../src/store');
const contactBook = require('../src/services/contact-book');
const sync = require('../src/slack/contact-sync');
const slackSend = require('../src/scrapers/slack_send');
const profiles = require('../src/orcha/fas/sender-profiles');
const { registerFasRosterIPC } = require('../src/ipc/fas-roster');
registerFasRosterIPC();

const SLACK_ID = 'U_MCSBUDDY';
const EMAIL = 'mcs.buddy@amazon.com';

function amazonProfile() {
  return {
    slackId: SLACK_ID, realName: 'MCS Buddy', displayName: 'mcs', email: EMAIL, emailDomain: 'amazon.com',
    title: 'Fleet Specialist', timezone: 'America/New_York', customFields: {},
    retrievedAt: new Date().toISOString(), source: 'slack.users.info',
  };
}

/** The editor path: discovered contact, then the People editor saves it as MCS Buddy. */
function makeManualMcs() {
  const d = contactBook.discoverFromDM({ slackId: SLACK_ID, name: 'MCS Buddy', channelId: 'D1' });
  const r = contactBook.update({
    id: d.id, identityType: 'mcs', email: EMAIL, operators: ['TUZR'], domiciles: ['ABE40'],
    lifecyclePermission: 'may_request', createWrPermission: 'not_allowed',
  });
  expect(r.ok).toBe(true);
  return d.id;
}

const KEYS = ['identityType', 'operators', 'domiciles', 'lifecyclePermission', 'createWrPermission', 'allowedDataCategories', 'permittedRequestTypes'];
const snap = (id) => {
  const c = store.load('contacts', []).find((x) => x.id === id);
  return Object.fromEntries(KEYS.map((k) => [k, c[k]]));
};
const contactOf = (id) => store.load('contacts', []).find((x) => x.id === id);

beforeEach(() => {
  store.save('contacts', []);
  store.save('contactsTombstones', []);
  store.save('slackIdentityChangeLog', []);
  store.save('slackSenderProfiles', {});
  store.save('fasRoster', { fetchedAt: null, columns: [], rows: [] });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('manual MCS Buddy survives every automatic writer (DESIGN 24.1)', () => {
  it('contact-sync.syncSender with an @amazon.com profile does not turn MCS Buddy into internal', async () => {
    const id = makeManualMcs();
    const before = snap(id);
    vi.spyOn(slackSend, 'fetchUserProfile').mockResolvedValue(amazonProfile());
    const res = await sync.syncSender(SLACK_ID, { force: true });
    expect(res.ok).toBe(true);
    expect(snap(id)).toEqual(before);
    expect(snap(id).identityType).toBe('mcs');
    expect(profiles.resolveSender(SLACK_ID, 'MCS Buddy').type).toBe('mcs');
    // The automatic value is kept as a suggestion and logged.
    const c = contactOf(id);
    expect(c.suggestedChanges && c.suggestedChanges.identityType && c.suggestedChanges.identityType.value).toBe('internal');
    expect(sync.getChangeLog().some((e) => e.slackId === SLACK_ID && e.change === 'suggested' && e.field === 'identityType')).toBe(true);
  });

  it('the FAS roster import does not overwrite a manual MCS Buddy', async () => {
    const id = makeManualMcs();
    const before = snap(id);
    store.save('fasRoster', {
      fetchedAt: new Date().toISOString(),
      columns: ['FAS Name', 'Email', 'Phone', 'Site Code', 'SCAC', 'Program', 'Uptime Manager'],
      rows: [{ 'FAS Name': 'Someone Else', Email: EMAIL, Phone: '555-0100', 'Site Code': 'PHL40', SCAC: 'SAPB', Program: 'AFP', 'Uptime Manager': 'Boss' }],
    });
    const res = await handlers['fas-roster:import-contacts']({}, {});
    expect(res.ok).toBe(true);
    expect(snap(id)).toEqual(before);
    const c = contactOf(id);
    expect(c.suggestedChanges && c.suggestedChanges.identityType && c.suggestedChanges.identityType.value).toBe('internal');
  });

  it('discoverFromDM for the same Slack id changes nothing manual', () => {
    const id = makeManualMcs();
    const before = snap(id);
    contactBook.discoverFromDM({ slackId: SLACK_ID, name: 'Other Name', channelId: 'D9' });
    expect(snap(id)).toEqual(before);
    expect(contactOf(id).name).toBe('MCS Buddy');
  });

  it('migrating a legacy internal sender profile does not change the manual role or widen its scope', () => {
    const id = makeManualMcs();
    const before = snap(id);
    store.save('slackSenderProfiles', {
      [SLACK_ID]: { slackId: SLACK_ID, name: 'MCS Buddy', type: 'internal', operators: ['SAPB'], domiciles: ['PHL40'],
        lifecyclePermission: 'may_request', createWrPermission: 'may_request' },
    });
    const res = profiles.migrateSenderProfilesToContacts();
    expect(res.aborted).toBeUndefined();
    expect(snap(id)).toEqual(before);
    expect(contactOf(id).permissionSource).toMatch(/operator/);
  });
});
