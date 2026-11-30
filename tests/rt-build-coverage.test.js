// tests/rt-build-coverage.test.js — history before the stored page-1 notes (design §7.1, §13 step 5, §21; plan item 8).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const B = require('../src/repair-timeline/build');

const H = 3600e3;
const D = 24 * H;
const OPEN = Date.parse('2026-09-23T18:04:31Z');
const NOW = Date.parse('2026-11-30T01:30:00Z');
const DEALER = 'M & K Truck Centers - Dunmore, PA (Volvo)';
function row(over) {
  return Object.assign({
    equipmentId: '39582', lifecycleState: 'Unavailable', workRequestId: 'w1', created: new Date(OPEN).toISOString(), dealerName: DEALER, vendor: 'Volvo (ASIST)',
    offsiteShopEventUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/20945735',
    asistNotes: '2026-11-29 20:43 Amazon Coordinator 12 (Amazon Bos3): Current Case \u2014 Please provide update on current status of repairs.',
    fullConversation: 'Conversation', relayFacts: { facts: [], events: [] }, offsiteFacts: { facts: [], events: [] },
  }, over || {});
}
const ctx = (extra) => Object.assign({ now: NOW, stores: { notesStore: {} } }, extra || {});
const events = () => { const ep = S.episodesOf('39582')[0]; return S.eventsOfEpisode('39582', ep.episodeId); };

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('cov'); });

describe('coverage', () => {
  it('a fact whose note is not in asistNotes becomes a clip event at the fact time', () => {
    const factAt = '2026-09-28T10:20:00.000Z';
    const r = row({ offsiteFacts: { facts: [{ id: 'f1', kind: 'etcMention', etcKind: 'partsArrival', value: '2026-10-11', at: factAt, author: 'Dealer Advisor 3', side: 'dealer',
      snippet: 'PART # 85152780 IT WAS ORDERED VOR DUE IN ON OCT 11' }], events: [] } });
    B.buildUnit(r, ctx());
    const e = events().find((x) => x.kind === 'parts_eta');
    expect(e).toMatchObject({ at: Date.parse(factAt), contextMethod: 'clip', headline: 'Parts ETA 10/11' });
    expect(e.sourceRef).toMatch(/^df:/);
    expect(e.context).toMatch(/85152780/);
  });
  it('with ctx.rawNotes holding 120 notes the build reaches the oldest note; a later build without rawNotes keeps them', () => {
    const raw = [];
    for (let i = 0; i < 120; i++) {
      const at = OPEN + D + i * 12 * H;
      raw.push({ id: 1000 + i, created_at: new Date(at).toISOString(), from: { name: 'Dealer Advisor 2', location: DEALER }, body: 'Status note number ' + i + ' still in progress' });
    }
    raw.push({ id: 9999, created_at: new Date(OPEN + 2 * D).toISOString(), system_generated: true, body: 'Follow-Up Time has been set out an hour' });
    B.buildUnit(row(), ctx({ rawNotes: { '39582': raw } }));
    const replies = events().filter((e) => e.kind === 'dealer_replied');
    expect(replies.length).toBe(120);
    const oldest = Math.min(...replies.map((e) => e.at));
    expect(oldest).toBe(Math.floor((OPEN + D) / 60e3) * 60e3);   // note stamps are minute precision
    expect(replies.find((e) => e.at === oldest).evidence.text).toMatch(/Status note number 0 still in progress/);
    const rev = S.getUnitState('39582').rev;
    B.buildUnit(row(), ctx({ force: true }));
    expect(events().filter((e) => e.kind === 'dealer_replied').length).toBe(120);
    expect(S.getUnitState('39582').rev).toBeGreaterThanOrEqual(rev);
  });
  it('review #1: meaningful Decisiv system notes from the raw activity log become system_status events; noise is dropped', () => {
    const at = (h) => new Date(OPEN + 2 * D + h * H).toISOString();
    const sys = (id, h, subject, message, extra) => Object.assign({ id, created_at: at(h), from: { name: 'System', location: DEALER }, subject, message, system_generated: true }, extra || {});
    const raw = [
      sys(1, 1, 'Approval', 'Approval Requested for the estimate version 2'),
      sys(2, 2, 'Approval', 'Est Approved $5,292.31', { context: 'estimate_approved', version: 2 }),
      sys(3, 3, '', 'Case status set to Checked In'),
      sys(4, 4, '', 'Repair status set to Hold (parts)'),
      sys(5, 5, '', 'Asset is Ready'),
      sys(6, 6, '', 'Follow-Up Time has been set out an hour'),
      sys(7, 7, '', 'Case viewed by Dealer Advisor 2'),
      sys(8, 8, '', 'Case assigned to Dealer Advisor 2'),
      sys(9, 9, 'Attachment', 'photo.jpg attached'),
      sys(10, 10, '', 'One-click Connect Number: 555-0100'),
      sys(11, 11, '', 'VRE override applied'),
      sys(12, 12, '', 'https://volvopg.asist.decisiv.net/fleet/estimates/20945735'),
      sys(13, 13, 'Estimate', 'Estimate version 2 rejected', { context: 'estimate_rejected', version: 2 }),
    ];
    B.buildUnit(row(), ctx({ rawNotes: { '39582': raw } }));
    const ss = events().filter((e) => e.kind === 'system_status').sort((a, b) => a.at - b.at);
    expect(ss.map((e) => e.headline)).toEqual([
      'Estimate V2 submitted for approval', 'Estimate V2 approved', 'Case status set to Checked In', 'Repair status set to Hold (parts)', 'Asset ready', 'Estimate V2 returned',
    ]);
    expect(ss.every((e) => e.source === 'decisiv' && e.verification === 'Confirmed' && e.actorSide === 'system')).toBe(true);
    expect(ss.map((e) => e.headline).join(' ')).not.toMatch(/\$/);
    expect(ss[0].owner).toBe('amazon');
    // A system "status set to" the API stage history already shows within the hour is not a second event.
    freshDb('cov-sys');
    const stAt = OPEN + 2 * D + 4 * H;
    B.buildUnit(row({ offsiteStageHistory: [{ stage: 'repair', status: 'Hold (parts)', at: new Date(stAt + 10 * 60e3).toISOString() }] }), ctx({ rawNotes: { '39582': [raw[3]] } }));
    expect(events().filter((e) => e.kind === 'system_status')).toEqual([]);
    expect(events().filter((e) => e.kind === 'stage_changed').length).toBe(1);
    // Stored system_status events stay when a later build has no raw notes.
    freshDb('cov-sys2');
    B.buildUnit(row(), ctx({ rawNotes: { '39582': raw } }));
    B.buildUnit(row(), ctx({ force: true }));
    expect(events().filter((e) => e.kind === 'system_status').length).toBe(6);
  });
  it('review #2: a WO status change between two builds of the episode emits one wo_status event at the observed time', () => {
    B.buildUnit(row({ serviceState: 'Scheduled', subState: 'Created' }), ctx());
    expect(events().filter((e) => e.kind === 'wo_status')).toEqual([]);
    const t2 = NOW + 2 * H;
    B.buildUnit(row({ serviceState: 'In Progress', subState: 'Started' }), ctx({ now: t2 }));
    const wo = events().filter((e) => e.kind === 'wo_status');
    expect(wo.length).toBe(1);
    expect(wo[0]).toMatchObject({ at: t2, source: 'aap', verification: 'Confirmed', headline: 'Work order Scheduled (Created) \u2192 In Progress (Started)' });
    B.buildUnit(row({ serviceState: 'In Progress', subState: 'Started' }), ctx({ now: t2 + H, force: true }));
    expect(events().filter((e) => e.kind === 'wo_status').length).toBe(1);
    expect(S.getUnitState('39582').status.lastWo).toBe('In Progress|Started');
  });
});
