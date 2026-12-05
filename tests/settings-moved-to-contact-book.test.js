// tests/settings-moved-to-contact-book.test.js: DESIGN 21 / AC-28. The sender-profile list, migrate button, identity
// mappings, change log, DM auto-reply group and retire-legacy toggle moved from Settings to the Contact Book gear panel.
// Static guards on the source plus the one behaviour that must not change: a Settings FAS save never resets a stored
// retireLegacyReasoning, and the gear toggle writes only that key.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createExtDom } from './fixtures/zoom/fake-dom-ext.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const settings = read('renderer/src/js/views/settings.js');
const fasSettings = read('renderer/src/js/views/fas-settings.js');
const gear = read('renderer/src/js/components/contact-book-gear.js') + read('renderer/src/js/components/contact-book-gear-logic.js');

const MOVED_IDS = ['fas-migrate-profiles', 'fas-profile-list', 'fas-map-carrier', 'fas-map-vendor', 'fas-map-save', 'fas-identity-log', 'sect-dm-autoreply', 'dm-ar-enabled', 'dm-ar-save', 'dm-ar-thread-list', '_wireDMAutoReply', '_refreshProfiles', '_refreshIdentityLog', '_saveMappings', '_refreshMappings'];

describe('Settings no longer contains the moved blocks', () => {
  it('settings.js has none of the moved ids or functions, and keeps the partner auto-reply section', () => {
    for (const id of MOVED_IDS) expect(settings, id).not.toContain(id);
    expect(settings).not.toContain('fas-retire-legacy');
    expect(settings).toContain('id="sect-partner-autoreply"');
    expect(settings).toContain('id="sect-fas"');
  });
  it('fas-settings.js has none of the moved functions or ids; retire-legacy appears only in the guarded read', () => {
    for (const id of MOVED_IDS) expect(fasSettings, id).not.toContain(id);
    const hits = fasSettings.split('\n').filter((l) => l.includes('fas-retire-legacy'));
    expect(hits.length).toBe(1);
    expect(fasSettings).toContain('if (_retireEl) patch.retireLegacyReasoning');
  });
  it('the refresh button and init no longer call the removed refreshers', () => {
    expect(fasSettings).not.toMatch(/_refreshProfiles|_refreshIdentityLog|_refreshMappings/);
    expect(fasSettings).toContain('refreshBtn.addEventListener');
  });
  it('the gear panel carries the moved controls under cb- ids and the same bridge calls', () => {
    for (const s of ['cb-dm-ar-enabled', 'cb-dm-ar-thread-list', 'cb-fas-retire-legacy', 'cb-fas-map-carrier', 'cb-fas-map-vendor', 'cb-fas-map-save', 'cb-fas-identity-log', 'wireDmAutoReply',
      'getDMAutoReplyConfig', 'saveDMAutoReplyConfig', 'getDMReplyLog', 'fasGetConfig', 'fasSaveConfig', 'fasGetIdentityMappings', 'fasSaveIdentityMappings', 'parseMapLines']) {
      expect(gear, s).toContain(s);
    }
  });
  it('the storage key and IPC channel names for the moved controls are unchanged in main', () => {
    const preload = read('preload.js');
    for (const ch of ['slack:get-dm-autoreply-config', 'slack:save-dm-autoreply-config', 'fas:save-config', 'fas:get-identity-mappings', 'fas:save-identity-mappings', 'fas:get-identity-changelog', 'contacts:migrate-sender-profiles']) {
      expect(preload, ch).toContain(ch);
    }
    expect(read('src/slack/identity-resolver.js')).toContain('slackIdentityMappings');
  });
});

describe('a Settings FAS save never resets a stored retireLegacyReasoning (DESIGN 21.6)', () => {
  let saved;
  beforeEach(() => { saved = []; });
  async function runSave(retireElPresent, checked) {
    vi.resetModules();
    const { document, add } = createExtDom();
    const set = (id, props) => Object.assign(add(id, 'input'), props);
    set('fas-enabled', { checked: true }); set('fas-mode', { value: 'approval' }); set('fas-max-steps', { value: '6' }); set('fas-max-runtime', { value: '45' });
    const sect = add('sect-fas', 'div');
    sect.insertBefore = () => {}; sect.firstChild = null;
    const saveBtn = add('fas-save', 'button');
    if (retireElPresent) set('fas-retire-legacy', { checked });
    globalThis.document = document;
    globalThis.window = globalThis.window || {};
    vi.doMock('../renderer/src/js/bridge.js', () => ({
      slack: new Proxy({ fasSaveConfig: async (p) => { saved.push(p); return { ok: true }; }, fasGetConfig: async () => ({}) }, { get: (t, k) => t[k] || (async () => []) }),
    }));
    vi.doMock('../renderer/src/js/components/toast.js', () => ({ default: { show() {} } }));
    vi.doMock('../renderer/src/js/bus.js', () => ({ default: { emit() {}, on() {} } }));
    const mod = await import('../renderer/src/js/views/fas-settings.js');
    mod.initFasSettings();
    saveBtn.dispatch('click');
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }
  it('with the control absent the patch has no retireLegacyReasoning key', async () => {
    await runSave(false);
    expect(saved.length).toBe(1);
    expect(Object.keys(saved[0]).sort()).toEqual(['enabled', 'maxRuntimeMs', 'maxSteps', 'mode']);
  });
  it('with the control present (legacy layout) it is still sent as the user set it', async () => {
    await runSave(true, false);
    expect(saved[0].retireLegacyReasoning).toBe(false);
  });
});
