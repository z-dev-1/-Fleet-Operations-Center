// tests/rt-email-sender.test.js — email-intel [em:xxxxxxxx] line sender resolution (design §7.3, D26).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const SRC = require('../src/repair-timeline/sources');
const B = require('../src/repair-timeline/build');

const NOW = Date.parse('2026-11-30T01:30:00Z');
const EP = { episodeId: 'U9:202611200000', openedAt: Date.parse('2026-11-20T00:00:00Z') };
const LEDGER = { entries: {
  a: { marker: '[em:aaaaaaa1]', messageKey: 'm1', unit: 'U9' },
  b: { marker: '[em:bbbbbbb2]', messageKey: 'm2', unit: 'U9' },
  c: { marker: '[em:ccccccc3]', messageKey: 'm3', unit: 'U9' },
  d: { marker: '[em:ddddddd4]', messageKey: 'm4', unit: 'U9' },
} };
const MESSAGES = { messages: {
  m1: { from: { name: 'Pat Jones', address: 'pat.jones@penske.com' } },
  m2: { from: { name: 'Ops', address: 'ops@amazon.com' } },
  m3: { from: { name: 'Sam Lee' } },
  m4: { from: { address: 'service@mktruck.com' } },
} };
const entries = [
  '11/28 Vendor: unit still waiting on parts (per Pat Jones email 11/28) [em:aaaaaaa1]',
  '11/28 Update: approval sent (per Ops email 11/28) [em:bbbbbbb2]',
  '11/28 Vendor: tech assigned (per Sam Lee email 11/28) [em:ccccccc3]',
  '11/28 Vendor: no ledger entry [em:eeeeeee5]',
];

function cache(loads) {
  return SRC.emailCache({ ledger: LEDGER, loadMessages: () => { loads.n += 1; return MESSAGES; }, dealerName: 'M & K Truck Centers - Dunmore, PA (Volvo)', vendor: 'Volvo (ASIST)' });
}

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('email'); });

describe('emailSenderOf', () => {
  it('external domain -> org label; Amazon -> internal; name-only / no entry -> unresolved; free mail -> Outside sender; dealer match -> dealer name', () => {
    const loads = { n: 0 };
    const c = cache(loads);
    expect(SRC.emailSenderOf('[em:aaaaaaa1]', c)).toEqual({ org: 'Penske', external: true });
    expect(SRC.emailSenderOf('[em:bbbbbbb2]', c)).toEqual({ internal: true });
    expect(SRC.emailSenderOf('[em:ccccccc3]', c)).toEqual({ unresolved: true });
    expect(SRC.emailSenderOf('[em:eeeeeee5]', c)).toEqual({ unresolved: true });
    expect(SRC.emailSenderOf('[em:ddddddd4]', c)).toEqual({ org: 'M&K Dunmore', external: true });
    expect(loads.n).toBe(1);
    const c2 = SRC.emailCache({ ledger: { entries: { x: { marker: '[em:fffffff6]', messageKey: 'm5' } } }, loadMessages: () => ({ messages: { m5: { from: { address: 'x@gmail.com' } } } }) });
    expect(SRC.emailSenderOf('[em:fffffff6]', c2)).toEqual({ org: 'Outside sender', external: true });
  });
  it('manual candidates: external -> dealer_replied with the org and no personal name; Amazon -> email ours; unresolved -> email, owner unchanged', () => {
    const loads = { n: 0 };
    const out = SRC.manualCandidates({ unitId: 'U9', episode: EP, notesEntry: { manualEntries: entries }, manualMeta: [], now: NOW, existing: new Map(), email: cache(loads) });
    expect(out.map((c) => [c.kind, c.source, c.owner, c.actorSide])).toEqual([
      ['dealer_replied', 'email', 'dealer', 'theirs'], ['email', 'email', '', 'ours'], ['email', 'email', '', 'ours'], ['email', 'email', '', 'ours']]);
    expect(out[0].slots.party).toBe('Penske');
    expect(out[0].verification).toBe('Reported');
    for (const c of out) expect(JSON.stringify(c)).not.toMatch(/Pat Jones|Sam Lee|pat\.jones/);
    expect(out[2].evidence.sender).toMatchObject({ unresolved: true });
  });
  it('the messages store is loaded once and not again for an already resolved line (stored in evidence.sender)', () => {
    const loads = { n: 0 };
    const row = { equipmentId: 'U9', lifecycleState: 'Unavailable', created: '2026-11-20T00:00:00Z', workRequestId: 'w9' };
    const ctx = () => ({ now: NOW, force: true, stores: { notesStore: { U9: { manualEntries: [entries[0]] } }, emailLedger: LEDGER, loadEmailMessages: () => { loads.n += 1; return MESSAGES; } } });
    B.buildUnit(row, ctx());
    expect(loads.n).toBe(1);
    B.buildUnit(row, ctx());
    expect(loads.n).toBe(1);
    const ep = S.episodesOf('U9')[0];
    const ev = S.eventsOfEpisode('U9', ep.episodeId).find((e) => e.source === 'email');
    expect(ev).toMatchObject({ kind: 'dealer_replied', headline: 'Penske replied' });
    expect(ev.evidence.sender).toEqual({ org: 'Penske', external: true });
    expect(JSON.stringify(ev)).not.toMatch(/Pat Jones/);
  });
});
