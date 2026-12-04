'use strict';
/**
 * slack/role-suggestion.js — PURE role suggestion for contacts nobody has classified (DESIGN 13).
 *
 *   suggestRole(contact, ctx) -> {role, confidence, alt?, reasons[], signals[], company?, scopeHint?}
 *
 * It reads stored contact metadata only. It never writes, and it never produces identityType or permission
 * values for the contact: the result is a suggestion the person confirms with a click. No requires, no IO.
 * Only contacts whose identityType is 'unknown' (or absent) get a suggestion.
 *
 * ctx = { ownTeamId, mappings:{carrierDomains,vendorDomains} (slackIdentityMappings), fleetOperators, fleetDomiciles,
 *         mentions:{operators:[SCAC], domiciles:[SITE]} }
 */

const VENDOR_WORDS = /\b(petro|truck ?(center|centre)s?|dealer(ship)?|repair|service|tire|parts|mechanic|technician|shop)\b/i;
const FREE_MAIL = new Set(['gmail.com', 'outlook.com', 'yahoo.com', 'hotmail.com', 'icloud.com', 'aol.com']);
const MCS_TITLE = /\b(MCS|ROC)\b/i;
const CARRIER_TITLE = /\b(dispatch(er)?|fleet manager|safety|operations manager|logistics)\b/i;

const _s = (v) => (typeof v === 'string' ? v.trim() : '');
const _domain = (email) => {
  const e = _s(email).toLowerCase();
  const at = e.lastIndexOf('@');
  return at > -1 ? e.slice(at + 1) : '';
};

function _mappedRoleFor(domain, company, mappings) {
  const m = mappings && typeof mappings === 'object' ? mappings : {};
  const lc = _s(company).toLowerCase();
  const hit = (map) => {
    if (!map || typeof map !== 'object') return '';
    if (domain && Object.prototype.hasOwnProperty.call(map, domain)) return String(map[domain]);
    if (lc) for (const k of Object.keys(map)) if (String(map[k]).toLowerCase() === lc) return String(map[k]);
    return '';
  };
  const v = hit(m.vendorDomains);
  if (v) return { role: 'vendor', by: v };
  const c = hit(m.carrierDomains);
  if (c) return { role: 'carrier', by: c };
  return null;
}

function _scopeHint(ctx) {
  const men = (ctx && ctx.mentions) || {};
  const ops = new Set((ctx && Array.isArray(ctx.fleetOperators) ? ctx.fleetOperators : []).map((x) => String(x).toUpperCase()));
  const doms = new Set((ctx && Array.isArray(ctx.fleetDomiciles) ? ctx.fleetDomiciles : []).map((x) => String(x).toUpperCase()));
  const operators = (Array.isArray(men.operators) ? men.operators : []).map((x) => String(x).toUpperCase()).filter((x) => ops.has(x));
  const domiciles = (Array.isArray(men.domiciles) ? men.domiciles : []).map((x) => String(x).toUpperCase()).filter((x) => doms.has(x));
  return operators.length || domiciles.length ? { operators: [...new Set(operators)], domiciles: [...new Set(domiciles)] } : null;
}

function _result(role, confidence, extra) {
  return Object.assign({ role, confidence, reasons: [], signals: [] }, extra || {});
}

function suggestRole(contact, ctx) {
  const c = contact && typeof contact === 'object' ? contact : {};
  const x = ctx && typeof ctx === 'object' ? ctx : {};
  if (c.identityType && c.identityType !== 'unknown') {
    return _result(null, 'low', { reasons: ['role already set'], signals: ['identity-set'] });
  }
  const flags = c.slackFlags && typeof c.slackFlags === 'object' ? c.slackFlags : {};
  const email = _s(c.email).toLowerCase();
  const domain = _domain(email);
  const title = _s(c.title);
  const company = _s(c.slackTeamName) || _s(c.organization);
  const isAmazonMail = domain === 'amazon.com';
  const guest = !!(flags.guest || flags.ultraGuest);

  // 1. State and flags
  if (flags.bot) return _result('hide', 'high', { reasons: ['Slack marks this as a bot'], signals: ['bot'] });
  if (flags.deleted || c.slackLookup === 'user_not_found' || c.slackLookup === 'inactive') {
    return _result('archive', 'high', { reasons: ['account is deactivated or no longer found in Slack'], signals: ['gone'] });
  }

  const hint = _scopeHint(x);
  const res = _result(null, 'low');
  const addSignal = (s, r) => { res.signals.push(s); if (r) res.reasons.push(r); };

  // 2. Slack Connect company (an Amazon address on a guest account is handled by step 3)
  const otherTeam = !!(c.slackTeamId && x.ownTeamId && c.slackTeamId !== x.ownTeamId);
  const connect = otherTeam || !!flags.stranger || (guest && !isAmazonMail);
  if (connect) {
    addSignal('connect', 'Slack Connect or guest account' + (company ? ' (' + company + ')' : ''));
    if (company) res.company = company;
    const mapped = _mappedRoleFor(domain, company, x.mappings);
    if (mapped) {
      res.role = mapped.role; res.confidence = 'high';
      addSignal('mapping', 'matches your saved ' + mapped.role + ' mapping for ' + mapped.by);
    } else if (VENDOR_WORDS.test(company) || VENDOR_WORDS.test(title)) {
      res.role = 'vendor'; res.confidence = 'medium';
      addSignal('vendor-keyword', 'company or title looks like a repair or dealer shop');
    } else if (!email && !title && !company) {
      res.role = 'carrier'; res.confidence = 'low';
      addSignal('no-data', 'no profile data');
    } else {
      res.role = 'carrier'; res.confidence = 'medium';
      if (CARRIER_TITLE.test(title)) addSignal('title', 'title "' + title + '" fits a carrier contact');
    }
    if (res.role === 'carrier' || res.role === 'vendor') {
      if (hint) { res.scopeHint = hint; addSignal('mentions', 'recent messages mention ' + [].concat(hint.operators, hint.domiciles).join(', ')); if (res.role === 'carrier' && res.confidence === 'low') res.confidence = 'medium'; }
    }
    return res;
  }

  // 3. Email domain
  if (isAmazonMail) {
    res.role = 'internal'; res.confidence = guest ? 'medium' : 'high';
    addSignal('amazon-email', 'Amazon email address' + (guest ? ' on a guest account' : ''));
    // 4. Title keywords: MCS / ROC is only an alternative, never pre-selected.
    if (MCS_TITLE.test(title)) {
      res.alt = { role: 'mcs', reason: 'title mentions MCS/ROC' };
      addSignal('title-mcs', 'title "' + title + '" mentions MCS/ROC');
    }
    return res;
  }
  if (domain) {
    const mapped = _mappedRoleFor(domain, '', x.mappings);
    if (mapped) {
      res.role = mapped.role; res.confidence = 'high';
      addSignal('mapping', 'email domain ' + domain + ' is mapped to ' + mapped.by);
    } else if (FREE_MAIL.has(domain)) {
      addSignal('free-mail', domain + ' is a free mail domain and says nothing about the role');
    }
  }
  if (res.role === 'carrier') {
    if (CARRIER_TITLE.test(title)) addSignal('title', 'title "' + title + '" fits a carrier contact');
    if (hint) { res.scopeHint = hint; addSignal('mentions', 'recent messages mention ' + [].concat(hint.operators, hint.domiciles).join(', ')); }
  }
  if (!res.role) res.reasons.push('not enough information to suggest a role');
  return res;
}

module.exports = { suggestRole, VENDOR_WORDS, FREE_MAIL };
