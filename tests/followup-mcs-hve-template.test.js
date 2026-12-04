// tests/followup-mcs-hve-template.test.js — MCS HVE: the Slack text parity. The main builder
// (src/scrapers/followup_assist._hveText) and the renderer preview (autopilot-logic.js hvePreviewText)
// must produce the same text for the same facts, so the card preview is what the DM carries.
// No real Slack call. The MCS_HIGH_VALUE_ESTIMATE comment template is not touched here.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const A = require('../src/scrapers/followup_assist');
const L = await import('../renderer/src/js/views/autopilot-logic.js');
const ANCHOR = new Date(2026, 10, 28, 8, 5).getTime();
const FACTS = {
  unit: '324040', wrId: '3175f2e7-0000-4000-8000-000000000000', source: 'offsite', amount: 45000, anchorAt: ANCHOR, anchorFrom: 'estimate',
  dueAt: ANCHOR, vendor: 'Example Truck Center', component: 'Engine', downtimeDays: 3,
  serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/3175f2e7', refUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/900100',
};
describe('MCS HVE Slack text main/renderer parity', () => {
  it('matches for the full off-site fixture and for the variants', () => {
    const variants = [
      FACTS,
      Object.assign({}, FACTS, { source: 'internal', anchorFrom: 'first_seen', amount: 8400.5 }),
      Object.assign({}, FACTS, { source: 'internal', amount: 1234567 }),
      Object.assign({}, FACTS, { amount: null }),
      Object.assign({}, FACTS, { amount: 0 }),
      Object.assign({}, FACTS, { serviceUrl: null, refUrl: null }),
      Object.assign({}, FACTS, { serviceUrl: 'javascript:alert(1)', refUrl: 'http://x' }),
      Object.assign({}, FACTS, { vendor: '' , downtimeDays: null }),
      Object.assign({}, FACTS, { vendor: 'V'.repeat(300), unit: 'A<B>&C' }),
      Object.assign({}, FACTS, { source: 'internal', anchorAt: null }),
      { unit: '', source: '' },
      {},
    ];
    for (const v of variants) expect(A._hveText(v), JSON.stringify(v)).toBe(L.hvePreviewText(v));
    expect(A._hveText(null)).toBe(L.hvePreviewText(null));
  });
  it('off-site text: unit, vendor, amount, escalated on detection, links, downtime', () => {
    const t = A._hveText(FACTS);
    expect(t).toContain('*324040* \u00B7 Example Truck Center: estimate waiting for approval \u00B7 EST $45,000');
    expect(t).toContain('Off-site estimate, escalated on detection.');
    expect(t).toContain('Escalating to MCS High Value Estimate.');
    expect(t).toContain('<https://aap-na.corp.amazon.com/v2/service/3175f2e7|AAP WR \u2197>');
    expect(t).toContain('<https://volvopg.asist.decisiv.net/fleet/estimates/900100|Decisiv \u2197>');
    expect(t).toContain('Down 3 d.');
    expect(t).not.toMatch(/<@/);
  });
  it('internal text names the 4 h rule and the submitted time; an unknown amount says so; a bad url is dropped', () => {
    const t = A._hveText(Object.assign({}, FACTS, { source: 'internal', amount: null }));
    expect(t).toContain('Internal AAP estimate not approved for 4 h (since 11/28 08:05).');
    expect(t).toContain('amount unknown');
    expect(A._hveText(Object.assign({}, FACTS, { serviceUrl: 'javascript:alert(1)', refUrl: 'http://x' }))).not.toContain('Links:');
    expect(A._hveText(Object.assign({}, FACTS, { amount: 8400.5 }))).toContain('EST $8,400.50');
  });
  it('mrkdwn in the vendor or unit can never mention, link or ping', () => {
    const t = A._hveText(Object.assign({}, FACTS, { unit: '<!channel>', vendor: '<@U123|x>' }));
    expect(t).not.toContain('<!channel>');
    expect(t).not.toContain('<@U123');
  });
  it('the text is capped at 1800 characters', () => {
    expect(A._hveText(Object.assign({}, FACTS, { unit: 'U'.repeat(5000) })).length).toBeLessThanOrEqual(1800);
  });
});
