// tests/dealer-ticket.test.js — the DEALER WO REQUEST ticket: pure builder (src/dealers/ticket.js, DESIGN 9.3 to 9.6, TASK v4 to v4.7)
// and the facts assembler (src/dealers/ticket-facts.js) with injected fakes. No network, no store, no Slack.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const T = require('../src/dealers/ticket');
const TF = require('../src/dealers/ticket-facts');
const { LOCATOR_PAGE_URL } = require('../src/dealers/locator');

const SRC = path.join(__dirname, '..', 'src');
const MAPS = 'https://www.google.com/maps/search/?api=1&query=';
const DEALER = {
  name: 'Ascendance \u2013 Allentown', pref: '#1', open: 0, address: '2131 Hanover Ave, Allentown, PA 18109', city: 'Allentown', state: 'PA',
  phone: '(610) 555-0100; (610) 555-0199', hours: 'M-F 7-5', poc: 'Sam Service', tags: ['cng', 'mobile', 'integration-reach', 'route-x'], franchise: 'Volvo; Mack',
  allMakes: false, integrated: true, routeShort: 'direct with dealer',
};
const RECORD = {
  followupId: 'fu1', fingerprint: 'fp', rated: false,
  dealerSnapshot: { key: 'asc', name: DEALER.name, miles: 9.62, open: 0 },
  result: { status: 'picked', reasonCode: 'PICKED', reason: 'APP ONLY steps and notes', decidedBy: null, tieBreak: false, tiedWith: null, swappedFrom: null, stars: 3, usedLastResort: false, fallbackNearest: false },
  override: false,
};
function tf(over) {
  return Object.assign({
    unit: '39582', site: 'AVP40', vin: '4V4WC9EG2LN261864', fuel: 'Diesel', make: 'volvo', bodyType: 'Day Cab',
    issue: { summary: 'Air leak at the steer axle', quote: '', vendor: '', codes: null },
    wo: { vendor: 'Amerit', ro: '12345', wrId: 'w1', trigger: '', triggerDate: '' },
    rgUrl: 'https://paccarpg.decisiv.net/fleet/estimates/21729345', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/w1',
    down: { duration: '3d 4h 22m', reason: 'Damaged-Moderate' }, drivableLabel: 'No \u00B7 DVIR', ready: 'Yes',
    dealer: DEALER, reviewReason: '', loc: { kind: 'yard', geofence: 'AVP40', address: '98 Grove St, Dupont, PA, 18641', city: '', gps: null, name: '' },
    gate: '4455#', keys: 'lockbox by the shop door', partner: { scac: 'EOFE', name: 'Pat Partner', phone: '(610) 555-0123', tel: '+16105550123' },
    pick: RECORD,
  }, over || {});
}
const strings = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach((x) => strings(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out)); return out; };
const all = (t) => [t.head, t.text, t.fallbackText].concat(strings(t.blocks)).join('\n');
const types = (t) => t.blocks.map((b) => b.type);

describe('block layout v4.7', () => {
  const t = T.buildTicket(tf());
  it('is header, issue, fields, open-WR actions, divider, dealer, dealer actions, divider, bottom, two context blocks (11)', () => {
    expect(types(t)).toEqual(['header', 'section', 'section', 'actions', 'divider', 'section', 'actions', 'divider', 'section', 'context', 'context']);
    expect(t.blocks.length).toBeLessThanOrEqual(11);
  });
  it('the header is the head; text is head + " → " + dealer', () => {
    expect(t.head).toBe('Dealer WO REQUEST \u00B7 \u26FD Diesel VOLVO Day Cab \u00B7 39582 \u00B7 AVP40 \u00B7 4V4WC9EG2LN261864');
    expect(t.blocks[0]).toEqual({ type: 'header', text: { type: 'plain_text', text: t.head, emoji: true } });
    expect(t.text).toBe(t.head + ' \u2192 Ascendance \u2013 Allentown');
  });
  it('the fields are Current WO, RG event, Down, Drivable?, Ready for pickup? (no Timing, no Tow)', () => {
    const f = t.blocks[2].fields.map((x) => x.text);
    expect(f).toEqual([
      '\uD83D\uDCCB *Current WO*\nAmerit \u00B7 WO 12345',
      '\uD83D\uDD17 *RG event*\n<https://paccarpg.decisiv.net/fleet/estimates/21729345|Open>',
      '\uD83D\uDD34 *Down*\n3d 4h \u00B7 Damaged-Moderate',
      '\uD83D\uDE9A *Drivable?*\nNo \u00B7 DVIR',
      '\u2705 *Ready for pickup?*\nYes',
    ]);
    expect(all(t)).not.toMatch(/Timing|Tow needed|\u2192 \*?cancel|already closed|keep open/i);
  });
  it('Open WR in AAP is alone in its own actions block (primary), right after the fields', () => {
    expect(t.blocks[3].elements).toEqual([{ type: 'button', text: { type: 'plain_text', text: '\uD83D\uDCC4 Open WR in AAP', emoji: true }, url: 'https://aap-na.corp.amazon.com/v2/service/w1', style: 'primary' }]);
  });
  it('the dealer actions row holds only Open RG event and Directions', () => {
    expect(t.blocks[6].elements.map((e) => e.text.text)).toEqual(['\uD83D\uDD17 Open RG event', '\uD83D\uDDFA\uFE0F Directions']);
    expect(t.blocks[6].elements[1].url).toBe(MAPS + encodeURIComponent('2131 Hanover Ave, Allentown, PA 18109'));
  });
  it('the dealer block has five lines at most, parts joined with two spaces around the dot', () => {
    const lines = t.blocks[5].text.text.split('\n');
    expect(lines).toEqual([
      '\uD83C\uDFC1 *Ascendance \u2013 Allentown* (Pref #1)  \u00B7  \uD83D\uDE9B 0 units assigned',
      '\uD83D\uDD17 Relay Garage/Reach  \u00B7  \u2705 assign directly in RG (no brokering needed)',
      '\uD83D\uDCCD 2131 Hanover Ave, Allentown, PA 18109',
      '\uD83D\uDD27 Volvo; Mack  \u00B7  \u26FD CNG \u00B7 \uD83D\uDE90 Mobile',
      '\uD83D\uDCDE (610) 555-0100 / (610) 555-0199  \u00B7  \uD83D\uDD50 M-F 7-5  \u00B7  \uD83D\uDC64 Sam Service',
    ]);
  });
  it('the bottom section is three lines: yard location, gate and keys, partner with a tel link', () => {
    expect(t.blocks[8].text.text.split('\n')).toEqual([
      '\uD83D\uDCCD *Yard AVP40* \u2013 98 Grove St, Dupont, PA, 18641',
      '\uD83D\uDD10 Gate 4455#  \u00B7  \uD83D\uDD11 Keys lockbox by the shop door',
      '\uD83D\uDC64 *Partner:* EOFE \u00B7 Pat Partner \u2013 <tel:+16105550123|(610) 555-0123>',
    ]);
  });
  it('exactly two context blocks, last, in order: pick line then the live-data line with the OEM Dealer Locator link', () => {
    const ctx = t.blocks.filter((b) => b.type === 'context');
    expect(ctx).toHaveLength(2);
    expect(types(t).slice(-2)).toEqual(['context', 'context']);
    expect(ctx[0].elements[0].text).toMatch(/^\uD83E\uDD16 Autopilot pick: Ascendance \u2013 Allentown \u00B7 9\.6 mi \u00B7 0 open \u00B7 \u2605\u2605\u2605 \(unrated\) \u00B7 closest eligible$/);
    expect(ctx[1].elements[0].text).toBe('\u23F1\uFE0F Dealer data live from the <' + LOCATOR_PAGE_URL + '|OEM Dealer Locator> \u00B7 reply in thread with questions');
    expect(LOCATOR_PAGE_URL).toBe('https://d8k3pklqid03v.cloudfront.net/');
  });
});

describe('text fallback (9.3)', () => {
  it('has every required line, the plain-words live line with the URL, and fits DM_TEXT_MAX', () => {
    const t = T.buildTicket(tf());
    const lines = t.fallbackText.split('\n');
    expect(lines[0]).toBe('*' + t.head + '*');
    expect(t.fallbackText).toContain('\uD83D\uDEE0 *Issue / complaint:* Air leak at the steer axle');
    expect(t.fallbackText).toContain('\uD83D\uDCCB *Current WO:* Amerit \u00B7 WO 12345');
    expect(t.fallbackText).toContain('\uD83D\uDD17 *RG event:* https://paccarpg.decisiv.net/fleet/estimates/21729345');
    expect(t.fallbackText).toContain('\uD83D\uDD34 *Down:* 3d 4h \u00B7 Damaged-Moderate  \u00B7  \uD83D\uDE9A *Drivable?:* No \u00B7 DVIR  \u00B7  \u2705 *Ready for pickup?:* Yes');
    expect(t.fallbackText).toContain('\uD83D\uDCC4 Open WR in AAP: https://aap-na.corp.amazon.com/v2/service/w1');
    expect(t.fallbackText).toContain('\uD83D\uDC64 *Partner:* EOFE \u00B7 Pat Partner \u2013 (610) 555-0123');
    expect(t.fallbackText).toContain('\u23F1 Dealer data live from the OEM Dealer Locator (' + LOCATOR_PAGE_URL + ') \u00B7 reply in thread with questions');
    expect(t.fallbackText).not.toContain('<tel:');
    expect(t.fallbackText.length).toBeLessThanOrEqual(T.DM_TEXT_MAX);
  });
});

describe('Current WO', () => {
  const wo = (o) => T.woOf(tf({ wo: Object.assign({ vendor: 'COX', ro: '', wrId: 'w9', trigger: '', triggerDate: '' }, o) }));
  it('vendor \u00B7 WO #, vendor \u00B7 WR open no WO #, or None', () => {
    expect(wo({ ro: '03460032' })).toBe('COX \u00B7 WO 03460032');
    expect(wo({})).toBe('COX \u00B7 WR open, no WO #');
    expect(T.woOf(tf({ wo: { vendor: '', ro: '', wrId: '' } }))).toBe('None');
  });
  it('Addition 9 triggers append the state: out of scope (date), vendor rejected, cancelled', () => {
    expect(wo({ ro: '03460032', trigger: 'cannot_complete', triggerDate: '12/01' })).toBe('COX \u00B7 WO 03460032 \u00B7 *out of scope* (12/01)');
    expect(wo({ ro: '1', trigger: 'vendor_rejected' })).toBe('COX \u00B7 WO 1 \u00B7 *vendor rejected*');
    expect(wo({ ro: '1', trigger: 'cancelled' })).toBe('COX \u00B7 WO 1 \u00B7 *cancelled*');
  });
});

describe('pickLine: the closed set of comparisons (9.2b)', () => {
  const rec = (o) => Object.assign({}, RECORD, { result: Object.assign({}, RECORD.result, o.result || {}) }, o.top || {});
  const other = { key: 'k', name: 'M&K \u2013 Scranton', miles: 6.1, open: 3, stars: 4 };
  const line = (o) => T.pickLine(rec(o));
  it('1 override', () => expect(line({ top: { override: true } })).toMatch(/\u00B7 your pick$/));
  it('2 swapped by load', () => expect(line({ result: { swappedFrom: other, decidedBy: 'load' } })).toMatch(/\u00B7 closest M&K \u2013 Scranton \(6\.1 mi\) has 3 open$/));
  it('3 swapped by rating', () => expect(line({ result: { swappedFrom: other, decidedBy: 'rating' } })).toMatch(/\u00B7 closest M&K \u2013 Scranton \(6\.1 mi\) rated \u2605\u2605\u2605\u2605$/));
  it('4 swapped by both', () => expect(line({ result: { swappedFrom: other, decidedBy: 'both' } })).toMatch(/\u00B7 closest M&K \u2013 Scranton \(6\.1 mi\) has 3 open and is rated \u2605\u2605\u2605\u2605$/));
  it('5 tie, without ever spelling out the tie-break rule', () => {
    const l = line({ result: { tieBreak: true, tiedWith: other } });
    expect(l).toMatch(/\u00B7 tie with M&K \u2013 Scranton \(6\.1 mi, 3 open, \u2605\u2605\u2605\u2605\)$/);
    expect(l).not.toMatch(/integrated|Relay Garage breaks|tie-break/i);
  });
  it('6 last resort, 7 closest eligible', () => {
    expect(line({ result: { usedLastResort: true } })).toMatch(/\u00B7 last resort$/);
    expect(line({})).toMatch(/\u00B7 closest eligible$/);
  });
  it('a dealer named in the vendor notes', () => expect(line({ top: { namedByNotes: { key: 'x', name: 'x' } } })).toMatch(/\u00B7 named in vendor notes$/));
  it('shows the user rating as stars; the open count is n/a when counts were unavailable; mi has one decimal', () => {
    const r = rec({ top: { rated: true }, result: { stars: 4 } });
    r.dealerSnapshot = { key: 'a', name: 'A', miles: 12, open: null };
    expect(T.pickLine(r)).toBe('\uD83E\uDD16 Autopilot pick: A \u00B7 12.0 mi \u00B7 n/a open \u00B7 \u2605\u2605\u2605\u2605 \u00B7 closest eligible');
  });
  it('needs-review variants: no dealer, nearest, and a notes dealer that failed a filter with the alternative', () => {
    expect(T.pickLine(null)).toBe('\uD83E\uDD16 Autopilot: needs review: dealer data unavailable');
    const none = { followupId: 'f', dealerSnapshot: null, result: { status: 'needs_review', reasonCode: 'NO_CNG_DEALER' } };
    expect(T.pickLine(none)).toBe('\uD83E\uDD16 Autopilot: needs review: no CNG dealer in range');
    const near = { followupId: 'f', dealerSnapshot: { name: 'Near Dealer', miles: 3.04, open: 5 }, result: { status: 'needs_review', reasonCode: 'ALL_FULL', fallbackNearest: true } };
    expect(T.pickLine(near)).toBe('\uD83E\uDD16 Autopilot: needs review: all dealers busy \u00B7 nearest Near Dealer (3.0 mi, 5 open)');
    const nf = { followupId: 'f', dealerSnapshot: { name: 'Ascendance \u2013 Allentown', miles: 9.6, open: 0 },
      result: { status: 'needs_review', reasonCode: 'NOTES_DEALER_FILTERED', reason: "Notes name Gabrielli \u2013 Bloomsbury, but it isn't a CNG dealer (unit is CNG)" } };
    expect(T.pickLine(nf)).toBe("\uD83E\uDD16 Autopilot: needs review: Notes name Gabrielli \u2013 Bloomsbury, but it isn't a CNG dealer (unit is CNG) \u00B7 alternative Ascendance \u2013 Allentown (9.6 mi, 0 open)");
  });
  it('is never built from the stored reason string (app-only wording)', () => {
    const t = T.buildTicket(tf());
    expect(all(t)).not.toMatch(/APP ONLY/);
  });
});

describe('integration lines and dealer details', () => {
  const dealerLine = (d) => T.dealerLines(tf({ dealer: Object.assign({}, DEALER, d) })).integration;
  it('Reach assigns directly in RG; every other dealer names its method; "call to set up" never appears', () => {
    expect(dealerLine({})).toBe('\uD83D\uDD17 Relay Garage/Reach  \u00B7  \u2705 assign directly in RG (no brokering needed)');
    for (const m of ['Decisiv portal', 'DTNA portal', 'Broker via TA or similar', 'direct with dealer']) {
      expect(dealerLine({ integrated: false, routeShort: m })).toBe('\uD83D\uDD17 Not in Relay Garage  \u00B7  via ' + m);
    }
    expect(all(T.buildTicket(tf({ dealer: Object.assign({}, DEALER, { integrated: false, routeShort: 'direct with dealer' }) })))).not.toMatch(/call to set up/i);
  });
  it('"Cummins \u2013 Hodgkins" style dealers print via direct with dealer', () => {
    expect(dealerLine({ name: 'Cummins \u2013 Hodgkins', integrated: false, routeShort: 'direct with dealer' })).toMatch(/via direct with dealer$/);
  });
  it('the address prints once: city and state are appended only when the address lacks the city', () => {
    expect(T.dealerLines(tf({ dealer: Object.assign({}, DEALER, { address: '98 Grove St, Dupont, PA, 18641', city: 'Dupont', state: 'PA' }) })).address).toBe('\uD83D\uDCCD 98 Grove St, Dupont, PA, 18641');
    expect(T.dealerLines(tf({ dealer: Object.assign({}, DEALER, { address: '9400 Leavenworth Rd', city: 'Kansas City', state: 'KS' }) })).address).toBe('\uD83D\uDCCD 9400 Leavenworth Rd, Kansas City, KS');
  });
  it('All makes, no hours, no poc, n/a open units, optional lines omitted', () => {
    const d = T.dealerLines(tf({ dealer: Object.assign({}, DEALER, { allMakes: true, hours: '', poc: '', open: null, phone: '', tags: [] }) }));
    expect(d.head).toContain('\uD83D\uDE9B n/a units assigned');
    expect(d.makes).toBe('\uD83D\uDD27 All makes');
    expect(d.contact).toBeUndefined();
    expect(T.dealerLines(tf({ dealer: Object.assign({}, DEALER, { open: 1 }) })).head).toContain('1 unit assigned');
  });
  it('buttons: no RG event means no RG button; no address means no Directions; no WR url means no Open WR block', () => {
    const t = T.buildTicket(tf({ rgUrl: '', serviceUrl: '', dealer: Object.assign({}, DEALER, { address: '', city: '', state: '' }) }));
    expect(types(t)).toEqual(['header', 'section', 'section', 'divider', 'section', 'divider', 'section', 'context', 'context']);
    expect(t.blocks[2].fields[1].text).toBe('\uD83D\uDD17 *RG event*\n_none yet_');
    const noWr = T.buildTicket(tf({ serviceUrl: 'http://insecure.example/x' }));
    expect(noWr.blocks.filter((b) => b.type === 'actions')).toHaveLength(1);
    expect(types(noWr)).toEqual(['header', 'section', 'section', 'divider', 'section', 'actions', 'divider', 'section', 'context', 'context']);
  });
});

describe('needs review: no dealer', () => {
  it('the dealer block is one line, there is no Directions button, and text says choose the dealer', () => {
    const t = T.buildTicket(tf({ dealer: null, reviewReason: 'all dealers busy / none found', pick: { followupId: 'f', dealerSnapshot: null, result: { status: 'needs_review', reasonCode: 'NONE_FOUND' } } }));
    expect(t.text).toBe(t.head + ' \u2192 needs review: choose the dealer');
    expect(t.blocks[5].text.text).toBe('\uD83C\uDFC1 *[none]* \u2013 needs review: all dealers busy / none found');
    expect(JSON.stringify(t.blocks)).not.toContain('Directions');
    expect(t.fallbackText).toContain('\uD83C\uDFC1 *[none]* \u2013 needs review: all dealers busy / none found');
    expect(types(t).slice(-2)).toEqual(['context', 'context']);
  });
});

describe('header shortening order (bodyType to 20, MAKE to 16, then the VIN is dropped; unit and site never cut)', () => {
  it('a long header is shortened to <= 150 and keeps unit and site', () => {
    const t = T.buildTicket(tf({ make: 'a very long manufacturer name indeed', bodyType: 'Extra Long Body Type Description Here Please', vin: 'V'.repeat(40) }));
    expect(t.head.length).toBeLessThanOrEqual(150);
    expect(t.head).toContain('39582');
    expect(t.head).toContain('AVP40');
    expect(T.headOf(tf({ make: 'x'.repeat(60), bodyType: 'y'.repeat(60), vin: 'V'.repeat(60) })).length).toBeLessThanOrEqual(150);
  });
  it('empty parts are dropped with their separator; fuel unknown and VIN unknown defaults', () => {
    expect(T.headOf(tf({ make: '', bodyType: '', vin: '' , fuel: 'fuel unknown' }))).toBe('Dealer WO REQUEST \u00B7 \u26FD fuel unknown \u00B7 39582 \u00B7 AVP40 \u00B7 VIN unknown');
  });
});

describe('location: yard and off-site (9.2a)', () => {
  const bottom = (o) => T.bottomLines(tf(o), 'blocks');
  it('yard with no address', () => {
    expect(bottom({ loc: { kind: 'yard', geofence: 'AVP40', address: '' } })[0]).toBe('\uD83D\uDCCD *Yard AVP40* \u2013 [no address on file \u2013 add it in Sites]');
  });
  it('off-site with GPS and a cached city: city then a Google Maps link with 5 decimals', () => {
    const l = bottom({ loc: { kind: 'offsite', city: 'Allentown, PA', gps: { lat: 40.680009, lng: -75.255938 } }, gate: '4455#', keys: 'k' });
    expect(l[0]).toBe('\uD83D\uDCCD *Off-site* \u2013 Allentown, PA  \u00B7  <https://www.google.com/maps/search/?api=1&query=40.68001,-75.25594|40.68001,-75.25594>');
    expect(l[1]).toBe('\uD83D\uDD10 Gate [n/a \u2013 off-site]  \u00B7  \uD83D\uDD11 Keys [n/a \u2013 off-site]');
  });
  it('off-site with GPS only, a geofence name only, or nothing', () => {
    expect(bottom({ loc: { kind: 'offsite', gps: { lat: 1.5, lng: 2.5 } } })[0]).toContain('<https://www.google.com/maps/search/?api=1&query=1.50000,2.50000|1.50000,2.50000>');
    expect(bottom({ loc: { kind: 'offsite', name: 'Joe\'s Truck Stop' } })[0]).toBe('\uD83D\uDCCD *Off-site* \u2013 Joe\'s Truck Stop');
    expect(bottom({ loc: { kind: 'offsite' } })[0]).toBe('\uD83D\uDCCD *Off-site* \u2013 [location not available \u2013 check AAP]');
  });
  it('the fallback text prints the coordinates with the URL in plain words', () => {
    const t = T.buildTicket(tf({ loc: { kind: 'offsite', gps: { lat: 40.68, lng: -75.25 } } }));
    expect(t.fallbackText).toContain('40.68000,-75.25000 (https://www.google.com/maps/search/?api=1&query=40.68000,-75.25000)');
  });
  it('partner: name only without a phone; [none on file] without a contact', () => {
    expect(bottom({ partner: { scac: 'EOFE', name: 'Pat', phone: '', tel: null } })[2]).toBe('\uD83D\uDC64 *Partner:* EOFE \u00B7 Pat');
    expect(bottom({ partner: { scac: 'EOFE', name: '', phone: '', tel: null } })[2]).toBe('\uD83D\uDC64 *Partner:* EOFE \u00B7 [none on file]');
  });
});

describe('Slack limits, escaping, link allow-list', () => {
  const big = 'X'.repeat(500);
  const worst = tf({
    unit: '1'.repeat(20), vin: 'V'.repeat(40),
    issue: { summary: big, quote: big, vendor: big, codes: ['SPN 111 FMI 1', 'SPN 222 FMI 2', 'P0001', 'P0002', 'P0003', 'P0004'] },
    wo: { vendor: big, ro: big, wrId: 'w', trigger: 'cannot_complete', triggerDate: '12/01' },
    rgUrl: 'https://x.example/' + 'a'.repeat(150), serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + 'b'.repeat(200),
    down: { duration: '99d 23h 59m', reason: big }, drivableLabel: big,
    dealer: Object.assign({}, DEALER, { name: big, address: big, phone: '(610) 555-0100; (610) 555-0199', hours: big, poc: big, franchise: big }),
    loc: { kind: 'offsite', city: big, gps: { lat: 40.123456, lng: -75.123456 }, name: big }, gate: big, keys: big,
    partner: { scac: big, name: big, phone: '(610) 555-0123', tel: '+16105550123' },
    pick: Object.assign({}, RECORD, { dealerSnapshot: { key: 'a', name: big, miles: 99.99, open: 12 }, result: Object.assign({}, RECORD.result, { tieBreak: true, tiedWith: { name: big, miles: 99, open: 9, stars: 4 } }) }),
  });
  const t = T.buildTicket(worst);
  it('every text element is within its limit for worst-case 500-character values', () => {
    expect(t.head.length).toBeLessThanOrEqual(150);
    expect(t.text.length).toBeLessThanOrEqual(300);
    expect(t.fallbackText.length).toBeLessThanOrEqual(T.DM_TEXT_MAX);
    for (const b of t.blocks) {
      if (b.type === 'header') expect(b.text.text.length).toBeLessThanOrEqual(150);
      if (b.type === 'section' && b.text) expect(b.text.text.length).toBeLessThanOrEqual(3000);
      if (b.type === 'section' && b.fields) b.fields.forEach((f) => expect(f.text.length).toBeLessThanOrEqual(2000));
      if (b.type === 'context') b.elements.forEach((e) => expect(e.text.length).toBeLessThanOrEqual(3000));
      if (b.type === 'actions') b.elements.forEach((e) => { expect(e.text.text.length).toBeLessThanOrEqual(75); expect(e.url.length).toBeLessThanOrEqual(3000); });
    }
    expect(t.blocks.length).toBeLessThanOrEqual(11);
    expect(JSON.stringify(t.blocks).length).toBeLessThan(40000);
    expect(types(t).slice(-2)).toEqual(['context', 'context']);
  });
  it('the required fallback lines are intact in the worst case (the 1799 safety net never fires)', () => {
    for (const label of ['*Issue / complaint:*', '*Current WO:*', '*RG event:*', '*Down:*', '*Drivable?:*', '*Ready for pickup?:*', '*Off-site*', 'Gate', 'Keys', '*Partner:*', '\uD83C\uDFC1']) {
      expect(t.fallbackText, label).toContain(label);
    }
  });
  it('an RG URL over 2000 characters keeps neither link nor button and prints see AAP WR; one of 500 keeps the link but the fallback prints see AAP WR', () => {
    const mid = T.buildTicket(tf({ rgUrl: 'https://x.example/' + 'a'.repeat(500) }));
    expect(mid.blocks[2].fields[1].text).toContain('|Open>');
    expect(mid.fallbackText).toContain('*RG event:* see AAP WR');
    const r = T.buildTicket(tf({ rgUrl: 'https://x.example/' + 'a'.repeat(2100) }));
    expect(r.blocks[2].fields[1].text).toBe('\uD83D\uDD17 *RG event*\nsee AAP WR');
    expect(r.fallbackText).toContain('*RG event:* see AAP WR');
    expect(JSON.stringify(r.blocks)).not.toContain('Open RG event');
  });
  it('control characters are stripped and Slack control sequences escaped', () => {
    const r = T.buildTicket(tf({ issue: { summary: 'bad <!channel> & <@U1> \u0007 text\n\nnext', quote: '', vendor: '' }, dealer: Object.assign({}, DEALER, { name: 'Dealer <!here>' }) }));
    const s = all(r);
    expect(s).not.toContain('<!channel>');
    expect(s).not.toContain('<@U1>');
    expect(s).not.toContain('<!here>');
    expect(s).toContain('&lt;!channel&gt;');
    expect(s).not.toMatch(/\u0007/);
  });
  it('link allow-list: every https URL is a validated data URL, the Google Maps search prefix, or the locator page', () => {
    for (const ticket of [T.buildTicket(tf()), t]) {
      const urls = (all(ticket).match(/https:\/\/[^\s|>)<"]+/g) || []);
      const dataUrls = [worst.rgUrl, worst.serviceUrl, tf().rgUrl, tf().serviceUrl];
      for (const u of urls) {
        const ok = dataUrls.includes(u) || u.startsWith(MAPS) || u === LOCATOR_PAGE_URL;
        expect(ok, u).toBe(true);
      }
    }
  });
  it('the words integrated, Relay Garage breaks and tie-break appear nowhere (tie case included)', () => {
    expect(all(t)).not.toMatch(/Relay Garage breaks|tie-break/i);
    expect(all(T.buildTicket(tf()))).not.toMatch(/\bintegrated\b/i);
  });
  it('buildTicket never throws on junk input', () => {
    expect(() => T.buildTicket(null)).not.toThrow();
    expect(() => T.buildTicket({})).not.toThrow();
    expect(T.buildTicket({}).blocks.length).toBeLessThanOrEqual(11);
  });
});

describe('ticket-facts: assembling the facts (fakes only)', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const row = (o) => Object.assign({
    equipmentId: '39582', manufacturer: 'VOLVO', bodyType: 'Day Cab', vin: '4V4WC9EG2LN261864', domicileSite: 'AVP40', operator: 'EOFE',
    issueSummary: 'Air leak', lifecycleReason: 'Damaged-Moderate', workDuration: '3d 4h 22m', vendor: 'Amerit', vendorWorkOrderId: '12345',
    workRequestId: 'w1', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/w1', rtLocation: { cls: 'AT_YARD' },
  }, o || {});
  const DOM = { type: 'domicile', name: 'AVP40', gateCode: 'GATE-9999', keyLocation: 'KEYS-LOCKBOX', street: '1 Contact St', city: 'Dupont', state: 'PA', zip: '18641' };
  const carrier = { type: 'person', identityType: 'carrier', enabled: true, name: 'Pat Partner', phone: '+16105550123', operator: 'EOFE', slackId: 'U1' };
  function mk(o) {
    const x = o || {};
    return TF.createTicketFacts({
      locator: x.locator || { peek: () => ({ dealers: [] }), siteInfo: () => ({ address: '98 Grove St, Dupont, PA, 18641', geo: [41.4, -75.6] }) },
      contacts: () => (x.contacts === undefined ? [DOM, carrier] : x.contacts),
      geocodeOf: x.geocodeOf || (() => null), parseNotes: x.parseNotes || (() => []), siteGeoOf: x.siteGeoOf || (() => ({ lat: 41.4, lng: -75.6 })),
      getOpenDvirs: x.getOpenDvirs, now: () => NOW,
    });
  }
  const rec = (o) => Object.assign({}, RECORD, { fuel: { value: 'diesel', source: 'AAP' }, drivable: null, ticketOptions: { readyForPickup: null, drivable: null } }, o || {});
  const build = (svc, r, over) => svc.ticketFor({ record: rec(over), item: { unit_id: '39582', facts: {} }, row: r || row() }).ticket;
  const bottom = (t) => t.blocks[t.blocks.length - 3].text.text;

  it('yard: the locator site address first, gate and keys from the domicile contact, partner from the carrier contact', () => {
    const t = build(mk());
    expect(bottom(t)).toContain('\uD83D\uDCCD *Yard AVP40* \u2013 98 Grove St, Dupont, PA, 18641');
    expect(bottom(t)).toContain('Gate GATE-9999');
    expect(bottom(t)).toContain('Keys KEYS-LOCKBOX');
    expect(bottom(t)).toContain('EOFE \u00B7 Pat Partner \u2013 <tel:+16105550123|(610) 555-0123>');
    expect(t.blocks[2].fields[4].text).toBe('\u2705 *Ready for pickup?*\nYes');
  });
  it('yard: with no locator address the domicile contact address is used; with neither the Sites hint', () => {
    const noLoc = { peek: () => ({ dealers: [] }), siteInfo: () => null };
    expect(bottom(build(mk({ locator: noLoc })))).toContain('\u2013 1 Contact St, Dupont, PA 18641');
    expect(bottom(build(mk({ locator: noLoc, contacts: [Object.assign({}, DOM, { street: '', city: '', state: '', zip: '' }), carrier] })))).toContain('[no address on file \u2013 add it in Sites]');
    expect(bottom(build(mk({ locator: noLoc, contacts: [] })))).toContain('Gate [none]  \u00B7  \uD83D\uDD11 Keys [none]');
  });
  it('off-site with GPS and a fresh cached city; ready defaults to No; the distinctive domicile data never appears', () => {
    const off = row({ rtLocation: { cls: 'ELSEWHERE' }, assetLatLng: { lat: 40.680009, lng: -75.255938 } });
    const svc = mk({ geocodeOf: (cell) => (cell === '40.680,-75.256' ? { city: 'Allentown', state: 'PA', at: NOW - 1000 } : null) });
    const t = build(svc, off);
    expect(bottom(t)).toContain('\uD83D\uDCCD *Off-site* \u2013 Allentown, PA');
    expect(t.blocks[2].fields[4].text).toBe('\u2705 *Ready for pickup?*\nNo');
    const s = JSON.stringify([t.text, t.fallbackText, t.blocks]);
    for (const secret of ['GATE-9999', 'KEYS-LOCKBOX', '98 Grove St', '1 Contact St']) expect(s, secret).not.toContain(secret);
    expect(s).toContain('[n/a \\u2013 off-site]'.replace('\\u2013', '\u2013'));
  });
  it('off-site: a stale cached city is ignored, GPS only, geofence name only, nothing', () => {
    const stale = mk({ geocodeOf: () => ({ city: 'Old', state: 'XX', at: NOW - 31 * 24 * 3600 * 1000 }) });
    const gps = row({ rtLocation: { cls: 'ELSEWHERE' }, assetLatLng: { lat: 40.5, lng: -75.5 } });
    expect(bottom(build(stale, gps))).not.toContain('Old');
    expect(bottom(build(mk(), row({ rtLocation: { cls: 'AT_DEALER' }, assetGeofence: 'Some Dealer' })))).toContain('*Off-site* \u2013 Some Dealer');
    expect(bottom(build(mk(), row({ rtLocation: { cls: 'ELSEWHERE' } })))).toContain('[location not available \u2013 check AAP]');
  });
  it('Ready for pickup: override both ways through ticketOptions; readyForPickupOf is the one decider', () => {
    expect(TF.readyForPickupOf({ location: { kind: 'yard' }, options: { readyForPickup: false } })).toBe('No');
    expect(TF.readyForPickupOf({ location: { kind: 'offsite' }, options: { readyForPickup: true } })).toBe('Yes');
    expect(TF.readyForPickupOf({ location: { kind: 'yard' }, options: {} })).toBe('Yes');
    expect(TF.readyForPickupOf({ location: { kind: 'offsite' }, options: {} })).toBe('No');
    const t = build(mk(), row(), { ticketOptions: { readyForPickup: false, drivable: 'Yes' } });
    expect(t.blocks[2].fields[4].text).toBe('\u2705 *Ready for pickup?*\nNo');
    expect(t.blocks[2].fields[3].text).toBe('\uD83D\uDE9A *Drivable?*\nYes \u00B7 you');
  });
  it('Drivable: the stored value wins over a recompute; with none stored it comes from the row text; never defaults to Yes', () => {
    expect(build(mk(), row(), { drivable: { value: 'No', source: 'dvir', at: null } }).blocks[2].fields[3].text).toBe('\uD83D\uDE9A *Drivable?*\nNo \u00B7 DVIR');
    expect(build(mk(), row({ issueSummary: 'unit is drivable' })).blocks[2].fields[3].text).toBe('\uD83D\uDE9A *Drivable?*\nYes \u00B7 issue text');
    expect(build(mk(), row({ lifecycleReason: 'PM' })).blocks[2].fields[3].text).toBe('\uD83D\uDE9A *Drivable?*\nUnknown \u2013 confirm');
  });
  it('prepare(): one read-only DVIR call, cached 10 minutes per unit; a failure falls through without throwing', async () => {
    let calls = 0;
    const svc = mk({ getOpenDvirs: async () => { calls++; return { ok: true, open: [{ condition: 'NOT_DRIVABLE' }] }; } });
    expect((await svc.prepare(row())).drivable).toMatchObject({ value: 'No', source: 'dvir' });
    await svc.prepare(row());
    expect(calls).toBe(1);
    const bad = mk({ getOpenDvirs: async () => { throw new Error('boom'); } });
    expect((await bad.prepare(row({ issueSummary: 'unit is drivable' }))).drivable).toMatchObject({ value: 'Yes', source: 'issue' });
    const fail = mk({ getOpenDvirs: async () => ({ ok: false, error: 'AAP_DOWN' }) });
    expect((await fail.prepare(row())).drivable.value).toBe('Unknown');
  });
  it('no stored pick builds a needs-review ticket "dealer data unavailable"', () => {
    const t = mk().ticketFor({ record: null, item: { unit_id: '39582', facts: {} }, row: row() }).ticket;
    expect(t.blocks[5].text.text).toBe('\uD83C\uDFC1 *[none]* \u2013 needs review: dealer data unavailable');
    expect(t.blocks[t.blocks.length - 2].elements[0].text).toBe('\uD83E\uDD16 Autopilot: needs review: dealer data unavailable');
  });
  it('the dealer comes from the stored snapshot (name, Pref label, route, open, hours via the locator when the record predates them)', () => {
    const snap = { key: 'asc', name: 'Ascendance \u2013 Allentown', address: '2131 Hanover Ave, Allentown, PA 18109', city: 'Allentown', state: 'PA', phone: '(610) 555-0100', poc: '', tags: ['cng', 'integration-reach'],
      pref: '1', route: { integrated: true, method: 'reach' }, miles: 9.6, open: 2 };
    const locator = { peek: () => ({ dealers: [{ key: 'asc', hours: 'M-F 7-5', franchise: 'Volvo', allMakes: false, tags: ['cng', 'integration-reach'], name: 'x' }] }), siteInfo: () => null };
    const t = mk({ locator }).ticketFor({ record: rec({ dealerSnapshot: snap }), item: { unit_id: '39582', facts: {} }, row: row() }).ticket;
    expect(t.blocks[5].text.text).toContain('(Pref #1)  \u00B7  \uD83D\uDE9B 2 units assigned');
    expect(t.blocks[5].text.text).toContain('\uD83D\uDD50 M-F 7-5');
    expect(t.blocks[5].text.text).toContain('\uD83D\uDD27 Volvo  \u00B7  \u26FD CNG');
  });
});

describe('gate code, keys and partner phone appear only in this builder (DESIGN 9.7)', () => {
  it('no carrier- or vendor-facing module requires ticket-facts, and ticket.js has no requires', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js') && /require\([^)]*ticket-facts/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(SRC, p).replace(/\\/g, '/'));
      }
    };
    walk(SRC);
    expect(offenders.sort()).toEqual(['dealers/auto-pick.js', 'scrapers/followup_assist.js']);
  });
  it('a dealer snapshot never carries gate or key fields', () => {
    const ap = fs.readFileSync(path.join(SRC, 'dealers', 'auto-pick.js'), 'utf8');
    expect(ap).not.toMatch(/gateCode|keyLocation/);
  });
});
