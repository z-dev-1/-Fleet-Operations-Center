// tests/rt-dedupe.test.js — dedupe and spans (design §8, MF-6, §28.2; plan item 6).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const DD = require('../src/repair-timeline/dedupe');
const T = require('../src/repair-timeline/templates');

const H = 3600e3;
const D = 24 * H;
const T0 = Date.parse('2026-11-24T15:00:00Z');
let n = 0;
const c = (kind, at, extra) => Object.assign({
  kind, at, atPrecision: 'minute', source: 'decisiv', sourceRef: 'r' + (n++), verification: 'Reported', owner: 'dealer', actorSide: 'theirs', slots: { party: 'M&K Dunmore' }, evidence: {},
}, extra || {});

describe('spans', () => {
  it('three "still backordered" notes 11/24-11/26 -> one span since 11/24, last confirmed 11/26 (3 confirmations)', () => {
    const out = DD.run([c('parts_backorder', T0), c('parts_backorder', T0 + D), c('parts_backorder', T0 + 2 * D)]);
    expect(out.length).toBe(1);
    expect(out[0].span).toMatchObject({ since: T0, lastConfirmedAt: T0 + 2 * D, count: 3, endedAt: null });
    expect(out[0].sortAt).toBe(T0 + 2 * D);
    expect(T.render('parts_backorder', out[0].slots).headline).toBe('Parts backordered \u00b7 since 11/24 \u00b7 last confirmed 11/26 (3 confirmations)');
  });
  it('a new ETA during the span is its own event and the span continues; parts arrived ends it', () => {
    const out = DD.run([
      c('parts_backorder', T0), c('parts_eta', T0 + H, { chain: 'parts_eta', value: '2026-12-01' }), c('parts_backorder', T0 + D),
      c('parts_arrived', T0 + 3 * D, { chain: 'parts_status', value: 'arrived' }), c('parts_backorder', T0 + 5 * D),
    ]);
    const spans = out.filter((e) => e.kind === 'parts_backorder');
    expect(spans.length).toBe(2);
    expect(spans[0].span).toMatchObject({ count: 2, endedAt: T0 + 3 * D });
    expect(spans[0].sortAt).toBe(T0);
    expect(out.filter((e) => e.kind === 'parts_eta').length).toBe(1);
    expect(out.find((e) => e.kind === 'parts_arrived').slots.backorderSince).toBe(T0);
  });
  it('relay status logs fold into one count-only span', () => {
    const out = DD.run([1, 2, 3, 4].map((i) => c('relay_update_posted', T0 + i * D, { source: 'relay', actorSide: 'ours', owner: '' })));
    expect(out.length).toBe(1);
    expect(out[0]).toMatchObject({ kind: 'relay_update_posted', span: { count: 4 } });
  });
});

describe('MF-6 value chains (newest-value rule)', () => {
  it('Repair -> Hold -> Repair gives 3 stage_changed events (a return to an earlier value is new)', () => {
    const out = DD.run([
      c('stage_changed', T0, { chain: 'stage', value: 'repair|waiting' }),
      c('stage_changed', T0 + D, { chain: 'stage', value: 'repair|hold (parts)' }),
      c('stage_changed', T0 + 2 * D, { chain: 'stage', value: 'repair|waiting' }),
    ]);
    expect(out.map((e) => e.kind)).toEqual(['stage_changed', 'stage_changed', 'stage_changed']);
    expect(out[2].prevValue).toBe('repair|hold (parts)');
  });
  it('a claim equal to the newest value is a confirmation; ETR chain gives provided then revised with prev', () => {
    const out = DD.run([
      c('etr_provided', T0, { chain: 'etr', value: '2026-11-25', source: 'relay' }),
      c('etr_provided', T0 + H, { chain: 'etr', value: '2026-11-26' }),
      c('etr_provided', T0 + 2 * D, { chain: 'etr', value: '2026-11-26', source: 'relay' }),
    ]);
    expect(out.map((e) => e.kind)).toEqual(['etr_provided', 'etr_revised']);
    expect(out[1]).toMatchObject({ prevValue: '2026-11-25', newValue: '2026-11-26' });
    expect(out[1].evidence.confirmations).toEqual([{ at: T0 + 2 * D, source: 'relay', party: 'M&K Dunmore' }]);
  });
  it('a repeated parts ETA is held: confirmations make a span on the parts_eta event', () => {
    const out = DD.run([c('parts_eta', T0, { chain: 'parts_eta', value: '2026-10-11' }), c('parts_eta', T0 + D, { chain: 'parts_eta', value: '2026-10-11' })]);
    expect(out.length).toBe(1);
    expect(out[0].span).toMatchObject({ count: 2 });
  });
});

describe('never-merged kinds and other rules', () => {
  it('three asks with no reply between them stay three followup_sent events, each with its own label', () => {
    const out = DD.run([['ETR'], ['CURRENT_STATUS'], ['PARTS_ETA']].map((asks, i) => c('followup_sent', T0 + i * D, { actorSide: 'ours', slots: { asks } })));
    expect(out.length).toBe(3);
    expect(out.map((e) => T.render('followup_sent', e.slots).headline)).toEqual([
      'Follow-up sent \u00b7 asked for ETR', 'Follow-up sent \u00b7 asked for current status', 'Follow-up sent \u00b7 asked for parts ETA']);
  });
  it('ten call facts give ten call_attempt events', () => {
    const out = DD.run(Array.from({ length: 10 }, (_, i) => c('call_attempt', T0 + i * H, { source: 'relay', actorSide: 'ours', slots: { outcome: 'voicemail' } })));
    expect(out.length).toBe(10);
  });
  it('same ref is one event; an Uptime repost (other author, within 72 h) confirms; a later credible completion confirms the first', () => {
    const out = DD.run([
      c('dealer_replied', T0, { sourceRef: 'dn:a', norm: 'parts have arrived and repairs will begin next week', authorKey: 'd' }),
      c('dealer_replied', T0 + H, { sourceRef: 'dn:b', norm: 'parts have arrived and repairs will begin next week', authorKey: 'u' }),
      c('dealer_replied', T0 + 4 * D, { sourceRef: 'dn:c', norm: 'parts have arrived and repairs will begin next week', authorKey: 'u' }),
      c('dealer_replied', T0 + 5 * D, { sourceRef: 'dn:c' }),
      c('repair_complete', T0 + 6 * D), c('repair_complete', T0 + 6 * D + H),
    ]);
    expect(out.filter((e) => e.kind === 'dealer_replied').map((e) => e.sourceRef)).toEqual(['dn:a', 'dn:c']);
    expect(out[0].evidence.confirmations.length).toBe(1);
    expect(out.filter((e) => e.kind === 'repair_complete').length).toBe(1);
  });
});
