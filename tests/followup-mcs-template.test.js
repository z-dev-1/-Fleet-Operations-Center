// tests/followup-mcs-template.test.js — FEAT-6 item 9: the MCS_OUT_OF_SCOPE Slack text parity. The main builder
// (src/scrapers/followup_assist._mcsText) and the renderer preview (renderer autopilot-logic.js mcsPreviewText)
// must produce the same text for the same facts, so the card preview is what the DM carries. No real Slack call.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const A = require('../src/scrapers/followup_assist');
const L = await import('../renderer/src/js/views/autopilot-logic.js');

const FACTS = {
  unit: '324040', vendor: 'COX', ro: '892713265',
  quote: 'DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED. UNIT NEEDS TO BE TOWED TO A DEALERSHIP',
  signals: ['vendor_out_of_scope', 'afp_dealer_referral', 'repair_complete_no', 'reactivation_not_eligible'],
  serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/3175f2e7', refUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/900100',
  dtnaCaseNo: null, downtimeDays: 3, domicile: 'MIMY01',
};

describe('MCS_OUT_OF_SCOPE main/renderer parity', () => {
  it('the main builder and the renderer preview match for the full fixture', () => {
    expect(A._mcsText(FACTS)).toBe(L.mcsPreviewText(FACTS));
  });

  it('and for the variants (no quote, no links, RC-false only, dtna case, long body)', () => {
    const variants = [
      Object.assign({}, FACTS, { quote: null }),
      Object.assign({}, FACTS, { serviceUrl: null, refUrl: null }),
      Object.assign({}, FACTS, { signals: ['is_repair_complete_false'] }),
      Object.assign({}, FACTS, { signals: ['vendor_out_of_scope'], dtnaCaseNo: '15739936', serviceUrl: null, refUrl: null }),
      Object.assign({}, FACTS, { quote: 'x'.repeat(4000) }),
      { unit: '', vendor: '', signals: [] },
    ];
    for (const v of variants) expect(A._mcsText(v), JSON.stringify(v.signals)).toBe(L.mcsPreviewText(v));
  });

  it('the text names the unit, the vendor out-of-scope line, the internal flags and the links; a bad url is dropped', () => {
    const t = A._mcsText(FACTS);
    expect(t).toContain('*324040*');
    expect(t).toContain('out of scope for 1P vendor');
    expect(t).toContain('RO 892713265');
    expect(t).toContain('AFP Dealer Referral executed');
    expect(t).toMatch(/Repair Complete: No/);
    expect(t).toContain('<https://aap-na.corp.amazon.com/v2/service/3175f2e7|AAP WR ↗>');
    expect(t).toContain('<https://volvopg.asist.decisiv.net/fleet/estimates/900100|Decisiv ↗>');
    const bad = A._mcsText(Object.assign({}, FACTS, { serviceUrl: 'javascript:alert(1)', refUrl: 'http://x', dtnaCaseNo: null }));
    expect(bad).not.toContain('Links:');
  });
});
