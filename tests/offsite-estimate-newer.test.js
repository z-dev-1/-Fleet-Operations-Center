// tests/offsite-estimate-newer.test.js
// F3 (data-validation audit, 320170): the row kept Decisiv estimate 21510464
// in asistSrUrl (what the dealer reply ref reads first) after the WR comments
// named the newer 21518894. Covers the pure helpers (decisivEstimateIdOf,
// alignEstimateRef), the overlayDeepScanFields guard that restored the old
// estimate's notes, the newest-estimate pick in extractOffsiteFromComments, the
// hydration steps (index.js can't be loaded in a unit test, so they are
// replayed from the pure pieces) and static pins on the index.js wiring.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
const require = createRequire(import.meta.url);
const OO = require('../src/utils/offsite-owner');
const mapper = require('../src/scrapers/aap_api_mapper');
const { overlayDeepScanFields } = require('../src/orcha/canonical_runner');
const { replyRefOf } = require('../src/autopilot/offsite-followup');

const HOST = 'https://pssmfleet.decisiv.net';
const EST_A = HOST + '/fleet/estimates/21510464';
const EST_B = HOST + '/fleet/estimates/21518894';
const SR = HOST + '/service_requests/998877';
const DTNA = 'https://dtna.my.site.com/Servicetracker/s/case/500ABCDEFGHIJKLMNO/view';
const WR = 'wr-320170';
const T_OLD = '2026-12-01T23:00:00Z';
const T_NEW = '2026-12-02T02:00:00Z';

const rowOnA = (extra) => Object.assign({
  equipmentId: '320170', workRequestId: WR, _offsiteWrId: WR,
  offsiteShopEventUrl: EST_A, savedOffsiteUrl: EST_A, offsiteShopEvent: 'Fleet Estimate',
  asistSrUrl: EST_A, asistSource: 'estimate', asistLabel: 'Fleet Estimate',
  asistNotes: 'notes from A', asistScrapedAt: T_OLD, offsiteFacts: { est: 'A' },
  offsiteStage: 'repair', offsiteStageDetail: 'In Progress', offsiteStageSince: T_OLD, _stageReadAt: T_OLD,
}, extra || {});
const wo = { id: 'svc-320170', workRequestId: WR, assetDisplayName: '320170', vendor: 'VOLVO',
  scheduledDateTime: Date.parse('2026-11-25T12:00:00Z'), vendorWorkOrderIds: [] };
const detail = (texts) => ({ workRequest: { comments: texts.map((t, i) => ({ timestamp: '2026-12-0' + (1 + Math.min(i, 1)) + 'T0' + i + ':00:00Z', createdBy: 'Vendor', text: t })) } });

// The OFFSITE OWNERSHIP block of the hydration loop (src/window/index.js), same WR.
function hydrateOffsite(r, fr) {
  const frUrl = OO.offsiteUrlOf(fr);
  const rowUrl = OO.offsiteUrlOf(r);
  if (frUrl) {
    if (rowUrl && rowUrl !== frUrl) OO.clearOffsite(r);
    for (const k of ['offsiteShopEventUrl', 'savedOffsiteUrl', 'offsiteShopEvent', 'asistSrUrl', 'asistLabel', 'asistSource']) {
      if (fr[k] != null && fr[k] !== '' && fr[k] !== '--') r[k] = fr[k];
    }
    r._offsiteWrId = fr.workRequestId;
    OO.alignEstimateRef(r);
  }
  // else-branch: comments did not name an offsite -> the row's link is kept
  // (it is stamped to this WR), never wiped.
  return r;
}

describe('decisivEstimateIdOf / alignEstimateRef', () => {
  it('reads the estimate id; non-estimate links give ""', () => {
    expect(OO.decisivEstimateIdOf(EST_B)).toBe('21518894');
    expect(OO.decisivEstimateIdOf(SR)).toBe('');
    expect(OO.decisivEstimateIdOf(DTNA)).toBe('');
    expect(OO.decisivEstimateIdOf('')).toBe('');
    expect(OO.decisivEstimateIdOf(null)).toBe('');
  });
  it('different ids: asistSrUrl follows the link and the old notes are blanked', () => {
    const r = rowOnA({ offsiteShopEventUrl: EST_B, savedOffsiteUrl: EST_B });
    expect(OO.alignEstimateRef(r)).toBe(true);
    expect(r.asistSrUrl).toBe(EST_B);
    expect(r.asistNotes).toBe('');
    expect(r.asistScrapedAt).toBe('');
    expect(r.offsiteFacts).toBe('');
    expect(r.offsiteStage).toBe('repair');   // stage trio untouched
    expect(r._offsiteWrId).toBe(WR);
  });
  it('same id is a no-op', () => {
    const r = rowOnA();
    expect(OO.alignEstimateRef(r)).toBe(false);
    expect(r).toEqual(rowOnA());
  });
  it('SR link + estimate in asistSrUrl is a no-op (enrich resolved the SR)', () => {
    const r = rowOnA({ offsiteShopEventUrl: SR, savedOffsiteUrl: SR });
    expect(OO.alignEstimateRef(r)).toBe(false);
    expect(r.asistSrUrl).toBe(EST_A);
  });
  it('blank asistSrUrl is a no-op', () => {
    const r = rowOnA({ offsiteShopEventUrl: EST_B, savedOffsiteUrl: EST_B, asistSrUrl: '' });
    expect(OO.alignEstimateRef(r)).toBe(false);
    expect(r.asistNotes).toBe('notes from A');
  });
  it('DTNA links are a no-op', () => {
    const r = rowOnA({ offsiteShopEventUrl: DTNA, savedOffsiteUrl: DTNA, asistSrUrl: DTNA });
    expect(OO.alignEstimateRef(r)).toBe(false);
    expect(r.asistSrUrl).toBe(DTNA);
  });
});

describe('overlayDeepScanFields never copies one estimate onto a row naming another', () => {
  it('(a) live row on B (notes cleared) is not given A notes/stage by a newer-read scanned row on A', () => {
    const live = rowOnA({ offsiteShopEventUrl: EST_B, savedOffsiteUrl: EST_B, asistSrUrl: '', asistNotes: '', asistScrapedAt: '',
      offsiteFacts: '', offsiteStage: '', offsiteStageDetail: '', offsiteStageSince: '', _stageReadAt: '' });
    const scanned = rowOnA({ asistScrapedAt: T_NEW, _stageReadAt: T_NEW });
    overlayDeepScanFields([live], [scanned]);
    expect(['', EST_B]).toContain(live.asistSrUrl);
    expect(live.asistNotes).toBe('');
    expect(live.offsiteStage).toBe('');
    expect(replyRefOf(live) && replyRefOf(live).estimateId).not.toBe('21510464');
  });
  it('(b) same link on both sides still copies the newer notes and stage', () => {
    const live = rowOnA();
    const scanned = rowOnA({ asistNotes: 'fresh A notes', asistScrapedAt: T_NEW, offsiteStage: 'ready', _stageReadAt: T_NEW });
    overlayDeepScanFields([live], [scanned]);
    expect(live.asistNotes).toBe('fresh A notes');
    expect(live.offsiteStage).toBe('ready');
  });
});

describe('extractOffsiteFromComments picks the newest estimate', () => {
  it('(d) [A, B, A re-mentioned] -> B', () => {
    const o = mapper.extractOffsiteFromComments(detail(['est ' + EST_A, 'new est ' + EST_B, 'still waiting on ' + EST_A]));
    expect(o.url).toBe(EST_B);
    expect(o.source).toBe('estimate');
  });
  it('last mention wins when it is the highest id', () => {
    expect(mapper.extractOffsiteFromComments(detail([EST_A, EST_B])).url).toBe(EST_B);
  });
  it('a different host is not compared: the last-mentioned host wins', () => {
    const other = 'https://volvopg.asist.decisiv.net/fleet/estimates/100';
    expect(mapper.extractOffsiteFromComments(detail([EST_B, other])).url).toBe(other);
  });
});

describe('hydration: comment-derived current estimate vs the cached one', () => {
  it('(a) cached A, comments name newer B -> row adopts B; replyRefOf = B; A notes blank', () => {
    const fr = mapper.toFleetRow(wo, null, detail(['est ' + EST_A, 'revised est ' + EST_B]));
    expect(OO.offsiteUrlOf(fr)).toBe(EST_B);
    const r = hydrateOffsite(rowOnA(), fr);
    expect(r.offsiteShopEventUrl).toBe(EST_B);
    expect(['', EST_B]).toContain(r.asistSrUrl);   // never left on A
    expect(replyRefOf(r).estimateId).toBe('21518894');
    expect(r.asistNotes).toBe('');
  });
  it('(a2) the split-state row the overlay used to produce (link B, asistSrUrl A) aligns to B', () => {
    const fr = mapper.toFleetRow(wo, null, detail(['revised est ' + EST_B]));
    const r = hydrateOffsite(rowOnA({ offsiteShopEventUrl: EST_B, savedOffsiteUrl: EST_B }), fr);
    expect(replyRefOf(r).estimateId).toBe('21518894');
  });
  it('(b) comments name the same A -> row unchanged', () => {
    const fr = mapper.toFleetRow(wo, null, detail(['est ' + EST_A]));
    const r = hydrateOffsite(rowOnA(), fr);
    expect(r).toEqual(rowOnA());
    expect(replyRefOf(r).estimateId).toBe('21510464');
  });
  it('(c) comments empty / unreadable -> A kept (no wipe)', () => {
    for (const sd of [null, detail([])]) {
      const fr = mapper.toFleetRow(wo, null, sd);
      expect(OO.offsiteUrlOf(fr)).toBe('');
      const r = hydrateOffsite(rowOnA(), fr);
      expect(r).toEqual(rowOnA());
      expect(replyRefOf(r).estimateId).toBe('21510464');
    }
  });
  it('(e) carry-forward: a row already in split state aligns to B', () => {
    const r = rowOnA({ offsiteShopEventUrl: EST_B, savedOffsiteUrl: EST_B });
    OO.alignEstimateRef(r);
    expect(replyRefOf(r).estimateId).toBe('21518894');
  });
});

describe('src/window/index.js wiring', () => {
  const src = fs.readFileSync(new URL('../src/window/index.js', import.meta.url), 'utf8');
  it('hydration OFFSITE OWNERSHIP block calls alignEstimateRef(r)', () => {
    const a = src.indexOf('OFFSITE OWNERSHIP');
    const b = src.indexOf('Persist + push the hydrated rows NOW', a);
    expect(a).toBeGreaterThan(0);
    expect(b).toBeGreaterThan(a);
    expect(src.slice(a, b)).toContain('alignEstimateRef(r);');
  });
  it('bulk carry-forward calls alignEstimateRef(row) inside the same-WR block', () => {
    const a = src.indexOf('const CARRY_WR = OFFSITE_FIELDS;');
    const b = src.indexOf('carry-forward merge skipped', a);
    expect(a).toBeGreaterThan(0);
    expect(src.slice(a, b)).toContain('alignEstimateRef(row);');
  });
});
