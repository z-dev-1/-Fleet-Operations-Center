// tests/followup-commitments.test.js — the deterministic commitment parser, the 5-business-day
// bound, activation and the AI-fallback validator (design §B7.3).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const C = require('../src/autopilot/fu-commitments');
const T = require('../src/autopilot/fu-timing');

const at = (d, h = 10, m = 0, mo = 10) => new Date(2026, mo, d, h, m).getTime();
const msg = (text, t = at(25), side = 'dealer', source = 'decisiv') => ({ text, at: t, side, source });
const parse = (m) => C.parseCommitments([m], { now: at(28), unit: 'U100' });
const dueOf = (m) => { const r = parse(m).commitments; return r.length ? r[0].dueAt : null; };

describe('parser table (Wed 11/25 10:00 unless noted)', () => {
  const rows = [
    ['will update tomorrow', at(25), at(26, 17), 'update'],
    ['We will follow up Thursday', at(25), at(26, 17), 'follow_up'],
    ['follow up Thursday', at(25), at(26, 17), 'call'],
    ['advised checking back in on Wednesday', at(23), at(25, 17), 'call'],
    ['tech will look at it Monday', at(25), at(30, 17), 'work'],
    ['parts arrive Wednesday, will advise', at(23), at(25, 17), 'work'],
    ['call back after 2pm', at(25), at(25, 14), 'call'],
    ['update by EOD', at(25), at(25, 17), 'update'],
  ];
  for (const [text, t, due, kind] of rows) {
    it(JSON.stringify(text) + ' -> ' + new Date(due).toString().slice(0, 21), () => {
      const r = parse(msg(text, t)).commitments;
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ dueAt: due, kind, via: 'parser', side: 'dealer' });
      expect(r[0].msgKey).toMatch(/^U100\|dealer\|\d+\|[0-9a-f]{40}$/);
    });
  }
  it('"will update when possible" -> none and no AI fallback', () => {
    const r = parse(msg('will update when possible'));
    expect(r.commitments).toEqual([]);
    expect(r.pendingAi).toEqual([]);
  });
  it('"will advise" without a date -> a pendingAi entry', () => {
    const r = parse(msg('Waiting on the supplier, will advise'));
    expect(r.commitments).toEqual([]);
    expect(r.pendingAi).toHaveLength(1);
  });
  it('"tomorrow" on a Friday -> Monday; a Relay vendor "follow up Thursday" on Mon 11/23 -> Thu 11/26', () => {
    expect(dueOf(msg('will update tomorrow', at(27)))).toBe(at(30, 17));
    const r = parse(msg('VAS will follow up Thursday', at(23), 'vendor', 'relay')).commitments[0];
    expect(r).toMatchObject({ dueAt: at(26, 17), source: 'relay', side: 'vendor' });
  });
  it('Amazon-side and unknown-side text is never a commitment', () => {
    expect(parse(msg('will update tomorrow', at(25), 'amazon')).commitments).toEqual([]);
    expect(parse(msg('will update tomorrow', at(25), 'unknown')).commitments).toEqual([]);
  });
  it('the snippet is redacted and <= 160 chars', () => {
    const c = parse(msg('Call me at 555-123-4567 or pat@example.com, $1,200 approved; will update tomorrow')).commitments[0];
    expect(c.text.length).toBeLessThanOrEqual(160);
    expect(c.text).not.toMatch(/555|@|\$/);
  });
});

describe('the 5-business-day bound', () => {
  it('"parts arriving 12/18" on Fri 11/20 -> no commitment, partsEtas [12/18]', () => {
    const r = parse(msg('parts arriving 12/18', at(20)));
    expect(r.commitments).toEqual([]);
    expect(r.partsEtas.map((p) => p.ymd)).toEqual(['2026-12-18']);
    expect(r.pendingAi).toEqual([]);
  });
  it('"will update 12/15" on Wed 11/25 -> none (beyond the bound, not an arrival)', () => {
    const r = parse(msg('will update 12/15'));
    expect(r.commitments).toEqual([]);
    expect(r.partsEtas).toEqual([]);
  });
  it('"parts arrive Monday" on Wed 11/25 -> work commitment Mon 11/30 17:00 and partsEtas [11/30]', () => {
    const r = parse(msg('parts arrive Monday'));
    expect(r.commitments[0]).toMatchObject({ kind: 'work', dueAt: at(30, 17) });
    expect(r.partsEtas.map((p) => p.ymd)).toEqual(['2026-11-30']);
  });
  it('dueAt exactly at addBusinessDays(at, 5) 17:00 is accepted, one day later rejected', () => {
    expect(C.boundOf(at(25))).toBe(at(2, 17, 0, 11));
    expect(dueOf(msg('will update 12/2'))).toBe(at(2, 17, 0, 11));
    expect(dueOf(msg('will update 12/3'))).toBe(null);
  });
});

describe('activeCommitment', () => {
  const c1 = { at: at(25), dueAt: at(26, 17), side: 'dealer' };
  it('active until a newer update; the carrying message itself does not clear it; grace 3 h', () => {
    expect(C.activeCommitment([c1], at(25), at(26))).toMatchObject({ dueAt: at(26, 17), graceUntil: at(26, 20) });
    expect(C.activeCommitment([c1], at(26, 9), at(26))).toBe(null);
  });
  it('a newer commitment replaces it; due_at NULL rows are never active', () => {
    const c2 = { at: at(26), dueAt: at(27, 17) };
    expect(C.activeCommitment([c1, c2], at(26), at(26, 11)).dueAt).toBe(at(27, 17));
    expect(C.activeCommitment([{ at: at(25), due_at: null }], null, at(26))).toBe(null);
  });
  it('a commitment overrides the 2-day STATUS CHECK (through etrTiming)', () => {
    const active = C.activeCommitment([c1], at(25), at(26, 9));
    expect(T.etrTiming({ now: at(26, 9), etrYmd: '2026-12-10', lastDealerAt: at(20), commitment: active }).reason).toBe('COMMITMENT_PENDING');
    expect(T.etrTiming({ now: at(26, 9), etrYmd: '2026-12-10', lastDealerAt: at(20) }).template).toBe('STATUS_CHECK');
  });
  it('resolveDue resolves relative phrases against the message time', () => {
    expect(C.resolveDue('tomorrow', at(27))).toBe(at(30, 17));
    expect(C.resolveDue('next week', at(25))).toBe(at(30, 17));
    expect(C.resolveDue('in 2 business days', at(27))).toBe(at(1, 17, 0, 11));
    expect(C.resolveDue('when possible', at(25))).toBe(null);
  });
});

describe('validateAiCommitment (AI fallback)', () => {
  const m = { text: 'Shop said they should have news by Friday', at: at(25), side: 'dealer', source: 'decisiv', msgKey: 'k' };
  it('confidence 0.5 ignored; 0.8 with a valid snippet accepted', () => {
    expect(C.validateAiCommitment({ dueDate: '2026-11-27', confidence: 0.5, snippet: 'news by Friday' }, m)).toBe(null);
    expect(C.validateAiCommitment({ dueDate: '2026-11-27', confidence: 0.8, snippet: 'news by Friday' }, m)).toMatchObject({ via: 'ai', dueAt: at(27, 17), confidence: 0.8 });
  });
  it('snippet not in the text rejected; a date beyond the bound (and > 14 d) rejected', () => {
    expect(C.validateAiCommitment({ dueDate: '2026-11-27', confidence: 0.9, snippet: 'next Friday at noon' }, m)).toBe(null);
    expect(C.validateAiCommitment({ dueDate: '2026-12-03', confidence: 0.9, snippet: 'news by Friday' }, m)).toBe(null);
    expect(C.validateAiCommitment({ dueDate: '2026-12-15', confidence: 0.9, snippet: 'news by Friday' }, m)).toBe(null);
    expect(C.validateAiCommitment({ dueDate: '2026-11-24', confidence: 0.9, snippet: 'news by Friday' }, m)).toBe(null);
  });
});
