// tests/autopilot-out-of-scope.test.js — FEAT-6 item 9: the pure 1P out-of-scope detector
// (src/autopilot/out-of-scope.js) and the evaluate() gate (src/autopilot/offsite-followup.js). Fixture shapes
// from livecheck 5b (COX comment internal:false, bearpaul AFP Dealer Referral + Repair Complete: No, isRepairComplete
// false, VOLVO successor d2b97974). Pure: no I/O, no clock. Synthetic ids where not from the capture.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const OOS = require('../src/autopilot/out-of-scope');
const OF = require('../src/autopilot/offsite-followup');

const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const NOW = at(30, 21);   // 11/30 after the VOLVO WR was created (20:11Z)
const COX_TEXT = 'RO#892713265 CAUSE DIAGNOSTIC. DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED WITH DIAGNOSTICS. UNIT NEEDS TO BE TOWED TO A DEALERSHIP FOR FURTHER REPAIR';

// A COX (1P) primary WR with its external vendor comment and the two bearpaul internal flags (5b shape).
function coxRow(extra) {
  return Object.assign({
    equipmentId: '324040', workRequestId: '3175f2e7', vendor: 'COX', vendorCode: 'COX', vendorIntegrationType: 'Direct',
    level1: 'Engine', wrCreatedAt: iso(at(30, 14, 47)), serviceState: 'Completed', completed: iso(at(30, 17, 1)), isRepairComplete: false,
    serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/3175f2e7', domicileSite: 'MIMY01', created: iso(at(28, 8)), lifecycleState: 'Unavailable',
  }, extra || {});
}
// relayMessages shape: { at, side, text, internal, phase? }.
const coxMsgs = () => [
  { at: at(30, 17, 1), side: 'vendor', author: 'COX', text: COX_TEXT, internal: false },
  { at: at(30, 17, 21), side: 'amazon', author: 'bearpaul', text: 'Slack workflow AFP Dealer Referral executed successfully for this work request.', internal: true },
  { at: at(30, 17, 22), side: 'amazon', author: 'bearpaul', text: 'Repair verification results:\n1) Repair Complete: No\n2) Asset Reactivation Attempted: Not Eligible', internal: true },
];
// A retired COX journey member carrying the digest (the comment arrived after the WR completed).
const coxMember = (over) => Object.assign({
  wrId: '3175f2e7', vendor: 'COX', kind: '1P', role: 'context', status: 'Completed', completedAt: iso(at(30, 17, 1)),
  wrCreatedAt: iso(at(30, 14, 47)), retiredAt: at(30, 18), isRepairComplete: false,
  digest: { vendorComment: { at: at(30, 17, 1), author: 'COX', text: COX_TEXT }, flags: ['AFP_DEALER_REFERRAL', 'REPAIR_COMPLETE_NO', 'REACTIVATION_NOT_ELIGIBLE'] },
}, over || {});
const volvoMember = () => ({ wrId: 'd2b97974', vendor: 'VOLVO', kind: 'dealer', role: 'tracked', status: 'Scheduled', wrCreatedAt: iso(at(30, 20, 11)), retiredAt: null });

describe('outOfScopeOf (pure)', () => {
  it('hits on the open COX WR: the vendor comment and the internal flags', () => {
    const r = OOS.outOfScopeOf({ row: coxRow(), relayMsgs: coxMsgs() });
    expect(r.hit).toBe(true);
    expect(r.wrId).toBe('3175f2e7');
    expect(r.vendor).toBe('COX');
    expect(r.signals).toContain('vendor_out_of_scope');
    expect(r.signals).toEqual(expect.arrayContaining(['afp_dealer_referral', 'repair_complete_no', 'reactivation_not_eligible']));
    expect(r.quote).toMatch(/CAN NOT PROCEED|TOWED TO A DEALERSHIP/);
    expect(r.suppress).toBe(true);
    expect(r.dealerSuccessor).toBe(null);
  });

  it('hits on a retired COX journey member with no successor; the digest holds the comment that arrived after close', () => {
    const r = OOS.outOfScopeOf({ row: coxRow({ workRequestId: '', vendor: '', vendorCode: '' }), relayMsgs: [], journey: { id: 'J1', members: [coxMember()] } });
    expect(r.hit).toBe(true);
    expect(r.wrId).toBe('3175f2e7');
    expect(r.quote).toMatch(/TOWED TO A DEALERSHIP/);
    expect(r.dealerSuccessor).toBe(null);
  });

  it('a VOLVO dealer successor created after the COX WR is reported', () => {
    const r = OOS.outOfScopeOf({ row: coxRow(), relayMsgs: coxMsgs(), journey: { id: 'J1', members: [coxMember(), volvoMember()] } });
    expect(r.hit).toBe(true);
    expect(r.dealerSuccessor).toBe('d2b97974');
  });

  it('a non-1P WR never hits; isRepairComplete false alone (no AFP) does not hit; a "tow to dealer" Internal Only note alone does not hit', () => {
    expect(OOS.outOfScopeOf({ row: coxRow({ vendor: 'VOLVO', vendorCode: 'VOLVO', vendorIntegrationType: 'None' }), relayMsgs: coxMsgs() }).hit).toBe(false);
    const noAfp = OOS.outOfScopeOf({ row: coxRow(), relayMsgs: [{ at: at(30, 17, 22), side: 'amazon', author: 'x', text: 'Repair Complete: No / Not Eligible', internal: true }] });
    // Repair Complete: No + Not Eligible without a vendor signal or AFP is not a hit on its own.
    expect(noAfp.hit).toBe(false);
    const towOnly = OOS.outOfScopeOf({ row: coxRow({ isRepairComplete: null, completed: '', serviceState: 'In Progress' }),
      relayMsgs: [{ at: at(30, 17), side: 'amazon', author: 'x', text: 'please tow to dealer', internal: true }] });
    expect(towOnly.hit).toBe(false);
  });

  it('a vendor signal inside an Internal Only comment is ignored (external vendor message only)', () => {
    const r = OOS.outOfScopeOf({ row: coxRow({ isRepairComplete: null, completed: '', serviceState: 'In Progress' }),
      relayMsgs: [{ at: at(30, 17), side: 'vendor', author: 'COX', text: COX_TEXT, internal: true }] });
    expect(r.hit).toBe(false);
  });

  it('dealerSuccessorOf ignores a cancelled dealer WR and one created before the 1P WR', () => {
    const since = at(30, 14, 47);
    expect(OOS.dealerSuccessorOf({ row: {}, journey: { members: [{ wrId: 'v1', kind: 'dealer', status: 'Cancelled', wrCreatedAt: iso(at(30, 20)) }] }, sinceMs: since })).toBe(null);
    expect(OOS.dealerSuccessorOf({ row: {}, journey: { members: [{ wrId: 'v2', kind: 'dealer', status: 'Scheduled', wrCreatedAt: iso(at(29, 10)) }] }, sinceMs: since })).toBe(null);
    expect(OOS.dealerSuccessorOf({ row: {}, journey: { members: [volvoMember()] }, sinceMs: since })).toBe('d2b97974');
  });
});

// evaluate() input wrapper: a down COX row with its Relay conversation + events.
function convRow(extra) {
  const md = (ms) => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate(); };
  const list = [
    [at(30, 17, 1), 'COX', COX_TEXT, 'vendor', false],
    [at(30, 17, 21), 'bearpaul', 'Slack workflow AFP Dealer Referral executed successfully for this work request.', 'amazon', true],
    [at(30, 17, 22), 'bearpaul', 'Repair verification results:\n1) Repair Complete: No\n2) Asset Reactivation Attempted: Not Eligible', 'amazon', true],
  ];
  return coxRow(Object.assign({
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Cox Fleet Services',
    fullConversation: list.map(([ms, who, text]) => md(ms) + ' - ' + who + ': ' + text.replace(/\n/g, ' ')).join('\n'),
    relayFacts: { facts: [], events: list.map(([ms, who, , side, internal]) => ({ at: iso(ms), author: who, side, role: null, internal, via: 'comment' })) },
    offsiteFacts: { facts: [], events: [] },
  }, extra || {}));
}
const input = (row, o) => Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [],
  caseReasons: [], aiVendorFollowUp: false, now: NOW, cfg: {} }, o || {});
const ev = (row, o) => OF.evaluate(input(row, o));
const acts = (e) => e.items.map((i) => i.action);

describe('evaluate: mcsBuddyEscalation (item 9)', () => {
  it('an open 1P out-of-scope WR with no dealer successor -> stage mcsBuddyEscalation, gate OUT_OF_SCOPE_1P, nothing else', () => {
    const e = ev(convRow());
    expect(e.gate).toBe('OUT_OF_SCOPE_1P');
    expect(acts(e)).toEqual(['mcsBuddyEscalation']);
    const it = e.items[0];
    expect(it).toMatchObject({ template: 'MCS_OUT_OF_SCOPE', escalate: false });
    expect(it.ref).toMatchObject({ refMode: 'internal', wrId: '3175f2e7' });
    expect(it.facts).toMatchObject({ unit: '324040', vendor: 'COX', wrId: '3175f2e7' });
    expect(it.facts.signals).toEqual(expect.arrayContaining(['vendor_out_of_scope', 'afp_dealer_referral']));
    expect(it.facts.serviceUrl).toBe('https://aap-na.corp.amazon.com/v2/service/3175f2e7');
    expect(it.fingerprint).toBe(require('../src/autopilot/fu-ledger').sha1(OF.journeyKeyOf(convRow()) + '|oos|3175f2e7'));
  });

  it('a dealer successor in the journey (user decision 9.2) -> no mcsBuddyEscalation; vendor asks still suppressed', () => {
    const row = convRow({ journey: { id: 'J:324040', members: [coxMember(), volvoMember()] } });
    const e = ev(row);
    expect(acts(e)).not.toContain('mcsBuddyEscalation');
    expect(e.gate).toBe('OUT_OF_SCOPE_1P');
    expect(e.decision).toBe('watch');
    expect(e.gateDetail).toBe('dealer_successor');
  });

  it('a retired 1P member with no dealer successor -> stage on the closed WR (fires once per 1P WR)', () => {
    const row = convRow({ workRequestId: '', vendor: 'VOLVO', vendorCode: 'VOLVO', vendorIntegrationType: 'None',
      journey: { id: 'J:324040', members: [coxMember()] }, fullConversation: '', relayFacts: { facts: [], events: [] } });
    const e = ev(row);
    expect(acts(e)).toContain('mcsBuddyEscalation');
    expect(e.items.find((i) => i.action === 'mcsBuddyEscalation').ref.wrId).toBe('3175f2e7');
  });

  it('the retired member carries its vendor work order id -> the item has RO <ro>', () => {
    const row = convRow({ workRequestId: '', vendor: 'VOLVO', vendorCode: 'VOLVO', vendorIntegrationType: 'None', vendorWorkOrderId: 'VOLVO-RO-1',
      journey: { id: 'J:324040', members: [coxMember({ ro: '892713265' })] }, fullConversation: '', relayFacts: { facts: [], events: [] } });
    const it = ev(row).items.find((i) => i.action === 'mcsBuddyEscalation');
    expect(it.facts.ro).toBe('892713265');
  });

  it('324040 shape: a VOLVO primary (d2b97974) with a retired COX out-of-scope member -> no mcsBuddyEscalation', () => {
    const row = convRow({ workRequestId: 'd2b97974', vendor: 'VOLVO', vendorCode: 'VOLVO', vendorIntegrationType: 'None',
      wrCreatedAt: iso(at(30, 20, 11)), serviceState: 'Scheduled', completed: '', isRepairComplete: null,
      serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/d2b97974', dealerName: 'Volvo dealer',
      journey: { id: 'J:324040', members: [coxMember(), volvoMember()] }, fullConversation: '', relayFacts: { facts: [], events: [] } });
    const e = ev(row);
    expect(acts(e)).not.toContain('mcsBuddyEscalation');
  });

  it('a non-1P primary never stages the item and never suppresses', () => {
    const e = ev(convRow({ vendor: 'VOLVO', vendorCode: 'VOLVO', vendorIntegrationType: 'None', fullConversation: '', relayFacts: { facts: [], events: [] } }));
    expect(acts(e)).not.toContain('mcsBuddyEscalation');
    expect(e.gate).not.toBe('OUT_OF_SCOPE_1P');
  });
});
