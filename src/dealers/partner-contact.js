'use strict';
/**
 * dealers/partner-contact.js — the carrier partner contact for a unit (DESIGN 19). Pure apart from a lazy
 * sender-profiles lookup (injectable as opts.profileOf / opts.inScope for tests).
 *
 *   partnerContactFor(unit, contacts, opts?) -> { text, tel, note }
 *   normalizePhone(raw) -> { ok, e164?, digits? }   carrier phone storage format
 *   formatPhone(e164) -> '(xxx) xxx-xxxx' for 10-digit numbers, else the stored value
 *
 * Phones are read only here, in the People UI and in the contact editor. They never go into AI prompts, memory or logs.
 */

/** Stored as +1XXXXXXXXXX for a 10-digit US/CA number or 11 digits starting with 1; otherwise the cleaned digits with a leading +. 7..16 digits. */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return { ok: false };
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 16) return { ok: false };
  if (digits.length === 10) return { ok: true, e164: '+1' + digits, digits };
  if (digits.length === 11 && digits[0] === '1') return { ok: true, e164: '+' + digits, digits };
  return { ok: true, e164: '+' + digits, digits };
}

function formatPhone(stored) {
  const d = String(stored || '').replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (ten.length === 10 && (d.length === 10 || d.length === 11)) return '(' + ten.slice(0, 3) + ') ' + ten.slice(3, 6) + '-' + ten.slice(6);
  return String(stored || '');
}

const _ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
const _primaryAt = (c) => _ms(c && c.locks && c.locks.primaryForTickets && c.locks.primaryForTickets.at);
const _activeAt = (c) => Math.max(_ms(c.lastInboundAt), _ms(c.updatedAt));

/**
 * partnerContactFor(unit, contacts, opts?) — unit = {operator, domicileSite}. Candidates are enabled carrier contacts whose
 * effective profile covers the unit (v2 AND rule, legacy rule for contacts without scopeVersion). Order: primaryForTickets
 * first (most recently set first), then contacts with a phone, then the most recently active.
 */
function partnerContactFor(unit, contacts, opts) {
  const o = opts || {};
  const u = unit && typeof unit === 'object' ? unit : {};
  const sp = (o.profileOf && o.inScope) ? null : require('../orcha/fas/sender-profiles');
  const profileOf = o.profileOf || sp.profileFromContact;
  const inScope = o.inScope || sp.scopeUnitForSender;
  const unitCtx = { operator: String(u.operator || '').trim(), domicileSite: String(u.domicileSite || u.site || '').trim() };

  const matched = (Array.isArray(contacts) ? contacts : []).filter((c) => c && typeof c === 'object' && c.identityType === 'carrier' && c.enabled !== false)
    .filter((c) => { try { return inScope(profileOf(c), unitCtx); } catch (_) { return false; } });

  if (!matched.length) {
    return { text: '[none on file]', tel: null, note: 'Add a carrier contact for ' + (unitCtx.operator || 'this carrier') + ' at ' + (unitCtx.domicileSite || 'this site') + ' in People' };
  }
  const primaries = matched.filter((c) => c.primaryForTickets === true);
  const hasPhone = (c) => (normalizePhone(String(c.phone || '')).ok ? 1 : 0);
  const sorted = matched.slice().sort((a, b) =>
    ((b.primaryForTickets === true ? 1 : 0) - (a.primaryForTickets === true ? 1 : 0))
    || (_primaryAt(b) - _primaryAt(a))
    || (hasPhone(b) - hasPhone(a))
    || (_activeAt(b) - _activeAt(a)));
  const top = sorted[0];
  const name = String(top.name || top.slackId || 'Carrier contact');
  const phone = normalizePhone(String(top.phone || ''));
  let note = '';
  if (primaries.length > 1) note = primaries.length + ' primaries match. Check People';
  else if (primaries.length === 0 && matched.length > 1) note = matched.length + ' contacts match. Set a primary in People';
  return { text: phone.ok ? name + ' \u2013 ' + formatPhone(phone.e164) : name, tel: phone.ok ? phone.e164 : null, note };
}

module.exports = { partnerContactFor, normalizePhone, formatPhone };
