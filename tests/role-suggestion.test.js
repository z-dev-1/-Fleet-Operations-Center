// Slice 12: pure role suggestion (DESIGN 13, AC-19). Probe-shaped synthetic fixtures; no IO.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { suggestRole } = require('../src/slack/role-suggestion');
const F = require('./fixtures/contacts/probe-shaped-contacts');

const CTX = { ownTeamId: F.OWN, mappings: { carrierDomains: {}, vendorDomains: {} }, fleetOperators: ['SAPB', 'TUZR'], fleetDomiciles: ['ABE40', 'PHL40'], mentions: {} };

describe('suggestRole on probe-shaped contacts', () => {
  it('Amazon employees are internal/high; MCS/ROC titles carry an MCS alternative, never as the primary', () => {
    expect(F.amazonEmployees).toHaveLength(28);
    for (const { contact, expect: e } of F.amazonEmployees) {
      const r = suggestRole(contact, CTX);
      expect(r.role).toBe('internal');
      expect(r.confidence).toBe('high');
      if (e.alt) expect(r.alt).toEqual({ role: 'mcs', reason: 'title mentions MCS/ROC' });
      else expect(r.alt).toBeUndefined();
    }
  });

  it('Slack Connect carriers are carrier/medium with the company', () => {
    for (const { contact, expect: e } of F.carriers) {
      const r = suggestRole(contact, CTX);
      expect(r).toMatchObject({ role: 'carrier', confidence: 'medium', company: e.company });
    }
  });

  it('a repair/dealer shop in Slack Connect is vendor/medium', () => {
    expect(suggestRole(F.vendor.contact, CTX)).toMatchObject({ role: 'vendor', confidence: 'medium', company: 'Ta Petro' });
  });

  it('bots are hidden, deactivated and not-found people are archived', () => {
    for (const { contact } of F.bots) expect(suggestRole(contact, CTX)).toMatchObject({ role: 'hide', confidence: 'high' });
    for (const { contact } of F.deactivated) expect(suggestRole(contact, CTX)).toMatchObject({ role: 'archive', confidence: 'high' });
    for (const { contact } of F.notFound) expect(suggestRole(contact, CTX)).toMatchObject({ role: 'archive', confidence: 'high' });
  });

  it('a gmail-only person gets no role, and a stranger with no data is a low-confidence carrier', () => {
    const g = suggestRole(F.gmailOnly.contact, CTX);
    expect(g.role).toBeNull();
    expect(g.signals).toContain('free-mail');
    expect(suggestRole(F.stranger.contact, CTX)).toMatchObject({ role: 'carrier', confidence: 'low' });
    expect(suggestRole(F.stranger.contact, CTX).reasons).toContain('no profile data');
  });
});

describe('suggestRole rules', () => {
  it('a mapped company or domain wins over keywords (high)', () => {
    const ctx = Object.assign({}, CTX, { mappings: { carrierDomains: { 'petro.example': 'Ta Petro' }, vendorDomains: {} } });
    const c = Object.assign({}, F.vendor.contact, { email: 'x@petro.example' });
    expect(suggestRole(c, ctx)).toMatchObject({ role: 'carrier', confidence: 'high' });
  });

  it('an Amazon address on a guest account is internal/medium', () => {
    const r = suggestRole({ email: 'g@amazon.com', slackTeamId: F.OWN, slackFlags: { guest: true } }, CTX);
    expect(r).toMatchObject({ role: 'internal', confidence: 'medium' });
  });

  it('message mentions give a scope hint (only known operators and sites) and lift a low carrier to medium', () => {
    const ctx = Object.assign({}, CTX, { mentions: { operators: ['sapb', 'ZZZZ'], domiciles: ['ABE40'] } });
    const r = suggestRole(F.stranger.contact, ctx);
    expect(r.scopeHint).toEqual({ operators: ['SAPB'], domiciles: ['ABE40'] });
    expect(r.confidence).toBe('medium');
    // mentions alone never decide a role
    expect(suggestRole(F.gmailOnly.contact, ctx).role).toBeNull();
  });

  it('contacts that already have a role are never second-guessed', () => {
    const r = suggestRole(Object.assign({}, F.amazonEmployees[0].contact, { identityType: 'mcs' }), CTX);
    expect(r.role).toBeNull();
  });

  it('is pure: the input is not changed and no identity or permission values are produced (AC-19)', () => {
    const c = JSON.parse(JSON.stringify(F.carriers[0].contact));
    const copy = JSON.parse(JSON.stringify(c));
    const r = suggestRole(c, CTX);
    expect(c).toEqual(copy);
    for (const k of ['identityType', 'lifecyclePermission', 'createWrPermission', 'coverMe', 'autoReply', 'operators', 'domiciles']) {
      expect(r).not.toHaveProperty(k);
    }
    const src = fs.readFileSync(require.resolve('../src/slack/role-suggestion.js'), 'utf8');
    expect(src).not.toMatch(/require\(/);
    expect(src).not.toMatch(/\.(save|upsert|update)\(/);
  });
});
