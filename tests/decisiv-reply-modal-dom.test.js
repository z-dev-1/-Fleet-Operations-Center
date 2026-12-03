// tests/decisiv-reply-modal-dom.test.js — the "Reply to dealer (Decisiv)"
// composer (renderer/src/js/views/relay-actions.js): the button only for a
// PACCAR Decisiv estimate URL, the grouped roster checklist with only the main-
// suggested ids pre-ticked, the AI auto-draft on open (Split View's ai.ask),
// submit validation, and close-before-await. Fake modal and fake elements (no
// jsdom). Synthetic ids and names only.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const fakeModal = vi.hoisted(() => {
  const st = { opts: null, panel: null, order: [] };
  return {
    st,
    show: vi.fn((o) => { st.opts = o; if (o.onMount) o.onMount(st.panel); }),
    close: vi.fn(() => { st.order.push('close'); }),
    isOpen: vi.fn(() => false),
  };
});
vi.mock('../renderer/src/js/components/modal.js', () => ({ default: fakeModal }));

const ra = await import('../renderer/src/js/views/relay-actions.js');

const EST = '1000001';
const CASE = '1000002';
const SR = 'https://paccarpg.decisiv.net/fleet/estimates/' + EST;
const cid = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const UNIT = { equipmentId: 'U100', offsiteShopEventUrl: SR };
const CONTACTS = [
  { id: cid(1), name: 'Dealer Writer A', jobRole: 'Service Advisor', subGroup: 'Dealer Group A', filterName: 'dealer' },
  { id: cid(2), name: 'Amazon Staff B', jobRole: '', subGroup: 'Amazon Staff Group', filterName: 'fleet_dealer' },
  { id: cid(3), name: 'Dealer Writer <C>', jobRole: 'Parts', subGroup: 'Dealer Group A', filterName: 'dealer' },
];

function el(attrs = {}) {
  return {
    value: '', checked: false, textContent: '', attrs, listeners: {},
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
    fire(ev) { return Promise.all((this.listeners[ev] || []).map((f) => f({ target: this }))); },
    getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
    focus: vi.fn(),
  };
}
// Build the checkbox elements from the rendered body so the test reads what the user sees.
function mkPanel(body) {
  const boxes = [...body.matchAll(/<input type="checkbox"([^>]*)>/g)].map((m) => {
    const id = /data-dr-id="([^"]+)"/.exec(m[1])[1];
    const b = el({ 'data-dr-id': id });
    b.checked = /\schecked\b/.test(m[1]);
    return b;
  });
  const map = { '#ra-dr-text': el(), '#ra-dr-count': el(), '#ra-dr-selected': el(), '#ra-dr-suggest': el(), '#ra-dr-draft': el() };
  return { map, boxes, querySelector: (s) => map[s] || null, querySelectorAll: (s) => (s === '[data-dr-id]' ? boxes : []) };
}

let toast, bridge;
function deps(over = {}) {
  toast = { show: vi.fn() };
  bridge = Object.assign({
    decisivReplyRoster: vi.fn(async () => ({ ok: true, caseId: CASE, estimateId: EST, contacts: CONTACTS })),
    decisivReply: vi.fn(async () => { fakeModal.st.order.push('post'); return { ok: true, outcome: 'sent', id: 'rw_1' }; }),
  }, over);
  return { modal: fakeModal, toast, bridge };
}
async function open(d) {
  // The panel is built from the body the modal is asked to show.
  fakeModal.show.mockImplementationOnce((o) => {
    fakeModal.st.opts = o;
    fakeModal.st.panel = mkPanel(o.body);
    if (o.onMount) o.onMount(fakeModal.st.panel);
  });
  return ra.openDecisivReplyModal(UNIT, ra.decisivReplyRefOf(UNIT), d);
}
const action = (label) => fakeModal.st.opts.actions.find((a) => a.label === label);

beforeEach(() => {
  fakeModal.show.mockClear();
  fakeModal.close.mockClear();
  fakeModal.st.opts = null;
  fakeModal.st.panel = null;
  fakeModal.st.order = [];
});

describe('Reply to dealer button', () => {
  it('is hidden without a URL, for a DTNA case and for a non-Decisiv host; shown for a PACCAR or Volvo estimate', () => {
    expect(ra.decisivReplyButtonHtml({ equipmentId: 'U1' })).toBe('');
    expect(ra.decisivReplyButtonHtml({ equipmentId: 'U1', dtnaCaseNumber: '123', offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/500gx000002E4U5AAK/detail' })).toBe('');
    expect(ra.decisivReplyButtonHtml({ equipmentId: 'U1', offsiteShopEventUrl: 'https://evil.example/fleet/estimates/' + EST })).toBe('');
    expect(ra.decisivReplyButtonHtml({ equipmentId: 'U1', offsiteShopEventUrl: 'http://volvopg.asist.decisiv.net/fleet/estimates/' + EST })).toBe('');
    const VOLVO_SR = 'https://volvopg.asist.decisiv.net/fleet/estimates/' + EST;
    const volvoUnit = { equipmentId: 'U2', offsiteShopEventUrl: VOLVO_SR };
    expect(ra.decisivReplyButtonHtml(volvoUnit)).toContain('data-ra-decisiv-reply="' + EST + '"');
    expect(ra.decisivReplyRefOf(volvoUnit)).toEqual({ estimateId: EST, srUrl: VOLVO_SR });
    const html = ra.decisivReplyButtonHtml(UNIT);
    expect(html).toContain('data-ra-decisiv-reply="' + EST + '"');
    expect(html).toContain('Reply to dealer (Decisiv)');
    expect(ra.decisivReplyRefOf(UNIT)).toEqual({ estimateId: EST, srUrl: SR });
  });

  it('wireRelayActions opens the composer from the button', async () => {
    const d = deps();
    const btn = el({ 'data-ra-decisiv-reply': EST });
    const root = { querySelectorAll: (s) => (s === '[data-ra-decisiv-reply]' ? [btn] : []), querySelector: () => null };
    ra.wireRelayActions(root, UNIT, d);
    await btn.fire('click');
    await new Promise((r) => setImmediate(r));
    expect(bridge.decisivReplyRoster).toHaveBeenCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100' });
    expect(fakeModal.show).toHaveBeenCalledTimes(1);
  });
});

describe('roster checklist', () => {
  it('groups by sub_group with name — job_role — sub_group labels, escaped, and nothing checked', () => {
    const html = ra.decisivRecipientListHtml(CONTACTS);
    expect(html.indexOf('Amazon Staff Group')).toBeLessThan(html.indexOf('Dealer Group A'));
    expect(html).toContain('Amazon Staff Group <span class="ra-hint">(Amazon staff)</span>');
    expect(html).toContain('Dealer Group A <span class="ra-hint">(Dealer / OEM)</span>');
    expect(html).toContain('Dealer Writer A \u2014 Service Advisor \u2014 Dealer Group A');
    expect(html).toContain('Amazon Staff B \u2014 \u2014 \u2014 Amazon Staff Group');
    expect(html).toContain('Dealer Writer &lt;C&gt;');
    expect(html).not.toMatch(/\schecked\b/);
    expect((html.match(/type="checkbox"/g) || []).length).toBe(3);
  });

  it('the opened modal shows the case; with no suggestion no box is checked', async () => {
    await open(deps());
    expect(fakeModal.st.opts.body).toContain('Decisiv case <b>' + CASE + '</b>');
    expect(fakeModal.st.panel.boxes).toHaveLength(3);
    expect(fakeModal.st.panel.boxes.every((b) => !b.checked)).toBe(true);
    expect(fakeModal.st.opts.body).toContain('No suggested recipient');
    expect(fakeModal.st.opts.body).toContain('<span id="ra-dr-selected">0</span>');
  });

  it('suggested ids are pre-ticked with the why hint; unknown suggested ids are ignored; others stay unticked', async () => {
    const roster = { ok: true, caseId: CASE, estimateId: EST, contacts: CONTACTS,
      suggested: { ids: [cid(1), cid(9)], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' } };
    await open(deps({ decisivReplyRoster: vi.fn(async () => roster) }));
    const body = fakeModal.st.opts.body;
    const p = fakeModal.st.panel;
    const box = (id) => p.boxes.find((b) => b.getAttribute('data-dr-id') === id);
    expect(box(cid(1)).checked).toBe(true);
    expect(box(cid(2)).checked).toBe(false);
    expect(box(cid(3)).checked).toBe(false);
    expect(body).toContain('Suggested: Service Advisor \u2014 1 pre-ticked');
    expect(body).toContain('Dealer Writer A \u2014 Service Advisor \u2014 Dealer Group A (suggested)');
    expect(body).toContain('<span id="ra-dr-selected">1</span>');
    // The user can untick the suggestion freely.
    box(cid(1)).checked = false;
    await box(cid(1)).fire('change');
    expect(p.map['#ra-dr-selected'].textContent).toBe('0');
  });
});

describe('submit', () => {
  it('0 checked or empty text does not call the bridge', async () => {
    await open(deps());
    fakeModal.st.panel.map['#ra-dr-text'].value = 'Any ETA?';
    await action('Stage reply').onClick();
    expect(bridge.decisivReply).not.toHaveBeenCalled();
    expect(toast.show).toHaveBeenCalledWith('warn', 'Pick at least one recipient.');
    fakeModal.st.panel.boxes[0].checked = true;
    fakeModal.st.panel.map['#ra-dr-text'].value = '   ';
    await action('Stage reply').onClick();
    expect(bridge.decisivReply).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
  });

  it('2 checked -> one bridge call with exactly those ids; the modal closes before the call', async () => {
    await open(deps());
    const p = fakeModal.st.panel;
    const box = (id) => p.boxes.find((b) => b.getAttribute('data-dr-id') === id);
    box(cid(1)).checked = true;
    box(cid(3)).checked = true;
    await box(cid(1)).fire('change');
    expect(p.map['#ra-dr-selected'].textContent).toBe('2');
    p.map['#ra-dr-text'].value = '  Any ETA?  ';
    await action('Stage reply').onClick();
    expect(bridge.decisivReply).toHaveBeenCalledTimes(1);
    expect(bridge.decisivReply).toHaveBeenCalledWith({ unit: 'U100', estimateId: EST, srUrl: SR, caseId: CASE, text: 'Any ETA?', recipients: [cid(1), cid(3)] });
    expect(fakeModal.st.order).toEqual(['close', 'post']);
    expect(toast.show).toHaveBeenLastCalledWith('success', 'Reply posted to Decisiv case ' + CASE + ' for 2 recipient(s).');
  });

  it('a roster failure shows the toast and opens no modal', async () => {
    const d = deps({ decisivReplyRoster: vi.fn(async () => ({ ok: false, code: 'DECISIV_NO_ROSTER' })) });
    await ra.openDecisivReplyModal(UNIT, ra.decisivReplyRefOf(UNIT), d);
    expect(fakeModal.show).not.toHaveBeenCalled();
    expect(toast.show).toHaveBeenLastCalledWith('error', 'No dealer case roster found for this estimate; nothing can be sent.');
  });
});

describe('AI auto-draft on open', () => {
  const SUGGESTED = { ok: true, caseId: CASE, estimateId: EST, contacts: CONTACTS,
    suggested: { ids: [cid(1)], tier: 'service_advisor', basis: 'tier', label: 'Service Advisor' } };
  const AI_JSON = JSON.stringify({ lastStatus: 'Waiting on parts per Dealer Writer A', need: ['ETR', 'NEXT_STEP'], note: 'Please provide part numbers so we can help source' });
  function aiDeps(ask) {
    const d = deps({ decisivReplyRoster: vi.fn(async () => SUGGESTED) });
    d.ai = { ask };
    return d;
  }
  const status = () => fakeModal.st.panel.map['#ra-dr-draft'].textContent;
  const text = () => fakeModal.st.panel.map['#ra-dr-text'].value;
  const box1 = () => fakeModal.st.panel.boxes.find((b) => b.getAttribute('data-dr-id') === cid(1));

  it('shows the drafting state, then fills the text and keeps the suggested recipient ticked', async () => {
    let resolve;
    const ask = vi.fn(() => new Promise((r) => { resolve = r; }));
    const d = aiDeps(ask);
    const { draft } = await open(d);
    expect(fakeModal.st.opts.body).toContain('id="ra-dr-draft" class="ra-hint" role="status">' + ra.DECISIV_DRAFTING_TEXT);
    expect(text()).toBe('');
    expect(box1().checked).toBe(true);
    resolve({ ok: true, text: AI_JSON });
    expect(await draft).toBe(true);
    expect(text().split('\n')[0]).toBe('UPDATE REQUEST - UNKNOWN - U100 - UNKNOWN');
    expect(text()).toContain('NOTE: PLEASE PROVIDE PART NUMBERS SO WE CAN HELP SOURCE');
    expect(text()).not.toContain('DEALER WRITER A');
    expect(status()).toBe(ra.DECISIV_DRAFT_READY_TEXT);
    expect(fakeModal.st.panel.map['#ra-dr-count'].textContent).toBe(text().length + '/' + ra.ESC_MAX);
    expect(box1().checked).toBe(true);
    expect(bridge.decisivReply).not.toHaveBeenCalled();
  });

  it('calls Split View\'s engine (ai.ask) once with priority high and an UPDATE REQUEST prompt', async () => {
    const ask = vi.fn(async () => ({ ok: true, text: AI_JSON }));
    const { draft } = await open(aiDeps(ask));
    await draft;
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][1]).toEqual({ priority: 'high', verify: 'ui-draft' }); // verify tag is inert unless Quick verify is on
    expect(ask.mock.calls[0][0]).toContain('UPDATE REQUEST');
    expect(ask.mock.calls[0][0]).toContain('U100');
  });

  it('a rejected draft leaves an empty editable box, the unavailable note, recipients ticked; staging still works', async () => {
    const { draft } = await open(aiDeps(vi.fn(async () => { throw new Error('relay down'); })));
    expect(await draft).toBe(false);
    expect(text()).toBe('');
    expect(status()).toBe(ra.DECISIV_DRAFT_UNAVAILABLE_TEXT);
    expect(fakeModal.st.opts.body).not.toMatch(/<textarea[^>]*(disabled|readonly)/i);
    expect(box1().checked).toBe(true);
    fakeModal.st.panel.map['#ra-dr-text'].value = 'Any ETA?';
    await action('Stage reply').onClick();
    expect(bridge.decisivReply).toHaveBeenCalledWith({ unit: 'U100', estimateId: EST, srUrl: SR, caseId: CASE, text: 'Any ETA?', recipients: [cid(1)] });
  });

  it('unusable AI text or an { ok:false } result -> the same unavailable state', async () => {
    for (const res of [{ ok: true, text: 'not json' }, { ok: false, error: 'x' }, '']) {
      fakeModal.show.mockClear();
      const { draft } = await open(aiDeps(vi.fn(async () => res)));
      expect(await draft).toBe(false);
      expect(text()).toBe('');
      expect(status()).toBe(ra.DECISIV_DRAFT_UNAVAILABLE_TEXT);
    }
  });

  it('a timed-out draft -> the unavailable state', async () => {
    vi.useFakeTimers();
    try {
      const { draft } = await open(aiDeps(vi.fn(() => new Promise(() => {}))));
      await vi.advanceTimersByTimeAsync(ra.DECISIV_DRAFT_TIMEOUT_MS + 1);
      expect(await draft).toBe(false);
      expect(status()).toBe(ra.DECISIV_DRAFT_UNAVAILABLE_TEXT);
      expect(box1().checked).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('no AI bridge -> the unavailable state, nothing else changes', async () => {
    const d = deps({ decisivReplyRoster: vi.fn(async () => SUGGESTED) });
    const { draft } = await open(d);
    expect(await draft).toBe(false);
    expect(status()).toBe(ra.DECISIV_DRAFT_UNAVAILABLE_TEXT);
    expect(box1().checked).toBe(true);
  });

  it('text typed while the draft runs is kept', async () => {
    let resolve;
    const { draft } = await open(aiDeps(vi.fn(() => new Promise((r) => { resolve = r; }))));
    fakeModal.st.panel.map['#ra-dr-text'].value = 'My own words';
    resolve({ ok: true, text: AI_JSON });
    expect(await draft).toBe(false);
    expect(text()).toBe('My own words');
    expect(status()).toBe(ra.DECISIV_DRAFT_KEPT_TEXT);
  });

  it('a draft that lands after the composer was replaced is dropped', async () => {
    let resolve;
    const { draft } = await open(aiDeps(vi.fn(() => new Promise((r) => { resolve = r; }))));
    const ta = fakeModal.st.panel.map['#ra-dr-text'];
    ta.isConnected = false;
    resolve({ ok: true, text: AI_JSON });
    expect(await draft).toBe(false);
    expect(ta.value).toBe('');
  });
});

describe('follow-up mode (Autopilot Vendor follow-up item)', () => {
  const ITEM = {
    followup_id: 'fu_0123456789abcdef', action: 'updateRequest', template: 'UPDATE_REQUEST', status: 'pending', escalate: true,
    asks: [{ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' }, { key: 'ETR', text: 'ETR' }], confirmAsks: [], repeat: null, commitment: null,
    facts: { unit: 'U100', dealerName: 'Example Truck Center', component: 'Engine', caseNo: '999', ro: '55', downtimeDays: 4, stageLabel: 'Repair',
      serviceUrl: 'https://aap.example/wr/1' },
  };
  async function openFu(item, ask) {
    const d = deps();
    if (ask) d.ai = { ask };
    fakeModal.show.mockImplementationOnce((o) => {
      fakeModal.st.opts = o;
      fakeModal.st.panel = mkPanel(o.body);
      if (o.onMount) o.onMount(fakeModal.st.panel);
    });
    return ra.openDecisivReplyModal(UNIT, ra.decisivReplyRefOf(UNIT), d, { followUp: item });
  }
  const text = () => fakeModal.st.panel.map['#ra-dr-text'].value;
  const status = () => fakeModal.st.panel.map['#ra-dr-draft'].textContent;

  it('the roster payload carries escalate only in follow-up mode; the manual payload is unchanged', async () => {
    await (await openFu(ITEM)).draft;
    expect(bridge.decisivReplyRoster).toHaveBeenCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100', escalate: true });
    await (await openFu(Object.assign({}, ITEM, { escalate: 'yes' }))).draft;
    expect(bridge.decisivReplyRoster).toHaveBeenCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100', escalate: false });
    await open(deps());
    expect(bridge.decisivReplyRoster).toHaveBeenCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100' });
  });

  it('FEAT-5 8b: a digits caseIdHint goes to the roster read and the reply; a bad one is dropped', async () => {
    const openHint = (caseIdHint) => {
      const d = deps();
      fakeModal.show.mockImplementationOnce((o) => {
        fakeModal.st.opts = o;
        fakeModal.st.panel = mkPanel(o.body);
        if (o.onMount) o.onMount(fakeModal.st.panel);
      });
      return ra.openDecisivReplyModal(UNIT, ra.decisivReplyRefOf(UNIT), d, { followUp: ITEM, caseIdHint });
    };
    await (await openHint('21409444')).draft;
    expect(bridge.decisivReplyRoster).toHaveBeenLastCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100', escalate: true, caseIdHint: '21409444' });
    fakeModal.st.panel.boxes[0].checked = true;
    fakeModal.st.panel.map['#ra-dr-text'].value = 'ANY ETA?';
    await action('Stage reply').onClick();
    expect(bridge.decisivReply).toHaveBeenLastCalledWith({ unit: 'U100', estimateId: EST, srUrl: SR, caseId: CASE, text: 'ANY ETA?',
      recipients: [fakeModal.st.panel.boxes[0].getAttribute('data-dr-id')], caseIdHint: '21409444' });
    await (await openHint('abc')).draft;
    expect(bridge.decisivReplyRoster).toHaveBeenLastCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100', escalate: true });
  });

  it('one ai.ask with the item\'s asks; the template text fills the box with the live roster caseId in REF; nothing is posted', async () => {
    const ask = vi.fn(async () => ({ ok: true, text: JSON.stringify({ lastStatus: 'Waiting on tech', drop: [], note: '' }) }));
    const { draft } = await openFu(ITEM, ask);
    expect(await draft).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][1]).toEqual({ priority: 'high', verify: 'ui-draft' }); // verify tag is inert unless Quick verify is on
    const prompt = ask.mock.calls[0][0];
    expect(prompt).toContain('- CURRENT_STATUS: CURRENT REPAIR STATUS');
    expect(prompt).toContain('- ETR: ETR');
    expect(prompt).toContain('"drop" may only name ask keys from this list: CURRENT_STATUS, ETR');
    expect(prompt).not.toContain('aap.example');   // internal facts never reach the prompt
    expect(text().split('\n')).toEqual([
      'UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE',
      'LAST STATUS: WAITING ON TECH',
      'NEED:', ' 1. CURRENT REPAIR STATUS', ' 2. ETR',
      'REASON: UNIT DOWN \u00B7 DOWNTIME: 4 DAYS',
      'REF: CASE ' + CASE + ' \u00B7 RO 55',
    ]);
    expect(status()).toBe(ra.DECISIV_DRAFT_READY_TEXT);
    expect(bridge.decisivReply).not.toHaveBeenCalled();
  });

  it('drop can only remove the item\'s asks, never add one', async () => {
    const ask = vi.fn(async () => ({ ok: true, text: JSON.stringify({ lastStatus: '', drop: ['ETR', 'PM_DOT', 'PARTS_ETA'], need: ['PARTS_ETA'], note: '' }) }));
    const { draft } = await openFu(ITEM, ask);
    await draft;
    expect(text()).toContain('NEED:\n 1. CURRENT REPAIR STATUS\nREASON');
    expect(text()).not.toMatch(/\bETR\b|PARTS ETA|PM\/DOT/);
    expect(ra.parseFollowUpSlots({ ok: true, text: '{"drop":["ETR","PM_DOT"]}' }, ['ETR'], 'UPDATE_REQUEST').drop).toEqual(['ETR']);
  });

  it('AI failure, unusable JSON or no AI -> the deterministic draft and the review notice', async () => {
    for (const ask of [vi.fn(async () => { throw new Error('down'); }), vi.fn(async () => ({ ok: true, text: 'not json' })), null]) {
      fakeModal.show.mockClear();
      const { draft } = await openFu(ITEM, ask);
      expect(await draft).toBe(true);
      expect(text().split('\n')[1]).toBe('LAST STATUS: REPAIR');
      expect(text()).toContain('REF: CASE ' + CASE + ' \u00B7 RO 55');
      expect(status()).toBe(ra.DECISIV_FOLLOWUP_UNAVAILABLE_TEXT);
      expect(ra.DECISIV_FOLLOWUP_UNAVAILABLE_TEXT).toBe('AI draft unavailable \u2014 deterministic draft inserted; review before staging.');
    }
  });

  it('CONFIRMATION NEEDED ignores the AI lastStatus', async () => {
    const item = Object.assign({}, ITEM, { template: 'CONFIRMATION_NEEDED', asks: [{ key: 'CONFIRM_ETR', text: 'PLEASE CONFIRM ETR' }],
      confirmAsks: [{ field: 'etr', text: 'DECISIV SHOWS ETR 12/01, OUR NOTES SHOW ETR 12/03 (11/27)' }] });
    const ask = vi.fn(async () => ({ ok: true, text: JSON.stringify({ lastStatus: 'Ready for pickup', drop: [], note: '' }) }));
    await (await openFu(item, ask)).draft;
    expect(text()).not.toMatch(/LAST STATUS|READY FOR PICKUP/);
    expect(text()).toContain('DECISIV SHOWS ETR 12/01, OUR NOTES SHOW ETR 12/03 (11/27).');
    expect(ask.mock.calls[0][0]).toContain('Do not state any CONFIRM fact as true');
  });

  it('an invalid followUp is ignored: manual roster payload and the legacy draft', async () => {
    for (const bad of [{ template: 'BOGUS' }, 'x', ['UPDATE_REQUEST'], null]) {
      fakeModal.show.mockClear();
      const ask = vi.fn(async () => ({ ok: true, text: JSON.stringify({ lastStatus: 'In repair', need: ['ETR'], note: '' }) }));
      const { draft } = await openFu(bad, ask);
      await draft;
      expect(bridge.decisivReplyRoster).toHaveBeenCalledWith({ estimateId: EST, srUrl: SR, unit: 'U100' });
      expect(text().split('\n')[0]).toBe('UPDATE REQUEST - UNKNOWN - U100 - UNKNOWN');
    }
    expect(ra.sanitizeFollowUpItem({ template: 'UPDATE_REQUEST', asks: [{ key: 'NOPE', text: 'X' }, { key: 'ETR', text: 'ETR <b>' }] }).asks).toEqual([]);
  });

  it('facts.partNumbers: at most 3 valid ids; a space or 41 chars dropped; a non-array dropped', async () => {
    const item = Object.assign({}, ITEM, { facts: Object.assign({}, ITEM.facts, {
      partNumbers: ['AB-1', 'bad id', 'X'.repeat(41), 'CD_2+3', 'EF.4', 'GH/5'], orderNumbers: 'PO-1' }) });
    const ask = vi.fn(async () => ({ ok: true, text: '{"lastStatus":"","drop":[],"note":""}' }));
    await (await openFu(item, ask)).draft;
    const prompt = ask.mock.calls[0][0];
    expect(prompt).toContain('partNumbers: AB-1, CD_2+3, EF.4');
    expect(prompt).not.toMatch(/GH\/5|bad id|XXXXXXXX|orderNumbers/);
  });
});

describe('reuse of the Split View engine (static)', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  it('Split View and the Decisiv composer both draft through .ai.ask(; no new AI or reply path', () => {
    const ud = read('renderer/src/js/views/unit-detail.js');
    const fnStart = ud.indexOf('function _injectAISplitDraft');
    expect(fnStart).toBeGreaterThan(-1);
    expect(ud.slice(fnStart, fnStart + 8000)).toContain('window.ai.ask(');
    const raSrc = read('renderer/src/js/views/relay-actions.js');
    expect(raSrc).toContain('d.ai.ask(');
    expect(raSrc).not.toMatch(/relayReconcile|ipcRenderer/);
    const pre = read('preload.js');
    const chans = [...pre.matchAll(/'(decisiv:[^']+)'/g)].map((m) => m[1]).sort();
    expect(chans).toEqual(['decisiv:reply', 'decisiv:reply-roster']);
  });
});
