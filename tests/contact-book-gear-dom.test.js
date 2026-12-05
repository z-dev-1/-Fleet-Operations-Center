// tests/contact-book-gear-dom.test.js: Contact Book gear drawer and header auto-reply control (DESIGN 21, AC-28).
// Fake slackBridge / autopilot / dealers; repo fake DOM; one delegated listener per root driven with stub targets.
import { describe, it, expect, vi } from 'vitest';
import { ExtElement, createBus } from './fixtures/zoom/fake-dom-ext.js';

const G = await import('../renderer/src/js/components/contact-book-gear-logic.js');
const V = await import('../renderer/src/js/components/contact-book-gear.js');
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const XSS = '<img src=x onerror=alert(1)>';
const THREADS = { D1: { name: 'Pat', lastSeenTs: 1, isGroup: false }, D2: { name: XSS, lastSeenTs: 2, isGroup: true } };

function makeDeps(over) {
  const state = { dm: { enabled: false, threads: JSON.parse(JSON.stringify(THREADS)) }, fas: { mode: 'approval', retireLegacyReasoning: false } };
  const slackBridge = {
    getDMAutoReplyConfig: vi.fn(async () => JSON.parse(JSON.stringify(state.dm))),
    saveDMAutoReplyConfig: vi.fn(async (c) => { state.dm = JSON.parse(JSON.stringify(c)); return { ok: true }; }),
    getDMReplyLog: vi.fn(async () => [{ channelId: 'D1' }, { channelId: 'D1' }]),
    fasGetConfig: vi.fn(async () => state.fas),
    fasSaveConfig: vi.fn(async (p) => { Object.assign(state.fas, p); return { ok: true }; }),
    fasGetIdentityMappings: vi.fn(async () => ({ carrierDomains: { 'sharpfleet.com': 'TUZR' }, vendorDomains: { 'amerit.com': 'Amerit Fleet' } })),
    fasSaveIdentityMappings: vi.fn(async () => ({ ok: true })),
  };
  const contacts = {
    getAll: vi.fn(async () => [{ id: 'a', type: 'slack', name: 'Quiet Person', autoReply: 'off' }, { id: 'b', type: 'slack', name: 'Loud', autoReply: 'on' }]),
    update: vi.fn(async () => ({ ok: true })),
  };
  const autopilot = {
    status: vi.fn(async () => ({ ok: true, followUp: { actions: { mcsBuddyEscalation: { mode: 'shadow' } } }, followUpMeta: { actions: ['mcsBuddyEscalation'], autoLocked: ['mcsBuddyEscalation'] } })),
    setConfig: vi.fn(async (p) => (p.followUp.actions.mcsBuddyEscalation.mode === 'auto' ? { ok: false, code: 'LOCKED_V2', field: 'followUp.actions.mcsBuddyEscalation.mode' } : { ok: true })),
  };
  const dealers = {
    getSettings: vi.fn(async () => ({ ok: true, settings: { capacity: 4, lessBy: 2, starsUp: 2, tieMi: 5, pickMaxAgeMin: 30 } })),
    saveSettings: vi.fn(async () => ({ ok: true })),
    getFlags: vi.fn(async () => ({ ok: true, flags: {}, orphans: [{ key: 'gone', name: 'Old Dealer' }] })),
  };
  const people = {
    history: vi.fn(async () => ({ ok: true, entries: [{ at: '2026-05-02T10:00:00Z', actor: 'auto', slackId: 'U1', field: 'identityType', to: 'carrier' }] })),
    migrationStatus: vi.fn(async () => ({ ok: true, steps: { legacyProfiles: { done: true, at: 'x', result: { merged: 4, created: 1 } }, manualLocks: { done: true }, vendorWipe: { done: false } } })),
  };
  return Object.assign({ slackBridge, contacts, autopilot, dealers, people, bus: createBus(), _state: state }, over || {});
}
function tg(action, ds, extra, ancestors) {
  const t = Object.assign({ dataset: Object.assign({ action }, ds || {}), value: '', checked: false }, extra || {});
  t.closest = (sel) => (sel === '[data-action]' ? t : (ancestors && ancestors[sel]) || null);
  return t;
}
async function mountGear(over) {
  const deps = makeDeps(over);
  const root = new ExtElement('gear', 'div', null);
  const onClose = vi.fn();
  const view = V.createGearView(root, Object.assign({ onClose }, deps));
  await view.activate();
  return { root, view, deps, onClose };
}
async function mountHeader(deps) {
  const root = new ExtElement('hdr', 'div', null);
  const h = V.createHeaderControl(root, deps);
  await h.activate();
  return { root, h };
}

describe('gear drawer', () => {
  it('renders the ticket mode with Auto locked, pick settings, stale flags, DM group, mappings, log and move status', async () => {
    const { root } = await mountGear();
    const h = root.innerHTML;
    expect(h).toContain('Dealer WO tickets'); expect(h).toContain('data-mode="shadow"'); expect(h).toMatch(/Auto[^<]*\ud83d\udd12/); expect(h).toContain('disabled');
    expect(h).toContain('data-key="capacity"'); expect(h).toContain('value="4"'); expect(h).toContain('Old Dealer');
    expect(h).toContain('id="cb-dm-ar-enabled"'); expect(h).toContain('id="cb-fas-retire-legacy"'); expect(h).toContain('Quiet Person'); expect(h).toContain('People with auto-reply off (1)');
    expect(h).toContain('sharpfleet.com = TUZR'); expect(h).toContain('amerit.com = Amerit Fleet');
    expect(h).toContain('identityType \u2192 carrier');
    expect(h).toContain('merged 4, created 1'); expect(h).toContain('Old vendor cards: pending');
    expect(h).toContain('every 7 days');
    expect(h).not.toContain('<img src=x');
  });
  it('one click and one change listener on the drawer root', async () => {
    const { root } = await mountGear();
    expect(root.listeners.click.length).toBe(1); expect(root.listeners.change.length).toBe(1);
  });
  it('ticket mode writes the existing autopilot config; a locked Auto shows main\'s lock text', async () => {
    const { root, deps } = await mountGear();
    root.dispatch('click', { target: tg('ticket-mode', { mode: 'approval' }) }); await flush();
    expect(deps.autopilot.setConfig).toHaveBeenCalledWith({ followUp: { actions: { mcsBuddyEscalation: { mode: 'approval' } } } });
    root.dispatch('click', { target: tg('ticket-mode', { mode: 'auto' }) }); await flush();
    expect(root.innerHTML).toContain('cbg-err');
  });
  it('pick settings save one key at a time through dealers:save-settings; bad input is rejected locally', async () => {
    const { root, deps } = await mountGear();
    root.dispatch('change', { target: tg('pick-setting', { key: 'tieMi' }, { value: '8' }) }); await flush();
    expect(deps.dealers.saveSettings).toHaveBeenCalledWith({ tieMi: 8 });
    root.dispatch('change', { target: tg('pick-setting', { key: 'tieMi' }, { value: 'abc' }) }); await flush();
    expect(deps.dealers.saveSettings).toHaveBeenCalledTimes(1);
    expect(root.innerHTML).toContain('Enter a number.');
  });
  it('mappings: an untouched save keeps the stored mapping; an edited one is parsed and mirrored into scacByDomain', async () => {
    const { root, deps } = await mountGear();
    root.dispatch('click', { target: tg('map-save', {}) }); await flush();
    expect(deps.slackBridge.fasSaveIdentityMappings).toHaveBeenLastCalledWith({ carrierDomains: { 'sharpfleet.com': 'TUZR' }, vendorDomains: { 'amerit.com': 'Amerit Fleet' }, scacByDomain: { 'sharpfleet.com': ['TUZR'] } });
    root.dispatch('change', { target: tg('map-text', { kind: 'carrier' }, { value: 'Big.com = ABCD\nbad line\nsmall.com=EFGH' }) }); await flush();
    root.dispatch('click', { target: tg('map-save', {}) }); await flush();
    expect(deps.slackBridge.fasSaveIdentityMappings.mock.calls.at(-1)[0].carrierDomains).toEqual({ 'big.com': 'ABCD', 'small.com': 'EFGH' });
    expect(deps.slackBridge.fasSaveIdentityMappings.mock.calls.at(-1)[0].scacByDomain).toEqual({ 'big.com': ['ABCD'], 'small.com': ['EFGH'] });
  });
  it('re-enable writes an operator update; the close button calls back', async () => {
    const { root, deps, onClose } = await mountGear();
    root.dispatch('click', { target: tg('reenable', {}, {}, { '[data-id]': { dataset: { id: 'a' } } }) }); await flush();
    expect(deps.contacts.update).toHaveBeenCalledWith({ id: 'a', autoReply: 'on' });
    root.dispatch('click', { target: tg('gear-close', {}) }); await flush();
    expect(onClose).toHaveBeenCalled();
  });
});

describe('DM auto-reply: threads survive a save from the header and from the gear panel', () => {
  it('gear checkbox: read-modify-write passes the loaded threads back untouched', async () => {
    const { root, deps } = await mountGear();
    deps._state.dm.threads.D3 = { name: 'Added by poller', lastSeenTs: 9 };   // poller wrote a thread after the panel loaded
    root.dispatch('change', { target: tg('dm-enabled', {}, { checked: true }) }); await flush();
    const saved = deps.slackBridge.saveDMAutoReplyConfig.mock.calls.at(-1)[0];
    expect(saved.enabled).toBe(true);
    expect(Object.keys(saved.threads).sort()).toEqual(['D1', 'D2', 'D3']);
    expect(saved.threads.D1).toEqual(THREADS.D1);
  });
  it('header switch: same rule, and both views update through cb:autoreply-changed', async () => {
    const deps = makeDeps();
    const { root: hdr } = await mountHeader(deps);
    const gearRoot = new ExtElement('gear', 'div', null);
    const gear = V.createGearView(gearRoot, Object.assign({ onClose() {} }, deps));
    await gear.activate();
    expect(hdr.innerHTML).toContain('1 person off'); expect(hdr.innerHTML).toContain('>Off<');
    hdr.dispatch('click', { target: tg('hdr-toggle', {}) }); await flush();
    const saved = deps.slackBridge.saveDMAutoReplyConfig.mock.calls.at(-1)[0];
    expect(saved.enabled).toBe(true); expect(saved.threads).toEqual(THREADS);
    expect(gearRoot.innerHTML).toMatch(/id="cb-dm-ar-enabled"[^>]*checked/);
    expect(hdr.innerHTML).toContain('>On<');
    gearRoot.dispatch('change', { target: tg('dm-enabled', {}, { checked: false }) }); await flush();
    expect(hdr.innerHTML).toContain('>Off<');
    expect(deps.slackBridge.saveDMAutoReplyConfig.mock.calls.at(-1)[0].threads).toEqual(THREADS);
  });
  it('the header mode select saves only the mode', async () => {
    const deps = makeDeps();
    const { root } = await mountHeader(deps);
    root.dispatch('change', { target: tg('hdr-mode', {}, { value: 'shadow' }) }); await flush();
    expect(deps.slackBridge.fasSaveConfig).toHaveBeenLastCalledWith({ mode: 'shadow' });
  });
  it('retire-legacy toggle writes only that key (stored false is not reset)', async () => {
    const { root, deps } = await mountGear();
    expect(root.innerHTML).not.toMatch(/id="cb-fas-retire-legacy"[^>]*checked/);
    root.dispatch('change', { target: tg('retire-legacy', {}, { checked: true }) }); await flush();
    expect(deps.slackBridge.fasSaveConfig).toHaveBeenLastCalledWith({ retireLegacyReasoning: true });
  });
  it('a failed save is reported in the panel and does not announce a change', async () => {
    const deps = makeDeps();
    deps.slackBridge.saveDMAutoReplyConfig = vi.fn(async () => ({ ok: false, error: 'disk' }));
    const emit = vi.spyOn(deps.bus, 'emit');
    const root = new ExtElement('gear', 'div', null);
    const view = V.createGearView(root, Object.assign({ onClose() {} }, deps));
    await view.activate();
    root.dispatch('change', { target: tg('dm-enabled', {}, { checked: true }) }); await flush();
    expect(root.innerHTML).toContain('Save failed: disk');
    expect(emit).not.toHaveBeenCalledWith('cb:autoreply-changed', expect.anything());
  });
});

describe('gear logic', () => {
  it('parses and formats mapping lines the way Settings did', () => {
    expect(G.parseMapLines('A.com = X\n\nbad\nB.com=Y=Z')).toEqual({ 'a.com': 'X', 'b.com': 'Y=Z' });
    expect(G.toMapLines({ 'a.com': 'X' })).toBe('a.com = X');
  });
  it('escapes thread names and log entries', () => {
    const html = G.threadListHtml({ threads: THREADS }, [], 0) + G.changeLogHtml([{ at: XSS, actor: XSS, field: XSS, to: XSS, note: XSS }]);
    expect(html).not.toContain('<img'); expect(html).toContain('&lt;img');
  });
});
