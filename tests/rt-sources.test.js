// tests/rt-sources.test.js — source adapters (design §7.1, §8 rules 4-9, D28, MF-1, §28.5; plan item 7).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import * as tow from './fixtures/repair-timeline/u320170-towassigned.js';
const require = createRequire(import.meta.url);
const SRC = require('../src/repair-timeline/sources');

const NOW = Date.parse('2026-11-30T01:30:00Z');
const EP = { episodeId: 'U1:202611200000', openedAt: Date.parse('2026-11-20T00:00:00Z') };
const DEALER = 'M & K Truck Centers - Dunmore, PA (Volvo)';
const note = (stamp, who, loc, text) => stamp + ' ' + who + ' (' + loc + '): ' + text;
function baseRow(over) {
  return Object.assign({ equipmentId: 'U1', lifecycleState: 'Unavailable', created: '2026-11-20T00:00:00Z', workRequestId: 'w1', dealerName: DEALER,
    vendor: 'Volvo (ASIST)', asistNotes: '', fullConversation: '', offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] } }, over || {});
}
const collect = (row, extra) => SRC.collect(Object.assign({ row, unitId: row.equipmentId, episode: EP, now: NOW, ledger: [], commitments: [] }, extra || {}));
const kinds = (r) => r.candidates.map((c) => c.kind);

describe('shortParty (§28.5)', () => {
  it('short names for event lines; the full name is untouched elsewhere', () => {
    expect(SRC.shortParty(DEALER)).toBe('M&K Dunmore');
    expect(SRC.shortParty('Gabrielli Truck Sales - Bloomsbury NJ (Volvo)')).toBe('Gabrielli Bloomsbury');
    expect(SRC.shortParty('Volvo (ASIST)')).toBe('Volvo');
    expect(SRC.shortParty('')).toBe('');
  });
});

describe('Relay authors', () => {
  it('a Relay comment by an unknown-side author (mixed-case display name) is an Outside party reply, Reported, owner unchanged (D28)', () => {
    const row = baseRow({ fullConversation: 'Conversation\n11/25 - Penske Parts Desk: Part shipped today, tracking to follow.' });
    const r = collect(row);
    const c = r.candidates.find((x) => x.kind === 'dealer_replied');
    expect(c).toMatchObject({ source: 'relay', verification: 'Reported', owner: '', actorSide: 'theirs', atPrecision: 'date' });
    expect(c.slots.party).toBe('Outside party');
    expect(c.evidence.reply).toBe(true);
  });
  it('a vendor comment with a question opens an answer item (owner Amazon); our routine comments are a relay_update_posted span', () => {
    const row = baseRow({ fullConversation: 'Conversation\n11/25 - KWNE: Can you approve the added labor?\n11/26 - fasuser1: Unit remains at dealer awaiting parts.' });
    const r = collect(row);
    const q = r.candidates.find((x) => x.kind === 'dealer_replied');
    expect(q.owner).toBe('amazon');
    expect(q.evidence.question.channel).toBe('relay');
    expect(kinds(r)).toContain('relay_update_posted');
    expect(r.oursByChannel.relay.length).toBe(1);
  });
});

describe('Decisiv notes', () => {
  it('MF-1: an Uptime-located note is party Uptime Center, not the dealer', () => {
    const r = collect(tow.row(), { episode: { episodeId: 'x', openedAt: Date.parse('2026-11-26T15:45:50Z') } });
    const c = r.candidates.find((x) => x.kind === 'dealer_replied' && /towing/i.test(x.evidence.text || ''));
    expect(c).toBeTruthy();
    expect(c.slots.party).toBe('Uptime Center');
  });
  it('§8 rule 9: the tow template (even reposted by Uptime) is one tow_requested of ours, owner Uptime Center (tow assignment)', () => {
    const r = collect(u320170.row(), { episode: { episodeId: 'x', openedAt: Date.parse('2026-11-26T15:45:50Z') } });
    const t = r.candidates.filter((x) => x.kind === 'tow_requested');
    expect(t.length).toBe(1);
    expect(t[0]).toMatchObject({ actorSide: 'ours', owner: 'oem_uptime', verification: 'Completed action' });
    expect(t[0].slots).toMatchObject({ yard: 'ABE40', notDrivable: true, ownerSub: 'tow assignment' });
    expect(r.candidates.some((x) => x.kind === 'tow_in_progress')).toBe(true);
    expect(r.towPending.pending).toBe(true);
  });
  it('one event per Amazon note: an ask is followup_sent, a thank-you is our_note; an Uptime repost of our note is dropped', () => {
    const row = baseRow({ asistNotes: [
      note('2026-11-28 19:30', 'Uptime Agent 1', 'Originator: Uptime Center', 'Current Case \u2014 customer response\n\nPlease provide update on current status of repairs.'),
      note('2026-11-28 19:20', 'Amazon Coordinator 1', 'Amazon Bos3', 'Current Case \u2014 Please provide update on current status of repairs.'),
      note('2026-11-27 12:00', 'Amazon Coordinator 1', 'Amazon Bos3', 'Current Case \u2014 Thank you'),
    ].join('\n') });
    const r = collect(row);
    expect(kinds(r).sort()).toEqual(['followup_sent', 'our_note', 'wr_opened']);
    expect(r.candidates.find((x) => x.kind === 'followup_sent').slots.asks).toEqual(['CURRENT_STATUS']);
  });
  it('a reply that only confirms the backorder folds into the span (no dealer_replied); a fact with no parsed note is a clip event', () => {
    const at = '2026-11-25T15:00:00.000Z';
    const row = baseRow({
      asistNotes: note('2026-11-25 15:00', 'Dealer Advisor 2', DEALER, 'Current Case \u2014 Part still on backorder'),
      offsiteFacts: { facts: [
        { id: 'f1', kind: 'partStatus', value: 'backorder', at, author: 'Dealer Advisor 2', side: 'dealer', snippet: 'Part still on backorder' },
        { id: 'f2', kind: 'etcMention', etcKind: 'repairCompletion', value: '2026-11-27', at: '2026-11-21T14:00:00.000Z', author: 'Dealer Advisor 2', side: 'dealer', snippet: 'ETR 11/27' },
      ], events: [] },
    });
    const r = collect(row);
    expect(kinds(r)).toContain('parts_backorder');
    expect(kinds(r)).not.toContain('dealer_replied');
    const df = r.candidates.find((x) => x.kind === 'etr_provided');
    expect(df.sourceRef).toMatch(/^df:[0-9a-f]{12}/);
    expect(df).toMatchObject({ contextMethod: 'clip', chain: 'etr', value: '2026-11-27' });
  });
  it('stage history: flaps under 60 minutes are dropped; Approval without "approved" owes Amazon', () => {
    const row = baseRow({ offsiteStageHistory: [
      { stage: 'repair', status: 'Waiting', at: '2026-11-21T09:00:00-05:00' },
      { stage: 'repair', status: 'Hold (parts)', at: '2026-11-24T08:53:43-05:00' },
      { stage: 'repair', status: 'Waiting', at: '2026-11-24T09:02:34-05:00' },
      { stage: 'approval', status: 'Hold (auth)', at: '2026-11-25T12:53:47-05:00' },
    ] });
    const st = collect(row).candidates.filter((x) => x.kind === 'stage_changed');
    expect(st.map((x) => x.slots.detail)).toEqual(['Waiting', 'Waiting', 'Hold (auth)']);
    expect(st[2].owner).toBe('amazon');
    expect(st.every((x) => x.verification === 'Confirmed')).toBe(true);
  });
  it('no author names are kept: authorKey / norm are hashes or normalized text, evidence has no author field', () => {
    const r = collect(u320170.row(), { episode: { episodeId: 'x', openedAt: Date.parse('2026-11-26T15:45:50Z') } });
    for (const c of r.candidates) {
      expect(JSON.stringify(c.evidence)).not.toMatch(/Uptime Agent|Amazon Coordinator|fasuser/);
      expect(JSON.stringify(c.slots)).not.toMatch(/Uptime Agent|Amazon Coordinator|fasuser/);
    }
  });
});

describe('completion claims', () => {
  it('320170: the AAP internal "repaired" Relay comment is a claim (claimSource relay); the tow template is not', () => {
    const r = collect(u320170.row(), { episode: { episodeId: 'x', openedAt: Date.parse('2026-11-26T15:45:50Z') } });
    expect(r.claims.length).toBe(1);
    expect(r.claims[0]).toMatchObject({ source: 'relay', claimSource: 'relay', side: 'amazon', precision: 'minute' });
    expect(new Date(r.claims[0].at).toISOString().slice(0, 16)).toBe('2026-11-27T21:08');
  });
  it('our asks and "once repaired" wording are not claims', () => {
    const row = baseRow({ fullConversation: 'Conversation\n11/25 - fasuser1: Please confirm whether repairs are complete.\n11/26 - fasuser2: Do not set up a return tow once unit is repaired.' });
    expect(collect(row).claims).toEqual([]);
  });
});
