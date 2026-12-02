// tests/wr-kind.test.js — src/autopilot/wr-kind.js (autopilot defects FIX-PLAN item 1).
// integrationOf reports vendor sync only (ALIGNMENT D3): Direct / Reach integrated, None / VendorUi
// not integrated, missing unknown. It never decides the follow-up route.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const WK = require('../src/autopilot/wr-kind');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('integrationOf', () => {
  it('Direct and Reach -> integrated (mapper spelling and raw detail spelling)', () => {
    for (const v of ['Direct', 'Reach', 'DIRECT', 'REACH', ' direct ']) expect(WK.integrationOf({ vendorIntegrationType: v }), v).toBe('integrated');
  });
  it('None and VendorUi -> not_integrated', () => {
    for (const v of ['None', 'NONE', 'VendorUi', 'VENDOR_UI', 'VENDORUI']) expect(WK.integrationOf({ vendorIntegrationType: v }), v).toBe('not_integrated');
  });
  it("'' / missing / not a string / unknown value / no row -> unknown", () => {
    expect(WK.integrationOf({ vendorIntegrationType: '' })).toBe('unknown');
    expect(WK.integrationOf({})).toBe('unknown');
    expect(WK.integrationOf({ vendorIntegrationType: 3 })).toBe('unknown');
    expect(WK.integrationOf({ vendorIntegrationType: 'Bogus' })).toBe('unknown');
    expect(WK.integrationOf(null)).toBe('unknown');
  });
  it('is a leaf: no require at all', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/autopilot/wr-kind.js'), 'utf8');
    expect(/require\(/.test(src)).toBe(false);
  });
});

// FIX-PLAN item 4 + ALIGNMENT FEAT-3 (D2): kindOf / linkOf / trackedOf on the trimmed WO history
// (tests/fixtures/fleet-wo-history-trim.json, 13 down-at-dealer units, no createdBy, no descriptions).
const HIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/fleet-wo-history-trim.json'), 'utf8'));
const unitOf = (u) => HIST.units.find((x) => x.unit === u);
// Trim shape -> the member shape the journey stores (wrId, vendor code, integration, levels, created, status).
const asWr = (w) => ({
  wrId: w.wrId, vendorCode: w.vendor, vendorIntegrationType: w.vendorIntegrationType, level1: w.level1, level2: w.level2,
  title: w.title, serviceCategory: w.category, wrCreatedAt: w.created, completed: w.completed, status: w.status, copiedFrom: w.copiedFrom || '',
});
const wrOf = (u, prefix) => {
  const w = unitOf(u).wrs.find((x) => x.wrId.startsWith(prefix));
  if (!w) throw new Error(u + ' ' + prefix + ' not in the fixture');
  return asWr(w);
};
// The episode window: WRs created on or after the episode start (minus the 3-day lead) are the journey.
const episodeOf = (u, startIso) => {
  const since = Date.parse(startIso) - 3 * 86400000;
  return unitOf(u).wrs.map(asWr).filter((w) => Date.parse(w.wrCreatedAt) >= since);
};
const linkIn = (u, prefix, startIso) => {
  const members = episodeOf(u, startIso);
  const w = members.find((x) => x.wrId.startsWith(prefix));
  const at = Date.parse(w.wrCreatedAt);
  return WK.linkOf(w, members.filter((p) => Date.parse(p.wrCreatedAt) <= at), { sinceMs: Date.parse(startIso) - 3 * 86400000 });
};

describe('kindOf (corrected vendor lists, D2)', () => {
  it('the trim keeps no createdBy and no description', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'tests/fixtures/fleet-wo-history-trim.json'), 'utf8');
    expect(raw).not.toMatch(/"createdBy"|"damageDescription(First200)?"|"description"/);
    expect(HIST.units.length).toBe(13);
  });
  it('dealer vendors, 1P vendors and the listed-other vendors (CEI, Ryder, RENTAL are not dealers)', () => {
    expect(WK.kindOf(wrOf('324040', 'd2b97974'))).toBe('dealer');      // VOLVO
    expect(WK.kindOf(wrOf('9010424', 'ffb32fde'))).toBe('dealer');     // KENWORTH
    expect(WK.kindOf(wrOf('FLD260900', 'a08f3d8e'))).toBe('dealer');   // FREIGHTLINER
    expect(WK.kindOf(wrOf('324040', '3175f2e7'))).toBe('1P');          // COX
    expect(WK.kindOf(wrOf('320170', '30868668'))).toBe('1P');          // Amerit
    expect(WK.kindOf(wrOf('321185', '8e689886'))).toBe('other');       // CEI (accidents)
    expect(WK.kindOf(wrOf('212163', '7c3a36cb'))).toBe('other');       // Ryder (rentals)
    expect(WK.kindOf(wrOf('39351', '734b0490'))).toBe('other');        // RENTAL "Dealer tracker": the title fallback is ignored
    expect(WK.kindOf(wrOf('320170', 'd19d2640'))).toBe('other');       // RENTAL "Partner Managed Repairs- AFP Mx Pilot"
    expect(WK.kindOf(wrOf('B13014', '799585e3'))).toBe('other');       // DSP_ENTERED
    expect(WK.kindOf(wrOf('B13014', 'ff359f88'))).toBe('other');       // UNASSIGNED
    expect(WK.kindOf(wrOf('321364', '3855b149'))).toBe('other');       // ParkMyFleet None
    expect(WK.kindOf(wrOf('B12263', 'a85cb32e'))).toBe('other');       // FLEETNET "FN TRACKING" (None, Body) is not a tow
  });
  it('tow: level1 Tow (any case), a tow title, or "please tow"; FLEETNET alone is not enough', () => {
    expect(WK.kindOf(wrOf('B12263', 'ac2beaf6'))).toBe('tow');         // "TOW TO DEALER: OIL/GASKET"
    expect(WK.kindOf(wrOf('321963', 'b502730c'))).toBe('tow');
    expect(WK.kindOf(wrOf('321963', 'f4782c4a'))).toBe('tow');         // level1 TOW (upper case)
    expect(WK.kindOf(wrOf('B13014', '1f58e383'))).toBe('tow');         // level1 [Tow, Body]
    expect(WK.kindOf({ vendorCode: 'TA', level1: 'Check Engine Light', title: 'TOW TO FREIGHTLINER' })).toBe('tow');
    expect(WK.kindOf({ vendorCode: 'TA', level1: 'Engine', title: 'x', issueDetails: 'Please tow unit to MIMY01' })).toBe('tow');
    expect(WK.kindOf({ vendorCode: 'TA', level1: 'Engine', title: 'Unit just got towed back to the yard' })).toBe('1P');
    expect(WK.kindOf({ vendorCode: 'FLEETNET', level1: 'Body; Mirrors', title: 'FN TRACKING', vendorIntegrationType: 'None' })).toBe('other');
  });
  it('planned guard: OEM "Wash" (PLANNED) is other, not a dealer repair', () => {
    expect(WK.kindOf(wrOf('324040', 'bfadbc36'))).toBe('other');
    expect(WK.kindOf({ vendor: 'Volvo (ASIST)', serviceCategory: 'UNPLANNED', level1: 'Engine' })).toBe('dealer');
    expect(WK.kindOf({ vendor: 'Volvo (ASIST)', _wrType: 'planned' })).toBe('other');
  });
  it('the display name reverse-maps (row.vendor) and an unlisted None vendor with a dealer title is a dealer', () => {
    expect(WK.kindOf({ vendor: 'Kenworth (PACCAR)' })).toBe('dealer');
    expect(WK.kindOf({ vendor: 'CEI (CEI)' })).toBe('other');
    expect(WK.kindOf({ vendor: 'Ryder' })).toBe('other');
    expect(WK.kindOf({ vendorCode: 'NEWDEALER', vendorIntegrationType: 'None', title: 'Relay Garage Repair Work Order - Dealer Tracking' })).toBe('dealer');
    expect(WK.kindOf({ vendorCode: 'NEWDEALER', vendorIntegrationType: 'Reach', title: 'Dealer Tracking' })).toBe('other');
    expect(WK.kindOf({ vendorCode: 'KWNE', vendorIntegrationType: 'Reach', title: 'Repair' })).toBe('other');
  });
  it('wrKindInputOfWo maps a raw WO search item (suggestedItems, raw vendor, category)', () => {
    const wo = { id: 'w1', vendor: 'FLEETNET', title: 'Tow', category: 'UNPLANNED', suggestedItems: [{ level1: 'Tow', level2: 'Swap Out' }] };
    expect(WK.kindOf(WK.wrKindInputOfWo(wo))).toBe('tow');
    expect(WK.kindOf(WK.wrKindInputOfWo({ vendor: 'VOLVO', category: 'UNPLANNED', suggestedItems: [{ level1: 'Engine' }] }))).toBe('dealer');
  });
});

describe('linkOf on the WO history (episode window)', () => {
  it('324040: COX 3175f2e7 -> VOLVO d2b97974, basis copied_from', () => {
    expect(linkIn('324040', 'd2b97974', '2026-11-30T14:47:05Z')).toEqual({ to: '3175f2e7-c4fa-4c5d-9c35-d62af35b9d0d', basis: 'copied_from' });
  });
  it('320170: Amerit 30868668 -> VOLVO 2face927 "DEALER EVENT: AIR BAGS", copied_from, 1.7 h after the Amerit WR completed', () => {
    const l = linkIn('320170', '2face927', '2026-11-23T16:38:44Z');
    expect(l.basis).toBe('copied_from');
    expect(l.to.startsWith('30868668')).toBe(true);
    expect(WK.kindOf(wrOf('320170', '2face927'))).toBe('dealer');
    const gapH = (Date.parse(wrOf('320170', '2face927').wrCreatedAt) - Date.parse(wrOf('320170', '30868668').completed)) / 3600000;
    expect(gapH).toBeCloseTo(1.7, 1);
  });
  it('FLD260900: TA 222f219b -> FREIGHTLINER a08f3d8e by fault overlap (117 h), not the cancelled TA "Remaining Work"', () => {
    const l = linkIn('FLD260900', 'a08f3d8e', '2026-11-13T01:43:34Z');
    expect(l.basis).toBe('fault_overlap');
    expect(l.to.startsWith('222f219b')).toBe(true);
  });
  it('39351: the 2024 TA Body WR does not link to the 2026 VOLVO Body WR (outside the episode)', () => {
    expect(linkIn('39351', '3064d59e', '2026-10-20T00:04:55Z')).toEqual({ to: null, basis: 'none' });
    // Without the window the same history would link it, which is why linking stays inside one episode.
    const all = unitOf('39351').wrs.map(asWr);
    expect(WK.linkOf(wrOf('39351', '3064d59e'), all.filter((w) => w.wrId.startsWith('5e92709e'))).basis).toBe('fault_overlap');
  });
  it('9010424: cancelled TA 1783fbfa -> KENWORTH ffb32fde, copied_from', () => {
    expect(linkIn('9010424', 'ffb32fde', '2026-11-12T00:02:07Z').to.startsWith('1783fbfa')).toBe(true);
    expect(linkIn('9010424', 'ffb32fde', '2026-11-12T00:02:07Z').basis).toBe('copied_from');
  });
  it('B12263: TA 852e16b4 "NEEDS 3P" -> FREIGHTLINER 280c7099 copied_from; the tow ac2beaf6 links to the dealer WR', () => {
    expect(linkIn('B12263', '280c7099', '2026-11-03T23:39:33Z')).toMatchObject({ basis: 'copied_from' });
    expect(linkIn('B12263', '280c7099', '2026-11-03T23:39:33Z').to.startsWith('852e16b4')).toBe(true);
    expect(linkIn('B12263', 'ac2beaf6', '2026-11-03T23:39:33Z').to.startsWith('280c7099')).toBe(true);
  });
  it('321963: VOLVO 07ea30e3 records its copied_from link to the FLEETNET tow b502730c', () => {
    expect(linkIn('321963', '07ea30e3', '2026-10-19T18:05:45Z')).toMatchObject({ basis: 'copied_from' });
    expect(linkIn('321963', '07ea30e3', '2026-10-19T18:05:45Z').to.startsWith('b502730c')).toBe(true);
  });
  it('B13014: DSP_ENTERED 799585e3 copied from UNASSIGNED ff359f88 (both other)', () => {
    expect(linkIn('B13014', '799585e3', '2026-09-10T22:53:25Z').to.startsWith('ff359f88')).toBe(true);
  });
  it('320170: RENTAL d19d2640 links to nothing (not a dealer, no copiedFrom)', () => {
    expect(linkIn('320170', 'd19d2640', '2026-11-23T16:38:44Z')).toEqual({ to: null, basis: 'none' });
  });
});

describe('trackedOf on the WO history', () => {
  const tracked = (u, startIso) => {
    const id = WK.trackedOf(episodeOf(u, startIso));
    return id ? id.slice(0, 8) : null;
  };
  it('the open dealer WR is tracked (324040 VOLVO, 320170 VOLVO over the completed RENTAL, FLD260900 FREIGHTLINER)', () => {
    expect(tracked('324040', '2026-11-30T14:47:05Z')).toBe('d2b97974');
    expect(tracked('320170', '2026-11-23T16:38:44Z')).toBe('2face927');
    expect(tracked('FLD260900', '2026-11-13T01:43:34Z')).toBe('a08f3d8e');
  });
  it("'other' is trackable when no other WR is open: 321185 CEI, 212163 Ryder, B13014 DSP_ENTERED", () => {
    expect(tracked('321185', '2026-10-28T18:01:38Z')).toBe('8e689886');
    expect(tracked('212163', '2026-11-09T05:58:38Z')).toBe('7c3a36cb');
    expect(tracked('B13014', '2026-09-10T22:53:25Z')).toBe('799585e3');
  });
  it('a tow is never tracked; with only a tow open nothing is tracked', () => {
    expect(tracked('B12263', '2026-11-03T23:39:33Z')).toBe('280c7099');
    const towOnly = [Object.assign(wrOf('B12263', 'ac2beaf6'), { completed: null, status: 'SCHEDULED' })];
    expect(WK.trackedOf(towOnly)).toBe(null);
    const both = towOnly.concat([Object.assign(wrOf('321963', '07ea30e3'))]);
    expect(WK.trackedOf(both).startsWith('07ea30e3')).toBe(true);
  });
  it('dealer beats 1P beats other, then the newest; retired members are not open', () => {
    const m = (id, vendorCode, at, extra) => Object.assign({ wrId: id, vendorCode, wrCreatedAt: at, status: 'SCHEDULED' }, extra || {});
    expect(WK.trackedOf([m('a', 'COX', '2026-11-01'), m('b', 'CEI', '2026-11-02')])).toBe('a');
    expect(WK.trackedOf([m('a', 'COX', '2026-11-01'), m('b', 'VOLVO', '2026-10-01')])).toBe('b');
    expect(WK.trackedOf([m('a', 'COX', '2026-11-01'), m('b', 'TA', '2026-11-03')])).toBe('b');
    expect(WK.trackedOf([m('a', 'VOLVO', '2026-11-01', { retiredAt: 1 }), m('b', 'TA', '2026-11-03')])).toBe('b');
  });
});
