// tests/autopilot-view-redesign-dom.test.js — Autopilot phase 2 Part C: the redesigned Fleet Autopilot
// view in a fake DOM (no jsdom in the repo). Tabs (Needs You default, Staged, Watching, Activity) and
// search, KPI tiles and their sub-filters, cards (kind edge + tag, secondary tags, the template text the
// modal gets, "Why this", source links, actions, raw data only behind ⋯ Details), Watching groups,
// Activity reasons, the ⚙ drawer (patches, inline validation, the Auto lock with main's LOCKED_V2),
// the existing features (cases list, case drawer review, units, Diagnostics, Stop, harness), no infinite
// animation. Synthetic data only (tests/fixtures/autopilot/board-fixture.js).
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createExtDom, createBus, ExtElement } from './fixtures/zoom/fake-dom-ext.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { boardFixture, statusFixture, fleetRows, casesFixture, caseFixture, DTNA_CASE } from './fixtures/autopilot/board-fixture.js';

if (typeof globalThis.window === 'undefined') globalThis.window = { app: { platform: 'win32' } };
ExtElement.prototype.replaceChildren = function replaceChildren() { this.children = []; };

const L = await import('../renderer/src/js/views/autopilot-logic.js');
const view = await import('../renderer/src/js/views/autopilot.js');
const RA = await import('../renderer/src/js/views/relay-actions.js');

const NOW = new Date(2026, 10, 28, 12, 0).getTime();
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
function walk(n, out = []) {
  for (const c of (n && n.children) || []) { out.push(c); walk(c, out); }
  return out;
}
const attr = (k, v) => (n) => n && n.getAttribute && n.getAttribute(k) === v;
const cls = (c) => (n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(c);
const txt = (n) => walk(n).map((x) => x.textContent).filter((t) => typeof t === 'string');
const findBtn = (n, label) => walk(n).find((x) => x.tagName === 'BUTTON' && x.textContent === label);
// Visible: no ancestor up to the root has display none.
function visible(n, root) {
  let x = n;
  while (x && x !== root) { if (x.style && x.style.display === 'none') return false; x = x.parentNode; }
  return true;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); view._resetForTests(); });

async function mount(o) {
  const x = o || {};
  view._resetForTests();
  const { document } = createExtDom();
  const bus = createBus();
  const root = new ExtElement('views-mount', 'div', null);
  let status = x.status || statusFixture(NOW);
  const board = x.board || boardFixture(NOW);
  const locked = new Set(status.followUpMeta.autoLocked);
  const api = {
    status: vi.fn(async () => status),
    followups: vi.fn(async () => board),
    coverage: vi.fn(async () => ({ ok: false })),
    units: vi.fn(async () => ({ ok: true, total: 1, items: [{ unit_id: 'B13014', coverage: 'case_open', followUps: [], followUpGate: null }] })),
    cases: vi.fn(async () => casesFixture()),
    getCase: vi.fn(async () => caseFixture(NOW)),
    // Main's rule (config.js): auto for an AUTO_LOCKED action -> LOCKED_V2 with the field.
    setConfig: vi.fn(async (p) => {
      const acts = p && p.followUp && p.followUp.actions ? p.followUp.actions : {};
      for (const a of Object.keys(acts)) if (acts[a].mode === 'auto' && locked.has(a)) return { ok: false, code: 'LOCKED_V2', field: 'followUp.actions.' + a + '.mode' };
      return { ok: true };
    }),
    control: vi.fn(async () => ({ ok: true })),
    review: vi.fn(async () => ({ ok: true, status: 'dismissed' })),
    harnessRun: vi.fn(async () => ({ ok: true })),
    deepInvestigate: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
  };
  const deps = {
    openDecisivReplyModal: vi.fn(async () => {}), openCommentModal: vi.fn(async () => {}), openDtnaCommentModal: vi.fn(async () => {}),
    openUrl: vi.fn(), toast: { show: vi.fn() }, modal: { show() {}, close() {} },
  };
  const h = view.init(root, Object.assign({ bus, addTab: vi.fn(), api, document, window: {}, state: { get: () => ({ fleet: { rows: fleetRows() } }) } }, deps));
  bus.emit('ui:view-change', { to: 'autopilot' });
  await flush();
  return { h, api, deps, document, bus, setStatus: (s) => { status = s; } };
}
const panel = (h, k) => walk(h.root).find(attr('data-panel', k));
const cards = (n) => walk(n).filter(cls('ap-card'));
const tab = (h, k) => walk(h.root).find(attr('data-tab', k));
const card = (h, id) => walk(h.root).find(attr('data-followup', id));

describe('tabs, search and KPI tiles', () => {
  it('Needs You is the default tab; each tab click shows only its panel; the tab survives a refresh', async () => {
    const { h, api } = await mount();
    expect(tab(h, 'needs').getAttribute('aria-selected')).toBe('true');
    expect(panel(h, 'needs').style.display).toBe('flex');
    for (const k of ['staged', 'watching', 'activity', 'needs']) {
      tab(h, k).click();
      await flush();
      for (const [o] of L.TABS) {
        expect(tab(h, o).getAttribute('aria-selected'), k + '/' + o).toBe(o === k ? 'true' : 'false');
        expect(panel(h, o).style.display, k + '/' + o).toBe(o === k ? 'flex' : 'none');
      }
    }
    tab(h, 'staged').click();
    await h.refresh();
    await flush();
    expect(api.followups.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(tab(h, 'staged').getAttribute('aria-selected')).toBe('true');
    expect(cards(panel(h, 'staged')).length).toBe(5);
  });

  it('search narrows the cards by unit, dealer and component', async () => {
    const { h } = await mount();
    const search = walk(h.root).find(cls('ap-search'));
    tab(h, 'staged').click();
    for (const [q, n] of [['b13', 1], ['western star', 1], ['TURBO', 1], ['example', 5], ['nothing-here', 0]]) {
      search.value = q;
      search.dispatch('input');
      expect(cards(panel(h, 'staged')).length, q).toBe(n);
    }
    search.value = '';
    search.dispatch('input');
    expect(cards(panel(h, 'staged')).length).toBe(5);
  });

  it('tile values match the fixture; a tile click switches the tab and applies its sub-filter chip', async () => {
    const { h } = await mount();
    const tile = (k) => walk(h.root).find(attr('data-tile', k));
    const val = (k) => walk(tile(k)).find(cls('ap-kpi-val')).textContent;
    const sub = (k) => walk(tile(k)).find(cls('ap-kpi-sub')).textContent;
    expect(['needs', 'staged', 'dealer', 'parts', 'ready', 'sent'].map(val)).toEqual(['3', '5', '7', '2', '1', '1']);
    expect(sub('dealer')).toBe('2 stale · 1 ETR missed');
    expect(sub('parts')).toBe('1 with no ETA');
    expect(sub('ready')).toBe('1 still Unavailable in AAP');
    expect(sub('staged')).toBe('4 ready to approve');
    tile('parts').click();
    await flush();
    expect(tab(h, 'watching').getAttribute('aria-selected')).toBe('true');
    expect(txt(walk(h.root).find(cls('ap-chip')))).toContain('Filter: Waiting on parts');
    expect(walk(panel(h, 'watching')).filter(attr('data-unit', '330145')).length + walk(panel(h, 'watching')).filter(attr('data-unit', '341002')).length).toBe(2);
    expect(walk(panel(h, 'watching')).filter(cls('ap-wrow')).length).toBe(2);
    walk(walk(h.root).find(cls('ap-chip'))).find((n) => n.tagName === 'BUTTON').click();
    expect(walk(panel(h, 'watching')).filter(cls('ap-wrow')).length).toBe(11);
    tile('sent').click();
    expect(tab(h, 'activity').getAttribute('aria-selected')).toBe('true');
    expect(walk(panel(h, 'activity')).filter(cls('ap-arow')).length).toBe(2);
  });

  it('a failed board read shows "Follow-up data unavailable" and dash tiles; the rest of the view keeps working', async () => {
    const { h } = await mount({ board: { ok: false, code: 'STORAGE_UNAVAILABLE' } });
    expect(txt(panel(h, 'needs')).some((t) => t.startsWith('Follow-up data unavailable'))).toBe(true);
    expect(walk(h.root).filter(cls('ap-kpi-val')).map((n) => n.textContent)).toEqual(['—', '—', '—', '—', '—', '—']);
    expect(walk(h.root).some(attr('data-case', 'ap_0123456789abcdef'))).toBe(true);
  });
});

describe('cards', () => {
  it('every Needs You and Staged card shows non-empty template text and at least one "Why this" bullet', async () => {
    const { h } = await mount();
    const all = cards(panel(h, 'needs')).concat(cards(panel(h, 'staged')));
    expect(all.length).toBe(8);
    for (const c of all) {
      const pre = walk(c).find(cls('ap-card-text'));
      expect(pre.tagName, c.getAttribute('data-followup')).toBe('PRE');
      expect(pre.textContent.trim().length, c.getAttribute('data-followup')).toBeGreaterThan(10);
      expect(pre.textContent).not.toBe('(no text)');
      expect(txt(c)).toContain('Why this');
      expect(walk(walk(c).find(cls('ap-why'))).filter((n) => n.tagName === 'LI').length, c.getAttribute('data-followup')).toBeGreaterThanOrEqual(1);
    }
  });

  it('kind edge + tag per action; 2ND REQUEST at repeat_n 2; ⚠ STILL UNAVAILABLE IN AAP on completeFlag; DTNA POST; SHADOW', async () => {
    const { h } = await mount();
    const kinds = { fu_000000000000a001: 'question', fu_000000000000a002: 'update', fu_000000000000a003: 'update', fu_000000000000a004: 'release',
      fu_000000000000a005: 'relay', fu_000000000000a006: 'update', fu_000000000000a007: 'proposal', 'gate:387220': 'question' };
    for (const id of Object.keys(kinds)) {
      const c = card(h, id);
      expect(c, id).toBeTruthy();
      expect(c.className, id).toBe('ap-card ap-card--' + kinds[id]);
    }
    const tags = (id) => walk(card(h, id)).filter(cls('ap-tag')).map((n) => n.textContent);
    expect(walk(card(h, 'fu_000000000000a001')).find(cls('ap-kind')).textContent).toBe('❓ Dealer asked us');
    expect(walk(card(h, 'fu_000000000000a002')).find(cls('ap-kind')).textContent).toBe('📨 Update request');
    expect(walk(card(h, 'fu_000000000000a004')).find(cls('ap-kind')).textContent).toBe('✅ Release/Pickup');
    expect(tags('fu_000000000000a002')).toEqual(['2ND REQUEST', 'ETR MISSED']);
    expect(tags('fu_000000000000a004')).toEqual(['⚠ STILL UNAVAILABLE IN AAP']);
    expect(tags('fu_000000000000a003')).toEqual(['DTNA POST']);
    expect(tags('fu_000000000000a006')).toEqual(['SHADOW']);
    // The face: unit, dealer, component, days down, suggested recipient.
    const face = txt(card(h, 'fu_000000000000a002'));
    for (const s of ['B13014', 'Example Truck Center (Bethlehem, PA)', 'Engine', '9 days down', 'Dealer (Decisiv thread)']) expect(face, s).toContain(s);
    expect(txt(card(h, 'fu_000000000000a003'))).toContain('Dealer (DTNA case)');
    expect(txt(card(h, 'fu_000000000000a001'))).toContain('You (Just Me DM)');
  });

  it('the updateRequest card text equals what the Decisiv modal renders from the item it receives (same sendOpts); DTNA initialText equals the card', async () => {
    const { h, deps } = await mount();
    tab(h, 'staged').click();
    const c = card(h, 'fu_000000000000a002');
    const shown = walk(c).find(cls('ap-card-text')).textContent;
    expect(shown.split('\n')[0]).toMatch(/ - EXAMPLE TRUCK CENTER - B13014 - ENGINE$/);
    expect(shown).toMatch(/2ND REQUEST - LAST ASKED \d\d\/\d\d/);
    expect(shown).toContain('REF: CASE 4102232');
    findBtn(c, 'Open Decisiv reply').click();
    await flush();
    expect(deps.openDecisivReplyModal).toHaveBeenCalledTimes(1);
    const [row, ref, od, opts] = deps.openDecisivReplyModal.mock.calls[0];
    expect(row.equipmentId).toBe('B13014');
    expect(ref).toBe(null);
    expect(od).toEqual({ modal: deps.modal, toast: deps.toast });
    const fu = opts.followUp;
    expect(fu).toMatchObject({ maxAsks: 3, linksBlock: true, repeatRequestLine: true });
    const modalText = RA.renderFollowUpText(fu.template, fu.facts, {}, { refMode: 'dealer', asks: fu.asks, confirmAsks: fu.confirmAsks, repeat: fu.repeat,
      commitment: fu.commitment, escalate: fu.escalate, maxAsks: fu.maxAsks, linksBlock: fu.linksBlock, repeatRequestLine: fu.repeatRequestLine });
    expect(modalText).toBe(shown);
    const d = card(h, 'fu_000000000000a003');
    findBtn(d, 'Open Post to DTNA').click();
    await flush();
    const [drow, ctx, , dopts] = deps.openDtnaCommentModal.mock.calls[0];
    expect(drow.equipmentId).toBe('B12263');
    expect(ctx).toEqual({ caseId: DTNA_CASE });
    expect(dopts.initialText).toBe(walk(d).find(cls('ap-card-text')).textContent);
    expect(dopts.initialText.split('\n').pop()).toBe('REF: DTNA CASE 15739936');
  });

  it('raw data is absent until ⋯ Details is clicked, and hides again on a second click', async () => {
    const { h } = await mount();
    const c = card(h, 'fu_000000000000a002');
    expect(txt(c)).not.toContain('Fingerprint');
    expect(txt(c)).not.toContain('facts.caseNo');
    const tog = findBtn(c, '⋯ Details');
    tog.click();
    expect(tog.getAttribute('aria-expanded')).toBe('true');
    expect(txt(c)).toContain('Fingerprint');
    expect(txt(c)).toContain('fu2');
    expect(txt(c)).toContain('facts.caseNo');
    tog.click();
    expect(txt(c)).not.toContain('Fingerprint');
  });

  it('actions: Open Relay comment, Dismiss + note, Answer (portal by ref mode), Open case and source links', async () => {
    const { h, api, deps } = await mount();
    const relay = card(h, 'fu_000000000000a005');
    findBtn(relay, 'Open Relay comment').click();
    await flush();
    expect(deps.openCommentModal).toHaveBeenCalledWith(expect.objectContaining({ equipmentId: '330145' }), 'wr-330145', { modal: deps.modal, toast: deps.toast },
      { initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: 'fu_000000000000a005' } });
    expect(txt(relay)).toContain('Drafted when you open the Relay comment · facts it records');
    const b = card(h, 'fu_000000000000a002');
    const note = walk(b).find((n) => n.tagName === 'INPUT');
    note.value = 'Called; ETR is Friday';
    findBtn(b, 'Dismiss').click();
    await flush();
    expect(api.review).toHaveBeenCalledWith('unit:B13014', 'dismiss-followup:updateRequest', 'Called; ETR is Friday');
    // A shadow card has no send or dismiss buttons.
    expect(walk(card(h, 'fu_000000000000a006')).filter(cls('ap-act')).map((n) => n.textContent)).toEqual(['Open case']);
    // Dealer question: Answer opens the Decisiv reply without a pre-fill; Open case opens the case drawer.
    const q = card(h, 'fu_000000000000a001');
    expect(walk(q).filter(cls('ap-act')).map((n) => n.textContent)).toEqual(['Answer', 'Open case', 'Dismiss']);
    findBtn(q, 'Answer').click();
    await flush();
    const last = deps.openDecisivReplyModal.mock.calls[deps.openDecisivReplyModal.mock.calls.length - 1];
    expect(last[0].equipmentId).toBe('322283');
    expect(last[1]).toBe(null);
    expect(last.length).toBe(3);
    const gq = card(h, 'gate:387220');
    expect(walk(gq).filter(cls('ap-act')).map((n) => n.textContent)).toEqual(['Answer']);
    expect(txt(gq)).toContain('The dealer is waiting on a decision from us.');
    findBtn(q, 'Open case').click();
    await flush();
    expect(api.getCase).toHaveBeenCalledWith('ap_0123456789abcdef', { eventsOffset: 0 });
    // Source links: https opens through openUrl; text references are plain text.
    const link = walk(b).find((n) => n.tagName === 'BUTTON' && n.textContent === 'Decisiv case ↗');
    link.click();
    expect(deps.openUrl).toHaveBeenCalledWith('https://volvopg.asist.decisiv.net/fleet/estimates/900202');
    expect(txt(card(h, 'fu_000000000000a003'))).toContain('DTNA case 15739936');
  });
});

describe('Watching and Activity', () => {
  it('Watching groups every tracked off-site unit by stage in stage order and shows the commitment line', async () => {
    const { h } = await mount();
    tab(h, 'watching').click();
    const groups = walk(panel(h, 'watching')).filter(cls('ap-group')).map((g) => g.getAttribute('data-stage'));
    expect(groups).toEqual(['CHECKED IN', 'IN DIAGNOSIS', 'AWAITING APPROVAL', 'IN REPAIR', 'READY', 'Stage unknown']);
    const rows = walk(panel(h, 'watching')).filter(cls('ap-wrow')).map((r) => r.getAttribute('data-unit'));
    expect(rows).not.toContain('399001');   // NOT_OFFSITE
    expect(rows.length).toBe(11);
    const t = txt(panel(h, 'watching'));
    expect(t.some((s) => /^⏳ Waiting: dealer said they would update \w{3} \d\d\/\d\d$/.test(s))).toBe(true);
    expect(t).toContain('❗ The dealer is waiting on a reply from us.');
    expect(t).toContain('ETR 11/26 (missed)');
    expect(t).toContain('Parts on backorder · no ETA');
    // The existing cases list and units table are reachable in collapsible sections.
    expect(walk(panel(h, 'watching')).some(attr('data-case', 'ap_0123456789abcdef'))).toBe(true);
    expect(txt(panel(h, 'watching'))).toContain('All cases (investigations)');
    expect(txt(panel(h, 'watching'))).toContain('Coverage & units');
  });

  it('Activity lists what it did and skipped, with the reason', async () => {
    const { h } = await mount();
    tab(h, 'activity').click();
    const t = txt(panel(h, 'activity'));
    for (const s of ['Sent', 'DM sent', 'Dismissed', 'Superseded', 'Skipped', 'Expired', 'Watching',
      'We posted it; seen in the thread.', 'Dismissed by you — note: Called the shop; ETR confirmed.', 'The dealer posted a newer update.',
      'AI review: Dealer posted a parts ETA in the thread an hour ago.', 'Not approved in time.', 'There is no off-site evidence for the current work request yet.']) {
      expect(t, s).toContain(s);
    }
  });
});

describe('⚙ settings drawer', () => {
  async function open() {
    const t = await mount();
    findBtn(t.h.root, '⚙').click();
    await flush();
    const d = walk(t.h.root).find(attr('data-drawer', 'settings'));
    return Object.assign(t, { d });
  }
  const row = (d, key) => walk(d).find(attr('data-setting', key));

  it('opens from ⚙, closes the case drawer (one at a time), and sends the right patches for the master switch and segments', async () => {
    const { h, d, api } = await open();
    expect(d.style.display).toBe('flex');
    walk(row(d, 'enabled')).find(attr('role', 'switch')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ enabled: false });
    walk(row(d, 'followUp.enabled')).find(attr('role', 'switch')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { enabled: false } });
    walk(row(walk(h.root).find(attr('data-drawer', 'settings')), 'followUp.shadow')).find(attr('data-mode', 'shadow')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { shadow: true } });
    const d2 = walk(h.root).find(attr('data-drawer', 'settings'));
    walk(row(d2, 'followUp.actions.updateRequest.mode')).find(attr('data-mode', 'shadow')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { actions: { updateRequest: { mode: 'shadow' } } } });
    walk(row(walk(h.root).find(attr('data-drawer', 'settings')), 'followUp.scope')).find(attr('data-mode', 'all')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { scope: 'all' } });
    walk(row(walk(h.root).find(attr('data-drawer', 'settings')), 'followUp.linksBlock')).find(attr('role', 'switch')).click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { linksBlock: false } });
    // Opening a case closes the settings drawer.
    walk(h.root).find(attr('data-case', 'ap_0123456789abcdef')).click();
    await flush();
    expect(walk(h.root).find(attr('data-drawer', 'settings')).style.display).toBe('none');
  });

  it('Run every N min: 10 sends intervalMs 600000; 0 and 61 send nothing and show an inline error', async () => {
    const { d, api } = await open();
    const input = () => walk(row(d, 'intervalMin')).find(attr('data-rule', 'intervalMin'));
    const errOf = () => walk(row(d, 'intervalMin')).find(cls('ap-field-err'));
    expect(input().value).toBe('5');
    expect(txt(row(d, 'intervalMin'))).toContain('min (1–60)');
    for (const v of ['0', '61', '2.5', 'abc']) {
      api.setConfig.mockClear();
      input().value = v;
      input().dispatch('change');
      await flush();
      expect(api.setConfig, v).not.toHaveBeenCalled();
      expect(errOf().textContent, v).toBe('Enter a whole number from 1 to 60.');
      expect(errOf().style.display).toBe('');
    }
    input().value = '10';
    input().dispatch('change');
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ intervalMs: 600000 });
    expect(L.settingsPatch('intervalMin', '5', { intervalMs: { min: 60000, max: 3600000 } })).toEqual({ ok: true, patch: { intervalMs: 300000 } });
  });

  it('the other rules send followUp.<key>; business hours sends the full object and blocks start >= end', async () => {
    const { h, d, api } = await open();
    const rule = (k, v) => { const i = walk(row(walk(h.root).find(attr('data-drawer', 'settings')), k)).find(attr('data-rule', k)); i.value = v; i.dispatch('change'); };
    for (const [k, v] of [['staleHours', 36], ['escalateNoUpdateDays', 4], ['ourAskCooldownHours', 24], ['maxAsks', 2], ['farEtrCheckInDays', 3], ['commitmentGraceHours', 0]]) {
      rule(k, String(v));
      await flush();
      expect(api.setConfig, k).toHaveBeenLastCalledWith({ followUp: { [k]: v } });
    }
    api.setConfig.mockClear();
    rule('staleHours', '169');
    await flush();
    expect(api.setConfig).not.toHaveBeenCalled();
    const bh = row(walk(h.root).find(attr('data-drawer', 'settings')), 'followUp.businessHours.hours');
    const start = walk(bh).find(attr('data-bh', 'start'));
    start.value = '18';
    start.dispatch('change');
    await flush();
    expect(api.setConfig).not.toHaveBeenCalled();
    expect(walk(bh).find(cls('ap-field-err')).textContent).toBe('Start must be before end (hours 0–23).');
    start.value = '8';
    start.dispatch('change');
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { businessHours: { enabled: false, start: 8, end: 18, days: [1, 2, 3, 4, 5] } } });
    void d;
  });

  it('Auto is locked (disabled, 🔒, title) for every AUTO_LOCKED action; dealerQuestion Auto is enabled; a forced click gets LOCKED_V2 from main and reverts', async () => {
    const { h, d, api } = await open();
    const s = statusFixture(NOW);
    for (const a of s.followUpMeta.actions) {
      const auto = walk(row(d, 'followUp.actions.' + a + '.mode')).find(attr('data-mode', 'auto'));
      if (s.followUpMeta.autoLocked.includes(a)) {
        expect(auto.disabled, a).toBe(true);
        expect(auto.textContent, a).toBe('Auto 🔒');
        expect(auto.getAttribute('title'), a).toBe('Auto-send not enabled yet');
      } else {
        expect(auto.disabled, a).toBe(false);
        expect(auto.textContent, a).toBe('Auto');
      }
    }
    const auto = walk(row(d, 'followUp.actions.updateRequest.mode')).find(attr('data-mode', 'auto'));
    auto.disabled = false;   // a forced click: the renderer is not the trust boundary
    auto.click();
    await flush();
    expect(api.setConfig).toHaveBeenLastCalledWith({ followUp: { actions: { updateRequest: { mode: 'auto' } } } });
    const d2 = walk(h.root).find(attr('data-drawer', 'settings'));
    const r = row(d2, 'followUp.actions.updateRequest.mode');
    expect(walk(r).find(cls('ap-field-err')).textContent).toBe('Auto-send not enabled yet');
    expect(walk(r).find(attr('data-mode', 'approval')).getAttribute('aria-pressed')).toBe('true');
    expect(walk(r).find(attr('data-mode', 'auto')).getAttribute('aria-pressed')).toBe('false');
    expect(walk(r).find(attr('data-mode', 'auto')).disabled).toBe(true);
  });

  it('the Just Me DM channel is read-only text; Advanced holds Diagnostics, the harness and Stop', async () => {
    const { d, api } = await open();
    const g = walk(d).filter(cls('ap-sgroup')).find((n) => txt(n).includes('Just Me DM channel'));
    expect(txt(g).some((t) => t.startsWith('#just-me · D0123ABCD'))).toBe(true);
    expect(walk(g).some((n) => ['INPUT', 'BUTTON', 'SELECT'].includes(n.tagName))).toBe(false);
    const adv = walk(d).find(attr('data-collapse', 'advanced'));
    expect(txt(adv)).toContain('Diagnostics');
    findBtn(adv, 'Stop').click();
    await flush();
    expect(api.control).toHaveBeenCalledWith('stop');
    expect(findBtn(adv, 'Run harness (24 runs)')).toBeTruthy();
  });
});

describe('existing features stay reachable', () => {
  it('header Pause / Run now; a case row opens the case drawer with the review buttons and its follow-up card', async () => {
    const { h, api } = await mount();
    expect(walk(h.root).find(cls('ap-pill')).textContent).toBe('Approval');
    findBtn(h.root, 'Pause').click();
    await flush();
    expect(api.control).toHaveBeenCalledWith('pause');
    findBtn(h.root, 'Run now').click();
    await flush();
    expect(api.control).toHaveBeenCalledWith('run-now');
    walk(h.root).find(attr('data-case', 'ap_0123456789abcdef')).click();
    await flush();
    const drawer = walk(h.root).find((n) => n.className === 'ap-drawer');
    expect(drawer.style.display).toBe('');
    for (const b of ['Acknowledge', 'Accept', 'Re-run', 'Deep investigate']) expect(findBtn(drawer, b), b).toBeTruthy();
    findBtn(drawer, 'Accept').click();
    await flush();
    expect(api.review).toHaveBeenCalledWith('ap_0123456789abcdef', 'accept', undefined);
    expect(walk(drawer).some(attr('data-followup', 'fu_000000000000a001'))).toBe(true);
    expect(api.units).toHaveBeenCalled();
    expect(walk(h.root).some((n) => n.tagName === 'TD' && n.textContent === 'B13014')).toBe(true);   // the units table
  });

  it('mode pill: Shadow, Off and Paused', async () => {
    expect(L.modePill(statusFixture(NOW, { shadow: true })).label).toBe('Shadow');
    expect(L.modePill(Object.assign(statusFixture(NOW), { enabled: false })).label).toBe('Off');
    expect(L.modePill(statusFixture(NOW, { runState: 'paused' })).label).toBe('Approval · Paused');
  });

  it('mode banner matches the pill: Approval / Shadow / Off / unavailable', async () => {
    expect(L.modeBannerText(statusFixture(NOW))).toBe(L.APPROVAL_TEXT);
    expect(L.modeBannerText(statusFixture(NOW, { shadow: true }))).toMatch(/^Shadow mode: drafts are recorded only/);
    expect(L.modeBannerText(Object.assign(statusFixture(NOW), { enabled: false }))).toBe(L.OFF_TEXT);
    expect(L.modeBannerText({ ok: false })).toBe(L.SHADOW_TEXT);
    // The view uses modeBannerText for its info banner (no hard-coded SHADOW_TEXT left).
    const viewSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'renderer', 'src', 'js', 'views', 'autopilot.js'), 'utf8');
    expect(viewSrc).toContain("banner('info', L.modeBannerText(s))");
    expect(viewSrc).not.toContain('L.SHADOW_TEXT');
  });

  it('#ap-styles has no infinite animation and no keyframes; the view never sets innerHTML', async () => {
    const { h, document } = await mount();
    const style = document.head.querySelector('#ap-styles');
    expect(style.textContent).not.toMatch(/infinite|@keyframes|animation\s*:/);
    expect(walk(h.root).every((n) => !n.innerHTML)).toBe(true);
  });
});
