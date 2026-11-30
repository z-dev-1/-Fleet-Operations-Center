// tests/rt-build-ours.test.js — one event per note we posted (§8 rule 9, D29, §10.4; plan item 8).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S, apSchema, insertLedger } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const B = require('../src/repair-timeline/build');
const FL = require('../src/autopilot/fu-ledger');
const OW = require('../src/repair-timeline/owner');

const NOW = Date.parse('2026-11-28T15:00:00Z');
const URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/21503087';
const TEMPLATE = 'Current Case \u2014 FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP\nAmazon POC: AMAZON POC\nLocation: ABE40 @ 1132 N Irving St, Allentown, PA 18109\nUnit ready: YES\nUnit Drive-able: NO\nCompliant: wipers inoperative. Please assign to Gabrielli Truck Sales & Service';
const line = (stamp, who, loc, text) => stamp + ' ' + who + ' (' + loc + '): ' + text;
function row(notes) {
  return {
    equipmentId: '321908', lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair', workRequestId: 'w-321908', created: '2026-11-24T15:44:32.048Z',
    dealerName: 'Gabrielli Truck Sales - Bloomsbury NJ (Volvo)', vendor: 'Volvo (ASIST)', offsiteShopEventUrl: URL, domicileSite: 'ABE40',
    asistNotes: notes.join('\n'), fullConversation: 'Conversation', offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] },
  };
}
const OURS = [
  line('2026-11-27 21:54', 'Amazon Coordinator 0', 'Amazon Middle Mile Cng', 'Case #21503664 \u2014 Thank you'),
  line('2026-11-26 14:21', 'Amazon Coordinator 15', 'Amazon Middle Mile Cng', 'Case #21503664 \u2014 Estimate approved, total authorized [amount]. Proceed with repairs.'),
  line('2026-11-24 15:50', 'Uptime Agent 12', 'Uptime Center', TEMPLATE),
];
function seedThread(r) {
  apSchema.ensureSchema();
  let i = 0;
  for (const l of FL.threadLedgerRows(r, { unit: '321908', now: NOW, episodeKey: 'w-321908:21503087' })) insertLedger(Object.assign({ ledger_id: 'fl_t' + (i++) }, l));
}
const ctx = (extra) => Object.assign({ now: NOW, stores: { notesStore: {} } }, extra || {});
const events = () => { const ep = S.episodesOf('321908')[0]; return S.eventsOfEpisode('321908', ep.episodeId); };
const count = (k) => events().filter((e) => e.kind === k).length;

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('ours'); });

describe('§8 rule 9', () => {
  it('"Thank you", an approval and the FAS tow template (+ their keys_json [] thread rows) -> one tow_requested, one estimate_approved, one our_note, no followup_sent', () => {
    const r = row(OURS);
    seedThread(r);
    const rows = S.ledgerRows('321908', 0);
    // fu-ledger writes a sent / asks row with keys_json '[]' for each Amazon-side note (the Uptime-posted template is tagged by location).
    expect(rows.length).toBe(2);
    expect(rows.every((x) => x.status === 'sent' && x.what === 'asks' && x.keys_json === '[]')).toBe(true);
    B.buildUnit(r, ctx());
    expect([count('tow_requested'), count('estimate_approved'), count('our_note'), count('followup_sent')]).toEqual([1, 1, 1, 0]);
  });
  it('an Amazon note with an actual ask ("can we get an etr?") -> one followup_sent and no our_note', () => {
    const r = row([line('2026-11-27 21:40', 'Amazon Coordinator 0', 'Amazon Middle Mile Cng', 'Case #21503664 \u2014 can we get an etr?')]);
    seedThread(r);
    B.buildUnit(r, ctx());
    expect([count('followup_sent'), count('our_note')]).toEqual([1, 0]);
    expect(events().find((e) => e.kind === 'followup_sent').headline).toBe('Follow-up sent \u00b7 asked for ETR');
  });
  it('a write_gate send with no thread note -> one fl: followup_sent; when the note appears the next build adds a confirmation, not a second event', () => {
    apSchema.ensureSchema();
    const gateAt = Date.parse('2026-11-28T14:00:20Z');
    insertLedger({ ledger_id: 'fl_gate1', unit_id: '321908', episode_key: 'k', channel: 'decisiv', what: 'asks', fp: 'f', keys_json: '["REVISED_ETR"]', facts_json: null,
      status: 'sent', source: 'write_gate', source_ref: 'rw_1', at: gateAt, updated_at: gateAt });
    B.buildUnit(row([]), ctx());
    let fu = events().filter((e) => e.kind === 'followup_sent');
    expect(fu.length).toBe(1);
    expect(fu[0]).toMatchObject({ source: 'ledger', sourceRef: 'fl:fl_gate1', headline: 'Follow-up sent \u00b7 asked for revised ETR' });
    expect(fu[0].evidence.confirmations).toEqual([]);
    const withNote = row([line('2026-11-28 14:00', 'Amazon Coordinator 0', 'Amazon Middle Mile Cng', 'Case #21503664 \u2014 UPDATE REQUEST \u2014 NEED: REVISED ETR')]);
    B.buildUnit(withNote, ctx());
    fu = events().filter((e) => e.kind === 'followup_sent');
    expect(fu.length).toBe(1);
    expect(fu[0].evidence.confirmations.map((c) => c.source)).toEqual(['decisiv']);
    expect(events().filter((e) => e.kind === 'our_note').length).toBe(0);
  });
  it('Last by us is the newest of those single events', () => {
    const r = row(OURS);
    seedThread(r);
    B.buildUnit(r, ctx());
    const st = S.getUnitState('321908').status;
    expect(st.lastOurs).toMatchObject({ kind: 'our_note', channel: 'Decisiv' });
    expect(st.lines.lastOurs).toBe('Last by us: Note sent to dealer (Decisiv) 11/27 (Decisiv)');
    expect(OW.lastOurs(events()).kind).toBe('our_note');
  });
});
