// tests/rt-owner.test.js — Waiting on / We owe / Last by us (design §10, D25, tow owner rule, MF-1; plan item 6).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const OW = require('../src/repair-timeline/owner');

const H = 3600e3;
const D = 24 * H;
const T0 = Date.parse('2026-11-26T16:02:00Z');
const NOW = Date.parse('2026-11-30T01:30:00Z');
const names = { dealer: 'M&K Dunmore', vendor: 'Volvo' };
const e = (kind, at, owner, extra) => Object.assign({ kind, at, sortAt: at, owner, actorSide: 'theirs', hidden: 0, evidence: {}, slots: {}, sourceRef: kind + at, headline: kind }, extra || {});

describe('Waiting on', () => {
  it('320170: only blocking items set Amazon; "correct AAP status" stays housekeeping', () => {
    const evs = [
      e('wr_opened', T0 - 16 * 60e3, 'dealer', { actorSide: 'ours' }),
      e('tow_requested', T0, 'oem_uptime', { actorSide: 'ours', slots: { ownerSub: 'tow assignment' } }),
      e('tow_in_progress', T0 + 14 * 60e3, 'oem_uptime', { slots: { ownerSub: 'tow assignment' } }),
      e('relay_update_posted', T0 + D, '', { actorSide: 'ours' }),
      e('completion_conflict', T0 + 29 * H, '', { evidence: { claimSource: 'relay' } }),
    ];
    const owe = OW.weOwe(evs, { now: NOW, isDown: true, oursByChannel: {} });
    expect(owe.open.map((o) => o.text)).toEqual(['correct AAP status']);
    expect(owe.open[0].blocking).toBe(false);
    const w = OW.waitingOn(evs, owe.open, names);
    expect(w).toEqual({ owner: 'oem_uptime', label: 'Uptime Center (tow assignment)', since: T0 });
  });
  it('a blocking item (dealer question) sets Amazon since the question', () => {
    const evs = [e('dealer_replied', T0, 'amazon', { evidence: { question: { text: 'Please approve the estimate', channel: 'decisiv' } } }), e('stage_changed', T0 - D, 'dealer')];
    const owe = OW.weOwe(evs, { now: NOW, oursByChannel: { decisiv: [T0 - H] } });
    expect(owe.open[0]).toMatchObject({ key: 'answer', blocking: true, text: 'answer to "Please approve the estimate"' });
    expect(OW.waitingOn(evs, owe.open, names)).toMatchObject({ owner: 'amazon', label: 'Amazon', since: T0 });
  });
  it('since = earliest event of the unbroken run of the newest owner; wo_status / relay posts / blips do not set owner', () => {
    const evs = [e('parts_eta', T0, 'parts_supplier'), e('parts_arrived', T0 + D, 'dealer'), e('dealer_replied', T0 + 2 * D, 'dealer'),
      e('wo_status', T0 + 3 * D, 'amazon'), e('lifecycle_blip', T0 + 3 * D, 'amazon'), e('relay_update_posted', T0 + 4 * D, 'amazon')];
    expect(OW.waitingOn(evs, [], names)).toEqual({ owner: 'dealer', label: 'M&K Dunmore', since: T0 + D });
  });
});

describe('We owe open / close', () => {
  it('a dealer question is not closed by our Relay status log and is closed by our Decisiv note on the same case', () => {
    const q = e('dealer_replied', T0, 'amazon', { evidence: { question: { text: 'How would you like us to proceed?', channel: 'decisiv' } } });
    let owe = OW.weOwe([q], { now: NOW, oursByChannel: { relay: [T0 + H], decisiv: [] } });
    expect(owe.open.length).toBe(1);
    owe = OW.weOwe([q], { now: NOW, oursByChannel: { relay: [T0 + H], decisiv: [T0 + 2 * H] } });
    expect(owe.open).toEqual([]);
    expect(owe.answered).toEqual([{ askedAt: T0, at: T0 + 2 * H, channel: 'decisiv', ref: q.sourceRef }]);
  });
  it('a Relay vendor question closes only by our Relay comment', () => {
    const q = e('dealer_replied', T0, 'amazon', { evidence: { question: { text: 'Need PO?', channel: 'relay' } } });
    expect(OW.weOwe([q], { now: NOW, oursByChannel: { decisiv: [T0 + H] } }).open.length).toBe(1);
    expect(OW.weOwe([q], { now: NOW, oursByChannel: { relay: [T0 + H] } }).open.length).toBe(0);
  });
  it('estimate approval opens on a submitted estimate (or an Approval stage) and closes on estimate_approved', () => {
    const sub = e('estimate_submitted', T0, 'amazon');
    expect(OW.weOwe([sub], { now: NOW }).open[0]).toMatchObject({ key: 'approval', blocking: true, text: 'estimate approval (requested 11/26)' });
    expect(OW.weOwe([sub, e('estimate_approved', T0 + D, 'dealer', { actorSide: 'ours' })], { now: NOW }).open).toEqual([]);
    expect(OW.weOwe([], { now: NOW, approval: { since: T0 } }).open[0].key).toBe('approval');
  });
  it('correct AAP status closes on a later credible completion, a correction comment, or a hide', () => {
    const cc = e('completion_conflict', T0, '', { evidence: { claimSource: 'relay' } });
    expect(OW.weOwe([cc], { now: NOW }).open.length).toBe(1);
    expect(OW.weOwe([cc, e('repair_complete', T0 + D, 'amazon')], { now: NOW }).open.length).toBe(0);
    expect(OW.weOwe([cc], { now: NOW, correctionAt: T0 + H }).open.length).toBe(0);
    expect(OW.weOwe([Object.assign({}, cc, { hidden: 1 })], { now: NOW }).open.length).toBe(0);
    expect(OW.weOwe([e('completion_conflict', T0, '', { evidence: { claimSource: 'decisiv' } })], { now: NOW }).open.length).toBe(0);
  });
  it('verify and flip opens for a credible completion with the unit back at the yard and still Unavailable', () => {
    const rc = e('repair_complete', T0, 'amazon');
    const owe = OW.weOwe([rc], { now: NOW, isDown: true, row: { rtLocation: { cls: 'AT_YARD' } } });
    expect(owe.open[0]).toMatchObject({ key: 'flip', blocking: true, text: 'verify and flip to Active in AAP' });
    expect(OW.weOwe([rc], { now: NOW, isDown: false, row: { rtLocation: { cls: 'AT_YARD' } } }).open).toEqual([]);
  });
  it('canonical decisionRequired opens an answer item', () => {
    expect(OW.weOwe([], { now: NOW, canonical: { decisionRequired: true, decisionQuestion: 'Approve the tow?', at: T0 } }).open[0].text).toBe('answer to "Approve the tow?"');
  });
});

describe('labels and Last by us', () => {
  it('party labels are organisations or roles; Uptime keeps its sub-label', () => {
    expect(OW.ownerLabel('oem_uptime', { slots: { ownerSub: 'tow assignment' } }, names)).toBe('Uptime Center (tow assignment)');
    expect(OW.ownerLabel('tow', { slots: {} }, names)).toBe('Tow provider');
    expect(OW.ownerLabel('tow', { slots: { towCo: 'Mechanics Plus' } }, names)).toBe('Mechanics Plus');
    expect(OW.ownerLabel('amazon', {}, names)).toBe('Amazon');
    expect(OW.ownerLabel('dealer', {}, {})).toBe('Dealer');
  });
  it('Last by us is the newest ours event with its channel', () => {
    const evs = [e('followup_sent', T0, 'dealer', { actorSide: 'ours', source: 'decisiv', headline: 'Follow-up sent \u00b7 asked for ETR', evidence: { channel: 'decisiv' } }),
      e('call_attempt', T0 - D, 'dealer', { actorSide: 'ours', source: 'relay' }), e('dealer_replied', T0 + D, 'dealer')];
    expect(OW.lastOurs(evs)).toEqual({ headline: 'Follow-up sent \u00b7 asked for ETR', at: T0, channel: 'Decisiv', kind: 'followup_sent' });
  });
});
