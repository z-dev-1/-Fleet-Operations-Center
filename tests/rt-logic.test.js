// tests/rt-logic.test.js — pure Repair Timeline markup (renderer/src/js/views/repair-timeline-logic.js):
// legacy builder with redaction, raw data-entry, Manual · Amazon (D13), closed-episode read-only
// markup (MF-12), short vs full party names (§28.5), the import rule (MF-8).
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as L from '../renderer/src/js/views/repair-timeline-logic.js';
import { createMiniDocument } from './fixtures/mini-dom.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parse = (html) => { const d = createMiniDocument(); d.body.innerHTML = html; return d; };
const AT = new Date(2026, 10, 29, 15, 43).getTime();
const ev = (over) => Object.assign({ id: 'rt_a1', kind: 'followup_sent', at: AT, atPrecision: 'minute', source: 'decisiv', sourceLabel: 'Fleet Ops (Decisiv)',
  verification: 'Completed action', owner: 'dealer', ownerLabel: 'M&K Dunmore', actorSide: 'ours', headline: 'Follow-up sent \u00b7 asked for ETR and current status',
  context: '', span: null, evidence: { confirmations: [], text: 'Please provide update on current status of repairs', channel: 'decisiv' }, readOnly: false }, over || {});

describe('MF-8: imports', () => {
  it('imports only ../util/redact.js and ./id-links.js', () => {
    const src = fs.readFileSync(path.join(ROOT, 'renderer/src/js/views/repair-timeline-logic.js'), 'utf8');
    const specs = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(specs.sort()).toEqual(['../util/redact.js', './id-links.js']);
  });
});

describe('legacyItemsHtml (single legacy builder, §15.3/§15.6)', () => {
  const text = '11/18 - John Smith - called back, parts ordered\n11/19 - Requested an update from the vendor on the ETA\n11/20 - [no update logged]\nshort';
  it('redacts the displayed text, keeps the raw line in data-entry, and drops only the length / [no update logged] lines', () => {
    const r = L.legacyItemsHtml(text);
    expect(r.count).toBe(2);
    const d = parse(r.html);
    const items = d.querySelectorAll('.dp-tl3-item');
    expect(items.length).toBe(2);
    expect(items[0].textContent).not.toContain('John Smith');
    expect(items[0].querySelector('.dp-tl3-text').textContent).toBe('called back, parts ordered');
    expect(decodeURIComponent(items[0].getAttribute('data-entry'))).toBe('11/18 - John Smith - called back, parts ordered');
    // The old "requested + update + vendor" filter is gone (brief decision 4).
    expect(items[1].textContent).toContain('Requested an update from the vendor');
    expect(items[0].querySelector('.dp-tl3-hide-btn')).toBeTruthy();
  });
  it('archived lines render read-only as "Orcha (archived)"', () => {
    const d = parse(L.legacyItemsHtml('09/09 - Dealer confirmed repairs complete', { archived: true }).html);
    expect(d.querySelector('.dp-rt-ev--archived .dp-rt-ev__meta').textContent).toBe('Orcha (archived)');
    expect(d.querySelector('.dp-tl3-hide-btn')).toBeNull();
  });
  it('legacyGroupHtml collapses non-manual lines as "Earlier Orcha notes (N)" (D2)', () => {
    const d = parse(L.legacyGroupHtml([{ md: '11/29', text: 'Dealer closed', raw: '11/29 - Dealer closed' }]));
    expect(d.querySelector('details.dp-rt-legacy summary').textContent).toBe('Earlier Orcha notes (1)');
    expect(parse(L.legacyGroupHtml([])).querySelector('details').hidden).toBe(true);
  });
  it('parseLegacyLine', () => {
    expect(L.parseLegacyLine('11/29 - Dealer closed')).toEqual({ md: '11/29', text: 'Dealer closed' });
    expect(L.parseLegacyLine('no date')).toBeNull();
  });
});

describe('eventItemHtml (§15.2)', () => {
  it('structured event: data-ev, no data-entry, class marker, our-action tag, short party in the meta line', () => {
    const d = parse(L.eventItemHtml(ev({ ownerLabel: 'M & K Truck Centers - Dunmore, PA (Volvo)' })));
    const it2 = d.querySelector('.dp-tl3-item');
    expect(it2.getAttribute('data-ev')).toBe('rt_a1');
    expect(it2.hasAttribute('data-entry')).toBe(false);
    expect(it2.classList.contains('dp-rt-ev--action')).toBe(true);
    expect(d.querySelector('.dp-rt-ev__when').textContent).toBe('Nov 29 \u00b7 3:43 PM');
    // Redaction keeps hyphenated words ("Follow-up" is not a "Name - " header).
    expect(d.querySelector('.dp-rt-ev__head').textContent).toBe('Follow-up sent \u00b7 asked for ETR and current status');
    const meta = d.querySelector('.dp-rt-ev__meta').textContent;
    expect(meta).toContain('Our action');
    expect(meta).toContain('Waiting on M&K Dunmore');
    expect(meta).not.toContain('Truck Centers');
    expect(d.querySelector('.dp-tl3-edit-btn')).toBeTruthy();
    expect(d.querySelector('.dp-rt-ev__more').hidden).toBe(true);
    expect(d.querySelector('.dp-rt-ev__more').textContent).toContain('Please provide update');
  });
  it('manual event: "Manual · Amazon" (D13), raw data-entry, date-only when, displayed text redacted', () => {
    const raw = '11/27 - Mary Jones - dealer lost power, check back 11/30';
    const d = parse(L.eventItemHtml(ev({ id: 'rt_m1', kind: 'manual', source: 'manual', sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual',
      atPrecision: 'date', headline: 'Mary Jones - dealer lost power, check back 11/30', entry: raw, ownerLabel: '' })));
    const it2 = d.querySelector('.dp-tl3-item');
    expect(decodeURIComponent(it2.getAttribute('data-entry'))).toBe(raw);
    expect(it2.classList.contains('dp-rt-ev--manual')).toBe(true);
    expect(d.querySelector('.dp-rt-ev__meta').textContent).toBe('Manual \u00b7 Amazon');
    expect(d.querySelector('.dp-rt-ev__when').textContent).toBe('Nov 29');
    expect(d.querySelector('.dp-rt-ev__head').textContent).not.toContain('Mary Jones');
  });
  it('MF-12: closed-episode (readOnly) manual and email events have no ✏ / ✕', () => {
    const man = ev({ kind: 'manual', source: 'manual', verification: 'Manual', entry: '11/02 - x note', readOnly: true });
    const d = parse(L.eventListHtml([man, ev({ id: 'rt_e1', source: 'email', verification: 'Reported', entry: '11/03 - mail', readOnly: true })]));
    expect(d.querySelectorAll('.dp-tl3-item').length).toBe(2);
    expect(d.querySelector('.dp-tl3-edit-btn')).toBeNull();
    expect(d.querySelector('.dp-tl3-hide-btn')).toBeNull();
    expect(d.querySelector('.dp-rt-details-btn')).toBeTruthy();
    expect(parse(L.eventItemHtml(ev(), { readOnly: true })).querySelector('.dp-tl3-hide-btn')).toBeNull();
  });
  it('expandedHtml links only safe hosts', () => {
    const html = L.expandedHtml(ev(), { refs: [{ label: 'Decisiv case', url: 'https://volvopg.asist.decisiv.net/fleet/estimates/1' }, { label: 'Bad', url: 'javascript:alert(1)' }] });
    const d = parse(html);
    expect(d.querySelectorAll('[data-id-link]').length).toBe(1);
    expect(html).toContain('Bad');
  });
  it('a 300-character edited headline is kept whole in the markup (the 2-line clamp is CSS)', () => {
    const long = 'x'.repeat(300);
    expect(parse(L.eventItemHtml(ev({ headline: long }))).querySelector('.dp-rt-ev__head').textContent).toBe(long);
  });
});

describe('shortParty (§28.5)', () => {
  it('short names for event lines; idempotent on labels', () => {
    expect(L.shortParty('M & K Truck Centers - Dunmore, PA (Volvo)')).toBe('M&K Dunmore');
    expect(L.shortParty('M&K Dunmore')).toBe('M&K Dunmore');
    expect(L.shortParty('Uptime Center')).toBe('Uptime Center');
    expect(L.shortParty('')).toBe('');
  });
});

describe('Status block (§5)', () => {
  const rt = { episode: { episodeId: '320170:x' }, reason: null, status: {
    topLine: '3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown', next: 'Unknown', situation: { text: 'Unit at ABE40 awaiting tow.' },
    weOwe: [{ key: 'correct', text: 'correct AAP status', blocking: false }],
    lines: { header: 'Waiting on: Uptime Center (tow assignment) since 11/26 \u00b7 We owe: correct AAP status', lastOurs: 'Last by us: Tow requested 11/26 (Decisiv)' },
    location: { cls: 'AT_YARD', source: 'AAP geofence', fixAt: AT }, notesReadAt: AT } };
  it('Reason → Status → Work Done inside one .dp-wo-cause-block, Draft correction for "correct AAP status"', () => {
    const d = parse(L.causeBlockHtml({ level2: 'Air Bags and Interior Safety Equipment', correction: 'L1: Replaced; L2: Reset airbag module' }, rt, { now: AT }));
    const blocks = d.querySelectorAll('.dp-wo-cause-block');
    expect(blocks.length).toBe(1);
    const labels = blocks[0].querySelectorAll('.dp-wo-cause__label').map((n) => n.textContent);
    expect(labels).toEqual(['Reason:', 'Status:', 'Work Done:']);
    expect(d.querySelector('.dp-st-top').textContent).toBe('3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown');
    expect(d.querySelector('[data-rt-draft-correction]')).toBeTruthy();
    expect(d.querySelector('.dp-st-muted').textContent).toContain('Location: at yard (AAP geofence');
  });
  it('no payload: Reason only, "Reason: Unknown" instead of a missing line', () => {
    const d = parse(L.causeBlockHtml({}, null));
    expect(d.querySelector('.dp-wo-cause').textContent).toBe('Reason: Unknown');
    expect(d.querySelector('.dp-wo-status')).toBeNull();
  });
  it('ETR missed is highlighted; correction draft text names the yard and the short dealer', () => {
    const d = parse(L.statusBlockHtml({ episode: {}, status: { topLine: '67 days OOS \u00b7 Repair \u00b7 ETR 11/23 missed', lines: {} } }));
    expect(d.querySelector('.dp-st-bad').textContent).toBe('ETR 11/23 missed');
    expect(L.correctionDraftText({ equipmentId: '320170', geofence: 'ABE40', dealerName: 'M & K Truck Centers - Dunmore, PA (Volvo)' }))
      .toBe('Correction: unit 320170 has not been repaired. It is still at ABE40 awaiting tow to M&K Dunmore (no dealer check-in recorded).');
  });
  it('Show more button: remaining count, hidden when done, capped at 200', () => {
    expect(parse(L.moreButtonHtml(5, 17)).querySelector('.dp-rt-more').textContent).toBe('Show more (12)');
    expect(parse(L.moreButtonHtml(5, 5)).querySelector('.dp-rt-more').hidden).toBe(true);
    expect(parse(L.moreButtonHtml(200, 300)).querySelector('.dp-rt-more').textContent).toBe('Open History for older entries');
  });
});
