// tests/dealer-trigger.test.js — TASK REQUIRED ADDITION 9 + FINDING 9b: a Cancelled / Vendor rejected / Cannot Complete (out of
// scope) WR, read from the status AND the notes, stages an mcsBuddyEscalation (the dealer ticket). The ticket uses the WR that
// carries the trigger, never an unrelated PLANNED PM WR. 322377 fixture shape (journey, PM B WR, vendorComment). Pure, no I/O.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const DT = require('../src/autopilot/dealer-trigger');
const OF = require('../src/autopilot/offsite-followup');
const TF = require('../src/dealers/ticket-facts');
const AP = require('../src/dealers/auto-pick');

const iso = (s) => new Date(s).toISOString();
const NOW = Date.parse('2026-12-04T21:00:00Z');
const ENGINE = '5471e054-ed82-4e46-8d96-1980005a0388';
const PMB = '263410c1-9900-41bb-bcb3-2dc3e5fc32a4';
const VC = 'Service appointment updated to Cannot Complete (CC). Selected Reason: Out of scope repairs (3P). Technician Notes: needs to go to dealer spoke with Gabrielli in Bloomsbury nj they are waiting for it';

function member322377() {
  return {
    wrId: ENGINE, vendor: 'COX', vendorName: 'COX', kind: '1P', role: 'context', integrationType: 'Direct', title: 'DVIR reported', level1: 'Engine', level2: 'Engine Assembly',
    category: 'UNPLANNED', wrCreatedAt: iso('2026-11-28T18:31:24Z'), status: 'Scheduled', completedAt: iso('2026-12-01T23:15:30Z'), retiredAt: Date.parse('2026-12-01T23:20:00Z'),
    ro: '03460032; 03451412', digest: { vendorComment: { at: Date.parse('2026-12-01T23:15:30Z'), author: 'COX', text: VC }, flags: [] },
    link: { to: null, basis: 'none' },
  };
}
function pmMember() {
  return { wrId: PMB, vendor: 'COX', vendorName: 'COX', kind: 'other', role: 'context', title: 'PM B', category: 'PLANNED', status: 'Work in progress', wrCreatedAt: iso('2026-11-22T18:41:02Z'), ro: '03436834', retiredAt: null };
}
/** The 322377 row shape: the primary WR fields point at the PLANNED PM B WR (the wrong one). */
function row322377(over) {
  return Object.assign({
    equipmentId: '322377', domicileSite: 'EOFE01', operator: 'EOFE', manufacturer: 'VOLVO', bodyType: 'Day Cab', vin: '4V4NC9UG8PN335484', lifecycleState: 'Unavailable',
    lifecycleReason: 'Damaged-Moderate', serviceState: 'Work in progress', subState: 'Work order assigned', vendor: 'COX', vendorCode: 'COX',
    workRequestId: PMB, serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + PMB, vendorWorkOrderId: '03436834', serviceCategory: 'PLANNED', wrTitle: 'PM B',
    issueSummary: 'Oil service PM B', wrCreatedAt: iso('2026-11-22T18:41:02Z'), created: iso('2026-11-22T18:41:02Z'),
    repairTimeline: '11/26 - [Planned] COX could not complete the planned service.\n12/01 - Cox and Gabrielli Bloomsbury jointly determined unit requires dealer-level repair. Cox marked work order out of scope.\n12/02 - Gabrielli Bloomsbury confirmed as receiving dealer',
    journey: { id: '322377:202611281831', openedAt: Date.parse('2026-11-28T18:31:24Z'), trackedWrId: ENGINE, members: [member322377(), pmMember()], handoffs: [] },
  }, over || {});
}
const input = (row, o) => Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [], caseReasons: [], aiVendorFollowUp: false, now: NOW, cfg: {} }, o || {});
const mcsItems = (row) => OF.evaluate(input(row)).items.filter((i) => i.action === 'mcsBuddyEscalation');

describe('terminalReasonOf', () => {
  it('Cancelled, Vendor rejected and a Cannot Complete comment whose reason is not repair-complete', () => {
    expect(DT.terminalReasonOf({ status: 'Cancelled', category: 'UNPLANNED' })).toBe('cancelled');
    expect(DT.terminalReasonOf({ serviceState: 'Vendor rejected', serviceCategory: 'UNPLANNED' })).toBe('vendor_rejected');
    expect(DT.terminalReasonOf({ serviceState: 'Open', subState: 'Vendor Rejected', serviceCategory: 'UNPLANNED' })).toBe('vendor_rejected');
    expect(DT.terminalReasonOf(member322377())).toBe('cannot_complete');
  });
  it('a CC with reason repair complete, a planned WR, a tow WR and a normal WR are not terminal', () => {
    const m = member322377();
    m.digest.vendorComment.text = 'Service appointment updated to Cannot Complete (CC). Selected Reason: Repair complete. Technician Notes: done';
    expect(DT.terminalReasonOf(m)).toBe(null);
    expect(DT.terminalReasonOf({ status: 'Cancelled', category: 'PLANNED' })).toBe(null);
    expect(DT.terminalReasonOf({ status: 'Cancelled', level1: 'Tow', category: 'UNPLANNED' })).toBe(null);
    expect(DT.terminalReasonOf({ status: 'Work in progress', category: 'UNPLANNED' })).toBe(null);
  });
});

describe('triggerOf', () => {
  it('322377: the engine WR in the journey (Cannot Complete, out of scope) is the trigger; the ticket WR is the engine WR with its first RO, never PM B', () => {
    const t = DT.triggerOf({ row: row322377(), now: NOW });
    expect(t).toMatchObject({ hit: true, kind: 'cannot_complete', wrId: ENGINE, vendor: 'COX', ro: '03460032', source: 'journey' });
    expect(t.signals).toEqual(['cannot_complete', 'vendor_out_of_scope']);
    expect(t.quote).toMatch(/Out of scope repairs \(3P\)/);
    expect(t.namedDealerHint).toMatch(/Gabrielli.*Bloomsbury/);
    const w = DT.ticketWrOf(row322377(), null, t);
    expect(w).toMatchObject({ wrId: ENGINE, ro: '03460032', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + ENGINE, vendor: 'COX' });
  });
  it('a Cancelled WR is a trigger', () => {
    const t = DT.triggerOf({ row: { equipmentId: 'U1', workRequestId: 'w1', serviceState: 'Cancelled', serviceCategory: 'UNPLANNED', vendor: 'Amerit', vendorWorkOrderId: '77' } });
    expect(t).toMatchObject({ hit: true, kind: 'cancelled', wrId: 'w1', source: 'status', ro: '77' });
    expect(t.signals).toEqual(['wr_cancelled']);
  });
  it('a Vendor rejected WR is a trigger (subState)', () => {
    const t = DT.triggerOf({ row: { equipmentId: 'U1', workRequestId: 'w1', serviceState: 'Open', subState: 'Vendor rejected', serviceCategory: 'UNPLANNED', vendor: 'Amerit' } });
    expect(t).toMatchObject({ hit: true, kind: 'vendor_rejected', wrId: 'w1' });
  });
  it('notes-only out of scope (no journey digest, primary is PM B): a trigger on the unplanned WR, not on PM B', () => {
    const row = row322377({ journey: { id: 'j', members: [Object.assign(member322377(), { digest: null }), pmMember()], trackedWrId: ENGINE } });
    const t = DT.triggerOf({ row, now: NOW });
    expect(t).toMatchObject({ hit: true, kind: 'out_of_scope', source: 'notes', wrId: ENGINE });
    expect(t.namedDealerHint).toBe('Gabrielli Bloomsbury');
    expect(t.signals).toEqual(['notes_out_of_scope']);
  });
  it('notes in asistNotes, savedNotes and the conversation also trigger', () => {
    for (const k of ['asistNotes', 'savedNotes', 'fullConversation']) {
      const t = DT.triggerOf({ row: { equipmentId: 'U1', workRequestId: 'w1', serviceCategory: 'UNPLANNED', [k]: '12/01 - Vendor: this is out of scope for us, requires dealer-level repair' } });
      expect(t.hit, k).toBe(true);
    }
  });
  it('a PLANNED WR that is cancelled, and a unit with nothing wrong, are not triggers', () => {
    expect(DT.triggerOf({ row: { equipmentId: 'U1', workRequestId: 'w1', serviceState: 'Cancelled', serviceCategory: 'PLANNED' } }).hit).toBe(false);
    expect(DT.triggerOf({ row: { equipmentId: 'U1', workRequestId: 'w1', serviceState: 'Work in progress', serviceCategory: 'UNPLANNED', repairTimeline: '12/01 - parts ordered' } }).hit).toBe(false);
    expect(DT.triggerOf({}).hit).toBe(false);
  });
});

describe('namedDealerOf', () => {
  it('reads the receiving dealer and the "spoke with X in City" form', () => {
    expect(DT.namedDealerOf('12/02 - Gabrielli Bloomsbury confirmed as receiving dealer')).toBe('Gabrielli Bloomsbury');
    expect(DT.namedDealerOf('needs to go to dealer spoke with Gabrielli in Bloomsbury nj they are waiting for it')).toBe('Gabrielli Bloomsbury nj');
    expect(DT.namedDealerOf('nothing to see')).toBe(null);
  });
});

describe('evaluate: the trigger stages one mcsBuddyEscalation, deduped per episode', () => {
  it('322377: an item on the engine WR with the trigger facts (not PM B)', () => {
    const items = mcsItems(row322377());
    expect(items).toHaveLength(1);
    const f = items[0].facts;
    expect(f).toMatchObject({ unit: '322377', wrId: ENGINE, ro: '03460032', vendor: 'COX', trigger: 'cannot_complete', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + ENGINE });
    expect(f.signals).toContain('cannot_complete');
    expect(f.namedDealerHint).toMatch(/Gabrielli/);
    expect(JSON.stringify(f)).not.toContain(PMB);
  });
  it('a Cancelled WR and a Vendor rejected WR each stage a ticket', () => {
    for (const [k, v] of [['serviceState', 'Cancelled'], ['subState', 'Vendor rejected']]) {
      const row = { equipmentId: 'U9', domicileSite: 'ABE40', workRequestId: 'w9', serviceCategory: 'UNPLANNED', vendor: 'Amerit', vendorCode: 'AMERIT', lifecycleState: 'Unavailable', [k]: v };
      expect(mcsItems(row), k).toHaveLength(1);
    }
  });
  it('the next sync (same unit, same WR, new time) has the SAME fingerprint: no re-fire', () => {
    const a = mcsItems(row322377())[0];
    const later = OF.evaluate(input(row322377(), { now: NOW + 6 * 3600e3 })).items.find((i) => i.action === 'mcsBuddyEscalation');
    expect(later.fingerprint).toBe(a.fingerprint);
    // the notes growing does not change it either
    const grown = row322377({ repairTimeline: row322377().repairTimeline + '\n12/03 - Tow being scheduled' });
    expect(mcsItems(grown)[0].fingerprint).toBe(a.fingerprint);
  });
  it('a dealer WR already created after the trigger WR (the referral happened) stages nothing', () => {
    const dealer = { wrId: 'dd', vendor: 'VOLVO', kind: 'dealer', category: 'UNPLANNED', title: 'DEALER EVENT', status: 'Scheduled', wrCreatedAt: iso('2026-12-02T10:00:00Z'), retiredAt: null };
    const row = row322377();
    row.journey.members.push(dealer);
    expect(mcsItems(row)).toHaveLength(0);
  });
  it('the 1P out-of-scope detector keeps precedence: no second item for the same finding', () => {
    const items = mcsItems(row322377({ journey: Object.assign(row322377().journey, {}) }));
    expect(items.length).toBeLessThanOrEqual(1);
  });
});

describe('the ticket facts use the trigger WR, the notes-named dealer and the trigger label', () => {
  it('Current WO: "<vendor> · WO <#> · out of scope (<date>)" from the engine WR, and "Open WR in AAP" points at it', () => {
    const row = row322377();
    const item = { unit_id: '322377', facts: Object.assign({}, mcsItems(row)[0].facts, { outOfScopeAt: Date.parse('2026-12-01T23:15:30Z') }) };
    const svc = TF.createTicketFacts({ contacts: () => [], geocodeOf: () => null, siteGeoOf: () => null, now: () => NOW });
    const { tf, ticket } = svc.ticketFor({ record: null, item, row });
    expect(tf.wo).toMatchObject({ vendor: 'COX', ro: '03460032', wrId: ENGINE, trigger: 'cannot_complete' });
    expect(ticket.blocks[2].fields[0].text).toBe('\uD83D\uDCCB *Current WO*\nCOX \u00B7 WO 03460032 \u00B7 *out of scope* (12/01)');
    expect(ticket.blocks[3].elements[0].url).toBe('https://aap-na.corp.amazon.com/v2/service/' + ENGINE);
    expect(JSON.stringify(ticket)).not.toContain(PMB);
    expect(JSON.stringify(ticket)).not.toContain('03436834');
  });
});

// ── the pick with a dealer named in the notes (auto-pick, injected fakes) ──────────────────────
function dealerRec(key, name, over) {
  return Object.assign({ key, name, geo: [40.6, -75.4], city: 'X', state: 'PA', address: '1 Main', phone: '', poc: '', rating: '', tags: [], unitTypes: ['tractor'], makes: ['VOLVO'], allMakes: false, onsiteOnly: false, pref: null }, over || {});
}
function pickEnv(fuel, dealers) {
  const saved = {};
  const store = { load: (k, fb) => (k in saved ? JSON.parse(JSON.stringify(saved[k])) : fb), save: (k, v) => { saved[k] = JSON.parse(JSON.stringify(v)); } };
  const flags = { getSettings: () => ({ capacity: 4, lessBy: 2, starsUp: 2, tieMi: 5, pickMaxAgeMin: 120 }), getFlags: () => ({ byKey: {} }), getOverride: () => null };
  const locator = {
    ensureFresh: async () => ({ ok: true, countsAvailable: true }),
    resolveOrigin: async () => ({ ok: true, origin: { kind: 'locator', label: 'EOFE01', geo: [40.65, -75.3] }, unit: { make: 'VOLVO', type: 'tractor' } }),
    candidatesForPick: () => dealers, openUnits: () => 0,
    peek: () => ({ dealers }),
    dealerByName: (n) => { const q = String(n).toLowerCase().split(/\s+/).filter((t) => t.length >= 3); const hit = dealers.filter((d) => q.every((t) => d.name.toLowerCase().includes(t))); return { dealer: hit.length === 1 ? hit[0] : null, ambiguous: [] }; },
  };
  const ap = AP.createAutoPick({ store, locator, flags, vinFuel: { resolve: () => ({ value: fuel, source: 'VIN' }) }, siteVendors: null, fleetRows: () => [], journeyKeyOf: () => 'j', now: () => NOW });
  const apFacade = { unitRow: () => ({ ok: true, row: row322377({ workRequestId: ENGINE, vendor: 'COX', journey: null, vendorCode: 'COX' }) }) };
  return { ap, apFacade, store };
}
const ITEM = (hint) => ({ followup_id: 'fu_n1', unit_id: '322377', fingerprint: 'fp', facts: { vendor: 'COX', namedDealerHint: hint } });
const GAB = dealerRec('gabrielli truck sales service bloomsbury', 'Gabrielli Truck Sales & Service \u2013 Bloomsbury', { geo: [40.99, -75.1], tags: ['bodyshop', 'partner-paccar', 'integration-reach'] });
const ASC = dealerRec('ascendance allentown', 'Ascendance \u2013 Allentown', { geo: [40.6, -75.45], tags: ['cng', 'integration-reach'] });

describe('a dealer named in the notes (Addition 9)', () => {
  it('passes the hard filters (diesel unit): it wins like the user\'s pick and is marked as named in the notes', async () => {
    const e = pickEnv('diesel', [GAB, ASC]);
    const r = await e.ap.ensurePick({ ap: e.apFacade, item: ITEM('Gabrielli Bloomsbury') });
    expect(r.ok).toBe(true);
    expect(r.record.dealerSnapshot.name).toMatch(/^Gabrielli/);
    expect(r.record.namedByNotes).toMatchObject({ name: GAB.name });
    expect(r.record.override).toBe(false);
    expect(r.record.result.status).toBe('picked');
    expect(r.record.result.reason).toMatch(/^named in the vendor notes/);
  });
  it('fails the CNG filter (CNG unit, Gabrielli has no cng tag): needs review with the reason and the autopilot alternative', async () => {
    const e = pickEnv('cng', [GAB, ASC]);
    const r = await e.ap.ensurePick({ ap: e.apFacade, item: ITEM('Gabrielli Bloomsbury') });
    expect(r.ok).toBe(true);
    expect(r.record.result).toMatchObject({ status: 'needs_review', reasonCode: 'NOTES_DEALER_FILTERED' });
    expect(r.record.result.reason).toBe("Notes name Gabrielli Truck Sales & Service \u2013 Bloomsbury, but it isn't a CNG dealer (unit is CNG)");
    expect(r.record.dealerSnapshot.name).toBe('Ascendance \u2013 Allentown');
    expect(r.record.namedByNotes).toBe(null);
  });
  it('no hint, or a hint that matches no dealer, leaves the normal autopilot pick alone', async () => {
    const e = pickEnv('diesel', [GAB, ASC]);
    const a = await e.ap.ensurePick({ ap: e.apFacade, item: ITEM('') });
    expect(a.record.namedByNotes).toBe(null);
    expect(a.record.dealerSnapshot.name).toBe('Ascendance \u2013 Allentown');
    const e2 = pickEnv('diesel', [GAB, ASC]);
    const b = await e2.ap.ensurePick({ ap: e2.apFacade, item: ITEM('Nobody Nowhere') });
    expect(b.record.namedByNotes).toBe(null);
  });
});
