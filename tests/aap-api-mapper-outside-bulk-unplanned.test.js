// tests/aap-api-mapper-outside-bulk-unplanned.test.js
// F2 (data-validation audit, B12195/321768): hydration (refreshUnit) found an
// extra open UNPLANNED secondary WR the bulk build doesn't return, and the next
// bulk rebuild dropped it because the bulk counted >=1 open unplanned WR
// (carry rule `unplanned: !(openUnplanned > 0)`). Only planned secondaries had
// the _outsideBulk preserve path; this pins the unplanned equivalent.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
const require = createRequire(import.meta.url);
const M = require('../src/scrapers/aap_api_mapper');

const sec = (id, wrType, extra) => Object.assign({ workRequestId: id, _wrType: wrType, fullConversation: 'conv ' + id }, extra || {});
const ids = (k) => k.secondary.map((s) => s.workRequestId);

// Hydration: refreshUnit result P + open unplanned S; the bulk row had only P.
const bulk1 = { workRequestId: 'P', openUnplanned: 1, _secondaryWRs: [], _plannedWRData: null };
const fr = { workRequestId: 'P', _secondaryWRs: [sec('S', 'unplanned')], _plannedWRData: null };
const hydrate = (fresh, row) => {
  const kept = M.markOutsideBulkPlanned(M.keepPrevSecondaryWRs(fresh, row, { planned: false }), row, { unplanned: true });
  return Object.assign({}, row, { _secondaryWRs: kept.secondary, _plannedWRData: kept.planned });
};

describe('F2: hydration-found open unplanned secondaries survive bulk rebuilds', () => {
  const hydrated = hydrate(fr, bulk1);

  it('(a) hydration tags the unplanned secondary the bulk row lacks _outsideBulk', () => {
    expect(hydrated._secondaryWRs).toHaveLength(1);
    expect(hydrated._secondaryWRs[0]).toMatchObject({ workRequestId: 'S', _wrType: 'unplanned', _outsideBulk: true });
    expect(fr._secondaryWRs[0]._outsideBulk).toBeUndefined();   // input not modified
  });
  it('(a2) an unplanned secondary the bulk row already has is not tagged', () => {
    const b = Object.assign({}, bulk1, { _secondaryWRs: [sec('S', 'unplanned')] });
    const h = hydrate(fr, b);
    expect(h._secondaryWRs[0]._outsideBulk).toBeUndefined();
  });
  it('(b) next bulk rebuild that counted >=1 open unplanned WR (same primary P) keeps S', () => {
    const bulk2 = { workRequestId: 'P', openUnplanned: 1, _secondaryWRs: [], _plannedWRData: null };
    const k = M.keepPrevSecondaryWRs(bulk2, hydrated, { planned: false, unplanned: !(Number(bulk2.openUnplanned) > 0), outsideBulk: true });
    expect(ids(k)).toEqual(['S']);
    expect(k.secondary[0].fullConversation).toBe('conv S');
  });
  it('(c) a bulk rebuild that returns a DIFFERENT primary Q keeps S and never re-adds Q', () => {
    const prev = Object.assign({}, hydrated, { _secondaryWRs: hydrated._secondaryWRs.concat([sec('Q', 'unplanned', { _outsideBulk: true })]) });
    const bulkQ = { workRequestId: 'Q', openUnplanned: 1, _secondaryWRs: [], _plannedWRData: null };
    const k = M.keepPrevSecondaryWRs(bulkQ, prev, { outsideBulk: true });
    expect(ids(k)).toEqual(['S']);
  });
  it('(d) an untagged unplanned entry still drops when unplanned:false', () => {
    const prev = { workRequestId: 'P', _secondaryWRs: [sec('U', 'unplanned')] };
    const k = M.keepPrevSecondaryWRs({ workRequestId: 'P', _secondaryWRs: [] }, prev, { planned: false, unplanned: false, outsideBulk: true });
    expect(ids(k)).toEqual([]);
  });
  it('(e) the next hydration that no longer returns S drops it', () => {
    const fr2 = { workRequestId: 'P', _secondaryWRs: [], _plannedWRData: null, _plannedPassOk: true };
    const h2 = hydrate(fr2, hydrated);
    expect(h2._secondaryWRs).toEqual([]);
  });
  it('(f) two-argument markOutsideBulkPlanned still leaves unplanned entries untagged', () => {
    const kept = M.markOutsideBulkPlanned({ secondary: [sec('S', 'unplanned'), sec('PL', 'planned')], planned: null }, bulk1);
    expect(kept.secondary[0]._outsideBulk).toBeUndefined();
    expect(kept.secondary[1]._outsideBulk).toBe(true);
  });
});

describe('F2: src/window/index.js wiring', () => {
  const src = fs.readFileSync(new URL('../src/window/index.js', import.meta.url), 'utf8');
  it('hydration tags unplanned secondaries too', () => {
    const h = src.indexOf('keepPrevSecondaryWRs(fr, r, { planned: fr._plannedPassOk === false })');
    expect(h).toBeGreaterThan(0);
    const line = src.slice(src.lastIndexOf('\n', h), src.indexOf('\n', h));
    expect(line).toContain('markOutsideBulkPlanned(');
    expect(line).toContain('{ unplanned: true }');
  });
  it('bulk carry-forward keeps tagged entries when the bulk picked a different primary', () => {
    const c = src.indexOf('keepPrevSecondaryWRs(row, p, {');
    expect(c).toBeGreaterThan(0);
    const x = src.indexOf('keepPrevSecondaryWRs(row, p, { outsideBulk: true })');
    expect(x).toBeGreaterThan(c);
  });
});
