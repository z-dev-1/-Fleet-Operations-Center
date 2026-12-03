// tests/autopilot-hve-card-dom.test.js — MCS HVE escalation card in the Fleet Autopilot view: the pure
// card model (label, kind, buttons, title, recipient, tags, preview text, Auto lock row) and the view in
// a fake DOM. Approve opens the escalation modal pre-targeted and auto-drafted; only a sent write
// (the modal's onSent) triggers the one Slack DM; Shadow rows have no buttons. Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createExtDom, createBus, ExtElement } from './fixtures/zoom/fake-dom-ext.js';
import { boardFixture, statusFixture } from './fixtures/autopilot/board-fixture.js';
if (typeof globalThis.window === 'undefined') globalThis.window = { app: { platform: 'win32' } };
ExtElement.prototype.replaceChildren = function replaceChildren() { this.children = []; };
const L = await import('../renderer/src/js/views/autopilot-logic.js');
const view = await import('../renderer/src/js/views/autopilot.js');
const NOW = new Date(2026, 10, 28, 12, 0).getTime();
const H = 3600000;
const WR = '0a1b2c3d-1111-4222-8333-444455556666';
const ANCHOR = NOW - 30 * 60000;
const hveRow = (o) => Object.assign({
  followup_id: 'fu_00000000000a0001', unit_id: 'U100', case_id: null, action: 'mcsHveEscalation', template: 'MCS_HIGH_VALUE_ESTIMATE', status: 'pending',
  asks: [], confirmAsks: [], repeat: null, repeat_n: null, last_asked_at: null, commitment: null, escalate: true, escalate_reason: 'offsite_pending',
  judge_decision: null, judge_reason: null, gate: 'HVE_DUE_OFFSITE', note_at: null, closed_at: null, close_reason: null, staged_at: NOW - 10 * 60000, updated_at: NOW - 10 * 60000,
  why: ['off-site estimate waiting for approval'], fingerprint: 'hve1',
  facts: { unit: 'U100', wrId: WR, source: 'offsite', amount: 45000, anchorAt: ANCHOR, anchorFrom: 'estimate', dueAt: ANCHOR, vendor: 'Example Truck Center',
    component: 'Engine', downtimeDays: 3, serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + WR, refUrl: null },
  ref: { refMode: 'escalation', wrId: WR, aaid: 'aaid-1' },
}, o);

describe('card model and logic', () => {
  it('registered label, kind, dismissable, staged tab', () => {
    expect(L.FU_ACTION_LABELS.mcsHveEscalation).toBe('MCS High Value Estimate escalation');
    expect(L.CARD_KINDS.mcsHveEscalation).toEqual({ key: 'update', tag: '⚠ MCS HVE escalation' });
    expect(L.STAGED_ACTIONS).toContain('mcsHveEscalation');
  });
  it('followUpItems: escalate and mcs only for a pending row, the title is not doubled', () => {
    const [p, s, d] = L.followUpItems([hveRow(), hveRow({ status: 'shadow', followup_id: 'fu_00000000000a0002' }), hveRow({ status: 'sent_dm', followup_id: 'fu_00000000000a0003' })]);
    expect(p.buttons).toEqual({ decisiv: false, dtna: false, relay: false, dismiss: true, mcs: true, escalate: true });
    expect(s.buttons).toMatchObject({ escalate: false, mcs: false, dismiss: false });
    expect(d.buttons).toMatchObject({ escalate: false, mcs: false, dismiss: false });
    expect(p.title).toBe('MCS High Value Estimate escalation');
    expect(s.shadow).toBe(true);
  });
  it('the other actions never get the escalate button', () => {
    const [m] = L.followUpItems([hveRow({ action: 'mcsBuddyEscalation', template: 'MCS_OUT_OF_SCOPE' })]);
    expect(m.buttons).toMatchObject({ mcs: true, escalate: false });
  });
  it('cardModel: off-site and internal rows', () => {
    const c = L.cardModel(hveRow(), null, { now: NOW });
    expect(c).toMatchObject({ action: 'mcsHveEscalation', status: 'pending', shadow: false, buttons: { escalate: true, mcs: true, dismiss: true } });
    expect(c.kind.tag).toBe('⚠ MCS HVE escalation');
    expect(c.tags.map((t) => t.label)).toEqual(expect.arrayContaining(['ESCALATION', 'OFFSITE · IMMEDIATE']));
    expect(c.recipient).toBe('MCS High Value Estimate (AAP escalation, internal only) + Slack DM to the MCS Buddy');
    expect(c.text).toContain('estimate waiting for approval · EST $45,000');
    expect(c.text).toContain('Off-site estimate, escalated on detection.');
    expect(c.textLabel).toBe('Slack DM to the MCS Buddy, sent after you approve the escalation · facts the AAP escalation is drafted from');
    const i = L.cardModel(hveRow({ facts: Object.assign({}, hveRow().facts, { source: 'internal', amount: null }), escalate_reason: 'internal_pending_4h' }), null, { now: NOW });
    expect(i.tags.map((t) => t.label)).toContain('INTERNAL · 4H');
    expect(i.text).toContain('Internal AAP estimate not approved for 4 h (since 11/28 11:30).');
    expect(i.text).toContain('amount unknown');
    const s = L.cardModel(hveRow({ status: 'shadow' }), null, { now: NOW });
    expect(s.shadow).toBe(true);
    expect(s.tags.map((t) => t.label)).toContain('SHADOW');
  });
  it('the ⚙ Actions rows list the action with an Auto lock segment', () => {
    const rows = L.actionModeRows({ config: { followUp: { actions: { mcsHveEscalation: { mode: 'approval' } } } },
      followUpMeta: { actions: ['mcsHveEscalation'], autoLocked: ['mcsHveEscalation'] } });
    expect(rows.map((r) => [r.action, r.label, r.mode, r.segments.map((x) => x.label).join('|')])).toEqual([
      ['mcsHveEscalation', 'MCS High Value Estimate escalation', 'approval', 'Off|Shadow|Approve|Auto 🔒']]);
    expect(rows[0].segments[3]).toMatchObject({ locked: true });
  });
});

const walk = (n, out = []) => { for (const c of (n && n.children) || []) { out.push(c); walk(c, out); } return out; };
const attr = (k, v) => (n) => n && n.getAttribute && n.getAttribute(k) === v;
const cls = (c) => (n) => n && typeof n.className === 'string' && n.className.split(/\s+/).includes(c);
const txt = (n) => walk(n).map((x) => x.textContent).filter((t) => typeof t === 'string');
const findBtn = (n, label) => walk(n).find((x) => x.tagName === 'BUTTON' && x.textContent === label);
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); view._resetForTests(); });

async function mount(o) {
  const x = o || {};
  view._resetForTests();
  const { document } = createExtDom();
  const bus = createBus();
  const root = new ExtElement('views-mount', 'div', null);
  const status = statusFixture(NOW);
  const base = boardFixture(NOW);
  const board = Object.assign({}, base, { items: [hveRow(), hveRow({ followup_id: 'fu_00000000000a0002', unit_id: 'U200', status: 'shadow', fingerprint: 'hve2' })] });
  const api = {
    status: vi.fn(async () => status), followups: vi.fn(async () => board), coverage: vi.fn(async () => ({ ok: false })),
    units: vi.fn(async () => ({ ok: true, total: 0, items: [] })), cases: vi.fn(async () => ({ ok: true, total: 0, items: [] })),
    getCase: vi.fn(async () => ({ ok: false })), setConfig: vi.fn(async () => ({ ok: true })), control: vi.fn(async () => ({ ok: true })),
    review: vi.fn(async () => ({ ok: true, status: 'dismissed' })), harnessRun: vi.fn(async () => ({ ok: true })), deepInvestigate: vi.fn(async () => ({ ok: true })),
    onChanged: vi.fn(() => () => {}),
    sendMcs: vi.fn(async () => x.sendResult || { ok: true, status: 'sent_dm', channel: 'slack_mcs' }),
  };
  const deps = {
    openDecisivReplyModal: vi.fn(async () => {}), openCommentModal: vi.fn(async () => {}), openDtnaCommentModal: vi.fn(async () => {}),
    openEscalationModal: vi.fn(async () => {}), openUrl: vi.fn(), toast: { show: vi.fn() }, modal: { show() {}, close() {} },
  };
  const rows = x.rows || [{ equipmentId: 'U100', workRequestId: WR, aaid: 'aaid-1' }, { equipmentId: 'U200', workRequestId: WR, aaid: 'aaid-2' }];
  const h = view.init(root, Object.assign({ bus, addTab: vi.fn(), api, document, window: { relayWrites: { id: 'rw' }, aapApi: { id: 'aa' }, confirm: () => true }, state: { get: () => ({ fleet: { rows } }) } }, deps));
  bus.emit('ui:view-change', { to: 'autopilot' });
  await flush();
  return { h, api, deps };
}
const card = (h, id) => walk(h.root).find(attr('data-followup', id));

describe('the card in the view', () => {
  it('a pending card shows Approve, Send to MCS Buddy and Dismiss, with the tags and the DM preview', async () => {
    const { h } = await mount();
    const c = card(h, 'fu_00000000000a0001');
    expect(walk(c).filter(cls('ap-act')).map((n) => n.textContent)).toEqual(['Approve: open MCS HVE escalation', 'Send to MCS Buddy', 'Dismiss']);
    const t = txt(c);
    expect(t).toContain('⚠ MCS HVE escalation');
    expect(t).toContain('OFFSITE · IMMEDIATE');
    expect(t.some((s) => s.includes('estimate waiting for approval'))).toBe(true);
  });
  it('a shadow card has no action buttons', async () => {
    const { h } = await mount();
    expect(walk(card(h, 'fu_00000000000a0002')).filter(cls('ap-act')).map((n) => n.textContent)).toEqual([]);
  });
  it('Approve opens the escalation modal for the item WR, pre-targeted and auto-drafted, and sends no DM by itself', async () => {
    const { h, api, deps } = await mount();
    findBtn(card(h, 'fu_00000000000a0001'), 'Approve: open MCS HVE escalation').click();
    await flush();
    expect(deps.openEscalationModal).toHaveBeenCalledTimes(1);
    const [row, wrId, ed, opts] = deps.openEscalationModal.mock.calls[0];
    expect(row).toMatchObject({ equipmentId: 'U100' });
    expect(wrId).toBe(WR);
    expect(ed).toMatchObject({ modal: deps.modal, toast: deps.toast, bridge: { id: 'rw' }, aapApi: { id: 'aa' } });
    expect(opts).toMatchObject({ initialTarget: 'MCS_HIGH_VALUE_ESTIMATE', autoDraft: true });
    expect(typeof opts.onSent).toBe('function');
    expect(api.sendMcs).not.toHaveBeenCalled();
  });
  it('the DM goes out once after the write was sent (onSent), never when the modal reports nothing', async () => {
    const { h, api, deps } = await mount();
    findBtn(card(h, 'fu_00000000000a0001'), 'Approve: open MCS HVE escalation').click();
    await flush();
    expect(api.sendMcs).not.toHaveBeenCalled();   // modal closed / write failed / not approved: onSent never ran
    deps.openEscalationModal.mock.calls[0][3].onSent({ ok: true, outcome: 'sent' });
    await flush();
    expect(api.sendMcs).toHaveBeenCalledTimes(1);
    expect(api.sendMcs).toHaveBeenCalledWith('fu_00000000000a0001');
    expect(deps.toast.show).toHaveBeenCalledWith('success', 'Sent to MCS Buddy');
  });
  it('a refused DM after the write shows the code and the card keeps its DM-only retry button', async () => {
    const { h, api, deps } = await mount({ sendResult: { ok: false, code: 'NO_MCS_BUDDY' } });
    findBtn(card(h, 'fu_00000000000a0001'), 'Approve: open MCS HVE escalation').click();
    await flush();
    deps.openEscalationModal.mock.calls[0][3].onSent({ ok: true, outcome: 'sent' });
    await flush();
    expect(api.sendMcs).toHaveBeenCalledTimes(1);
    expect(deps.toast.show).toHaveBeenCalledWith('warn', L.codeMessage('NO_MCS_BUDDY'));
    expect(findBtn(card(h, 'fu_00000000000a0001'), 'Send to MCS Buddy')).toBeTruthy();
  });
  it('Send to MCS Buddy alone sends the DM once and does not open the escalation modal', async () => {
    const { h, api, deps } = await mount();
    findBtn(card(h, 'fu_00000000000a0001'), 'Send to MCS Buddy').click();
    await flush();
    expect(api.sendMcs).toHaveBeenCalledTimes(1);
    expect(deps.openEscalationModal).not.toHaveBeenCalled();
  });
  it('a unit missing from the loaded fleet warns and opens nothing', async () => {
    const { h, deps } = await mount({ rows: [] });
    findBtn(card(h, 'fu_00000000000a0001'), 'Approve: open MCS HVE escalation').click();
    await flush();
    expect(deps.openEscalationModal).not.toHaveBeenCalled();
    expect(deps.toast.show).toHaveBeenCalledWith('warn', expect.stringContaining('U100'));
  });
  it('Dismiss sends dismiss-followup:mcsHveEscalation', async () => {
    const { h, api } = await mount();
    findBtn(card(h, 'fu_00000000000a0001'), 'Dismiss').click();
    await flush();
    expect(api.review).toHaveBeenCalledWith('unit:U100', 'dismiss-followup:mcsHveEscalation', undefined);
  });
});
