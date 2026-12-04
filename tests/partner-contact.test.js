import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-partner-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const store = require('../src/store');
const cb = require('../src/services/contact-book');
const partner = require('../src/dealers/partner-contact');
const { validateCarrierFields } = require('../src/ipc/contacts');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UNIT = { operator: 'TUZR', domicileSite: 'ABE40' };
const carrier = (id, over) => Object.assign({ id, name: id, identityType: 'carrier', enabled: true, scopeVersion: 2, operators: ['TUZR'], domiciles: ['ABE40'] }, over || {});

beforeEach(() => { store.save('contacts', []); store.save('contactAuditLog', []); });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('partnerContactFor', () => {
  it('a scope match picks the primary contact, with a formatted phone and tel', () => {
    const r = partner.partnerContactFor(UNIT, [
      carrier('Pat', { phone: '+12155550001' }),
      carrier('Primary', { phone: '+12155550002', primaryForTickets: true }),
      carrier('Elsewhere', { operators: ['OTHR'], primaryForTickets: true, phone: '+12155550003' }),
    ]);
    expect(r).toEqual({ text: 'Primary \u2013 (215) 555-0002', tel: '+12155550002', note: '' });
  });

  it('without a primary it prefers a phone-bearing contact and notes the number of matches', () => {
    const r = partner.partnerContactFor(UNIT, [carrier('NoPhone', { updatedAt: '2026-02-01T00:00:00Z' }), carrier('HasPhone', { phone: '+12155550004', updatedAt: '2026-01-01T00:00:00Z' })]);
    expect(r.text).toBe('HasPhone \u2013 (215) 555-0004');
    expect(r.note).toBe('2 contacts match. Set a primary in People');
  });

  it('then the most recently active; the newest primary wins and several primaries are noted', () => {
    const a = carrier('A', { lastInboundAt: '2026-01-01T00:00:00Z' });
    const b = carrier('B', { lastInboundAt: '2026-03-01T00:00:00Z' });
    expect(partner.partnerContactFor(UNIT, [a, b]).text).toBe('B');
    const p1 = carrier('P1', { primaryForTickets: true, locks: { primaryForTickets: { at: '2026-01-01T00:00:00Z' } } });
    const p2 = carrier('P2', { primaryForTickets: true, locks: { primaryForTickets: { at: '2026-02-01T00:00:00Z' } } });
    const r = partner.partnerContactFor(UNIT, [p1, p2]);
    expect(r.text).toBe('P2');
    expect(r.note).toBe('2 primaries match. Check People');
  });

  it('no match gives [none on file] and a note naming the carrier and site; disabled and non-carriers are ignored', () => {
    const r = partner.partnerContactFor(UNIT, [carrier('Off', { enabled: false }), carrier('Vend', { identityType: 'vendor' }), carrier('Far', { domiciles: ['AVP40'] })]);
    expect(r).toEqual({ text: '[none on file]', tel: null, note: 'Add a carrier contact for TUZR at ABE40 in People' });
  });

  it('a legacy carrier (no scopeVersion) is evaluated with the legacy rule', () => {
    const legacy = { id: 'L', name: 'Legacy', identityType: 'carrier', operators: ['TUZR'] };
    expect(partner.partnerContactFor({ operator: 'TUZR', domicileSite: 'ZZZ99' }, [legacy]).text).toBe('Legacy');
    expect(partner.partnerContactFor({ operator: 'OTHR', domicileSite: 'ZZZ99' }, [legacy]).text).toBe('[none on file]');
  });

  it('an unusual stored phone shows as stored; a bad one is dropped', () => {
    expect(partner.partnerContactFor(UNIT, [carrier('Intl', { phone: '+442071838750' })]).tel).toBe('+442071838750');
    expect(partner.partnerContactFor(UNIT, [carrier('Bad', { phone: '12' })])).toEqual({ text: 'Bad', tel: null, note: '' });
  });
});

describe('phone validation (contacts:add / contacts:update)', () => {
  it('normalizePhone stores E.164 for 10 digits and 1 + 10 digits; 7..16 digits otherwise', () => {
    expect(partner.normalizePhone('(215) 555-1234')).toMatchObject({ ok: true, e164: '+12155551234' });
    expect(partner.normalizePhone('1-215-555-1234').e164).toBe('+12155551234');
    expect(partner.normalizePhone('+44 20 7183 8750').e164).toBe('+442071838750');
    expect(partner.normalizePhone('555-1234').e164).toBe('+5551234');
    for (const bad of ['123456', '12345678901234567', 'abc', '', 5]) expect(partner.normalizePhone(bad).ok).toBe(false);
    expect(partner.formatPhone('+12155551234')).toBe('(215) 555-1234');
  });

  it('a carrier phone is normalized, blank clears it, and a bad one is INVALID_INPUT field phone', () => {
    expect(validateCarrierFields({ identityType: 'carrier', phone: '215.555.1234' }, null).contact.phone).toBe('+12155551234');
    expect(validateCarrierFields({ identityType: 'carrier', phone: '  ' }, null).contact.phone).toBe('');
    expect(validateCarrierFields({ identityType: 'carrier', phone: '12' }, null).error).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'phone' });
    expect(validateCarrierFields({ id: 'a', phone: '12' }, { id: 'a', identityType: 'carrier' }).error.field).toBe('phone');
    // Other identities keep their free-form phone untouched.
    expect(validateCarrierFields({ identityType: 'vendor', phone: 'shop 555' }, null).contact.phone).toBe('shop 555');
  });

  it('primaryForTickets must be a boolean and only a carrier can hold it', () => {
    expect(validateCarrierFields({ identityType: 'carrier', primaryForTickets: 'yes' }, null).error.field).toBe('primaryForTickets');
    expect(validateCarrierFields({ identityType: 'vendor', primaryForTickets: true }, null).error.field).toBe('primaryForTickets');
    expect(validateCarrierFields({ identityType: 'carrier', primaryForTickets: true }, null).contact.primaryForTickets).toBe(true);
    expect(validateCarrierFields({ identityType: 'vendor', primaryForTickets: false }, null).error).toBeUndefined();
  });
});

describe('carrier phone and primary flag are operator-only and locked', () => {
  it('automation cannot set phone or primaryForTickets; an operator write locks them', () => {
    cb.upsert({ id: 'a', slackId: 'UA', identityType: 'carrier' });
    cb.upsert({ id: 'a', phone: '+12155550000', primaryForTickets: true }, { operator: false, via: 'backfill' });
    expect(store.load('contacts', [])[0].phone).toBeFalsy();
    expect(store.load('contacts', [])[0].primaryForTickets).toBeFalsy();
    cb.upsert({ id: 'a', phone: '+12155551234', primaryForTickets: true }, { operator: true, via: 'edit' });
    const c = store.load('contacts', [])[0];
    expect(c.locks.phone).toBeTruthy();
    expect(c.locks.primaryForTickets.at).toBeTruthy();
    // A different Slack phone becomes a suggestion, not a write.
    cb.upsert({ id: 'a', phone: '+19995550000' }, { operator: false, via: 'recheck' });
    expect(store.load('contacts', [])[0].phone).toBe('+12155551234');
  });
});

describe('privacy containment', () => {
  it('only partner-contact, the People UI and the editor read people phones: no AI, memory or FAS-evidence reader', () => {
    for (const f of ['src/ai/memory.js', 'src/orcha/fas/evidence.js', 'src/orcha/fas/tool-registry.js', 'src/ipc/ai.js']) {
      const p = path.join(ROOT, f);
      if (!fs.existsSync(p)) continue;
      expect(fs.readFileSync(p, 'utf8'), f).not.toMatch(/slackPhone|primaryForTickets/);
    }
    const ctx = fs.readFileSync(path.join(ROOT, 'src/orcha/ai-context.js'), 'utf8');
    expect(ctx).not.toMatch(/slackPhone/);
    expect(ctx).toMatch(/c\.phone && \(isDealer \|\| c\.type === 'domicile'\)/);   // a people contact's phone never enters a prompt
  });
});
