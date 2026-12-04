import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { fabDealerEmailFallback } from '../renderer/src/js/util/dealer-consumers.js';

const dealer = (over) => Object.assign({ name: "Bergey's Truck Centers - Souderton", email: 'svc@bergeys.example' }, over || {});

describe('orcha-fab dealer email fallback', () => {
  it('offers a UNIQUE dealer that has an email, labelled as a dealer, with the remaining words as body', async () => {
    const c = { byName: async () => ({ ok: true, dealer: dealer(), ambiguous: [] }) };
    const r = await fabDealerEmailFallback(c, ['Bergeys', 'please', 'send', 'the', 'update']);
    expect(r.contact.email).toBe('svc@bergeys.example');
    expect(r.contact.name).toMatch(/dealer, from the locator/);
    expect(typeof r.body).toBe('string');
  });

  it('does not offer an ambiguous match', async () => {
    const c = { byName: async () => ({ ok: true, dealer: null, ambiguous: ['A', 'B'] }) };
    expect(await fabDealerEmailFallback(c, ['Bergeys'])).toBeNull();
  });

  it('does not offer a dealer without an email', async () => {
    const c = { byName: async () => ({ ok: true, dealer: dealer({ email: '  ' }), ambiguous: [] }) };
    expect(await fabDealerEmailFallback(c, ['Bergeys'])).toBeNull();
  });

  it('does nothing when the lookup fails or there are only stop words', async () => {
    expect(await fabDealerEmailFallback({ byName: async () => { throw new Error('x'); } }, ['Bergeys'])).toBeNull();
    let n = 0;
    expect(await fabDealerEmailFallback({ byName: async () => { n++; return { ok: true, dealer: dealer() }; } }, ['the', 'and'])).toBeNull();
    expect(n).toBe(0);
  });

  it('orcha-fab only opens the compose bubble (confirm-before-send stays) from the fallback', () => {
    const src = fs.readFileSync(path.join(__dirname, '../renderer/src/js/components/orcha-fab.js'), 'utf8');
    const i = src.indexOf('fabDealerEmailFallback(dealerClient');
    expect(i).toBeGreaterThan(0);
    expect(src.slice(i, i + 400)).toMatch(/_openEmailCompose\(_dealerHit\.contact/);
  });
});
