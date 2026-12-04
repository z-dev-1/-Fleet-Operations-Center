// tests/autopilot-dtna-followup-dom.test.js — Autopilot phase 2 Part B renderer: a pending
// dtnaUpdateRequest in the Vendor follow-up block gets an "Open Post to DTNA" button that opens
// the existing Post to DTNA modal (openDtnaCommentModal) with { caseId } and the drafted text.
// Fake DOM (no jsdom in the repo). Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi } from 'vitest';
import { createExtDom, createBus, ExtElement } from './fixtures/zoom/fake-dom-ext.js';

if (typeof globalThis.window === 'undefined') globalThis.window = { app: { platform: 'win32' } };
ExtElement.prototype.replaceChildren = function replaceChildren() { this.children = []; };

const L = await import('../renderer/src/js/views/autopilot-logic.js');
const view = await import('../renderer/src/js/views/autopilot.js');

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function walk(n, out = []) {
  for (const c of (n && n.children) || []) { out.push(c); walk(c, out); }
  return out;
}
const CASE = '500gx000002E4U5AAK';
const ROW = { equipmentId: 'B12263', workRequestId: 'wr-9', offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/' + CASE + '/detail' };
const FUP = (o) => Object.assign({
  unit_id: 'B12263', case_id: null, status: 'pending', action: 'dtnaUpdateRequest', template: 'UPDATE_REQUEST', why: ['template rule 7'],
  asks: [{ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' }, { key: 'ETR', text: 'ETR' }], confirmAsks: [], repeat: null, commitment: null, escalate: false,
  facts: { unit: 'B12263', dealerName: 'Example Freightliner', component: 'Engine', stageLabel: 'IN REPAIR', dtnaCaseNo: '15739936', downtimeDays: 9,
    refUrl: null, caseNo: null },
  ref: { refMode: 'dtna', dtnaCaseId: CASE, dtnaCaseNo: '15739936' },
}, o);

describe('followUpItems for dtnaUpdateRequest', () => {
  it('pending -> preview dtna, buttons.dtna and dismiss; shadow -> no buttons', () => {
    const [m] = L.followUpItems([FUP({ followup_id: 'fu_bbbbbbbbbbbbbbb1' })]);
    expect(m).toMatchObject({ title: 'Dealer request (Post to DTNA) — UPDATE REQUEST', preview: 'dtna',
      buttons: { decisiv: false, dtna: true, relay: false, dismiss: true } });
    const [s] = L.followUpItems([FUP({ followup_id: 'fu_bbbbbbbbbbbbbbb2', status: 'shadow' })]);
    expect(s.buttons).toEqual({ decisiv: false, dtna: false, relay: false, dismiss: false, mcs: false, escalate: false });
  });
});

describe('Open Post to DTNA', () => {
  async function mountWith(followUps) {
    view._resetForTests();
    const { document } = createExtDom();
    const bus = createBus();
    const mount = new ExtElement('views-mount', 'div', null);
    const unitItem = { unit_id: 'B12263', coverage: 'not_down', followUps, followUpGate: { gate: null, watch: null } };
    const api = {
      status: vi.fn(async () => ({ ok: true, enabled: true, runState: 'running', supervisorEnabled: true,
        config: { features: {}, scope: {}, followUp: { enabled: true, actions: { dtnaUpdateRequest: { mode: 'approval' } } } }, followUp: { enabled: true }, ai: {}, resources: {} })),
      coverage: vi.fn(async () => ({ ok: false })),
      units: vi.fn(async () => ({ ok: true, total: 1, items: [unitItem] })),
      cases: vi.fn(async () => ({ ok: true, total: 0, items: [] })),
      getCase: vi.fn(async () => ({ ok: false })),
      setConfig: vi.fn(async () => ({ ok: true })), control: vi.fn(async () => ({ ok: true })),
      review: vi.fn(async () => ({ ok: true, status: 'dismissed' })), harnessRun: vi.fn(async () => ({ ok: true })), onChanged: vi.fn(() => () => {}),
    };
    const openDtnaCommentModal = vi.fn();
    const openDecisivReplyModal = vi.fn(async () => {});
    const openCommentModal = vi.fn(async () => {});
    const toast = { show: vi.fn() };
    const modal = { show() {}, close() {} };
    const h = view.init(mount, { bus, addTab: vi.fn(), api, document, window: {}, state: { get: () => ({ fleet: { rows: [ROW] } }) }, toast, modal,
      openDecisivReplyModal, openCommentModal, openDtnaCommentModal });
    bus.emit('ui:view-change', { to: 'autopilot' });
    await flush();
    walk(h.root).find((n) => n.tagName === 'BUTTON' && n.textContent === 'Follow-up').click();
    await flush();
    return { h, api, toast, modal, openDtnaCommentModal, openDecisivReplyModal, openCommentModal };
  }
  const box = (h, id) => walk(h.root).find((n) => n.getAttribute && n.getAttribute('data-followup') === id);
  // Part C: the card's action buttons (.ap-act); the ⋯ Details toggle and source links are not actions.
  const btns = (b) => walk(b).filter((n) => n.tagName === 'BUTTON' && /\bap-act\b/.test(n.className)).map((n) => n.textContent);

  it('opens the Post to DTNA modal with { caseId } and the drafted text (REF DTNA CASE, no URL); nothing else opens', async () => {
    const t = await mountWith([FUP({ followup_id: 'fu_bbbbbbbbbbbbbbb1' })]);
    const b = box(t.h, 'fu_bbbbbbbbbbbbbbb1');
    expect(btns(b)).toEqual(['Open Post to DTNA', 'Dismiss']);
    const pre = walk(b).find((n) => n.tagName === 'PRE').textContent;
    expect(pre.split('\n').pop()).toBe('REF: DTNA CASE 15739936');
    walk(b).find((n) => n.textContent === 'Open Post to DTNA').click();
    await flush();
    expect(t.openDtnaCommentModal).toHaveBeenCalledTimes(1);
    const [row, caseCtx, od, opts] = t.openDtnaCommentModal.mock.calls[0];
    expect(row).toBe(ROW);
    expect(caseCtx).toEqual({ caseId: CASE });
    expect(od).toEqual({ modal: t.modal, toast: t.toast });
    expect(opts.initialText).toBe(pre);
    expect(opts.initialText.split('\n')[0]).toBe('UPDATE REQUEST - EXAMPLE FREIGHTLINER - B12263 - ENGINE');
    expect(opts.initialText).not.toMatch(/http/);
    expect(t.openDecisivReplyModal).not.toHaveBeenCalled();
    expect(t.openCommentModal).not.toHaveBeenCalled();
    walk(box(t.h, 'fu_bbbbbbbbbbbbbbb1')).find((n) => n.textContent === 'Dismiss').click();
    await flush();
    expect(t.api.review).toHaveBeenCalledWith('unit:B12263', 'dismiss-followup:dtnaUpdateRequest', undefined);
    view._resetForTests();
  });

  it('a missing DTNA case id -> toast, no modal', async () => {
    const t = await mountWith([FUP({ followup_id: 'fu_bbbbbbbbbbbbbbb3', ref: { refMode: 'dtna', dtnaCaseNo: '15739936' } })]);
    walk(box(t.h, 'fu_bbbbbbbbbbbbbbb3')).find((n) => n.textContent === 'Open Post to DTNA').click();
    await flush();
    expect(t.openDtnaCommentModal).not.toHaveBeenCalled();
    expect(t.toast.show).toHaveBeenCalledWith('warn', 'DTNA case id missing; pull DTNA for this unit');
    view._resetForTests();
  });
});
