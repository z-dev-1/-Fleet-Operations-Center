'use strict';
/**
 * writes/decisiv-recipients.js — pure recipient suggestion for the Decisiv reply
 * composer. Given the case roster (decisiv-reply normalizeRoster shape) and who
 * has been engaging on the case (activity_logs notes from{} / recipients[]),
 * picks the contact ids to pre-tick. Suggestion only: the user can tick or
 * untick anyone, and the write-gate approval still shows every name.
 *
 * Ladder: Service Advisor (the engaged one, else all) -> Service Manager ->
 * Service Director -> Fleet Support / Fleet Manager (first non-empty tier, all
 * of it) -> the last-engaged blank-role dealer contact -> nobody.
 * Never auto-picked: technicians, parts, billing / accounting, warranty,
 * leasing, any other role, and Amazon-side contacts.
 *
 * No I/O, no logging. Engagement data never leaves main.
 */

const ROLE_CLASSES = Object.freeze({
  BLANK: 'blank',
  NEVER: 'never',
  OTHER: 'other',
  SERVICE_ADVISOR: 'service_advisor',
  SERVICE_MANAGER: 'service_manager',
  SERVICE_DIRECTOR: 'service_director',
  FLEET: 'fleet',
});
const TIERS = Object.freeze([
  ROLE_CLASSES.SERVICE_ADVISOR, ROLE_CLASSES.SERVICE_MANAGER, ROLE_CLASSES.SERVICE_DIRECTOR, ROLE_CLASSES.FLEET,
]);
const TIER_LABELS = Object.freeze({
  service_advisor: 'Service Advisor',
  service_manager: 'Service Manager',
  service_director: 'Service Director',
  fleet: 'Fleet Support / Fleet Manager',
  unclassified: 'Last engaged dealer contact',
});
const MAX_RECIPIENTS = 50;
const DEALER_GROUP_ID = -1;

const NEVER_RE = /\b(tech|technician|mechanic|parts?|billing|accounting|accounts? (receivable|payable)|warranty|leasing|lease)\b/;
const FIELD_RE = /\bfield\b/;
const SA_RE = /\bservice (advisor|adviser|writer|consultant)\b/;
const SM_RE = /\bservice (manager|mgr)\b/;
const SD_RE = /\bservice director\b|\bdirector of service\b/;
const FLEET_RE = /\bfleet (support|manager|management|coordinator|services?)\b/;

function normalizeRole(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[_\-/.,]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** One of ROLE_CLASSES values. First match wins (order matters). */
function classifyRole(str) {
  const raw = String(str == null ? '' : str).trim();
  if (raw === '' || raw === '-' || raw === '\u2014') return ROLE_CLASSES.BLANK;
  const r = normalizeRole(raw);
  if (!r) return ROLE_CLASSES.BLANK;
  if (NEVER_RE.test(r)) return ROLE_CLASSES.NEVER;
  if (FIELD_RE.test(r)) return ROLE_CLASSES.OTHER;
  if (SA_RE.test(r) || r === 'sa' || r === 'advisor') return ROLE_CLASSES.SERVICE_ADVISOR;
  if (SM_RE.test(r)) return ROLE_CLASSES.SERVICE_MANAGER;
  if (SD_RE.test(r)) return ROLE_CLASSES.SERVICE_DIRECTOR;
  if (FLEET_RE.test(r)) return ROLE_CLASSES.FLEET;
  return ROLE_CLASSES.OTHER;
}

/** Same rule as the renderer's _isAmazonGroup. */
function isAmazonSide(c) {
  const x = c || {};
  return /amazon/i.test(String(x.subGroup || '')) || String(x.filterName || '') === 'fleet_dealer';
}

function _normName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
}

let _parseNoteTime = null;
function _noteTime(s) {
  if (!_parseNoteTime) {
    try { _parseNoteTime = require('./decisiv-reply').parseNoteTime; } catch (_) { _parseNoteTime = () => null; }
  }
  return _parseNoteTime(s);
}

/**
 * [{ id, name, jobRole, rank }] — dealer-side (groupId -1) people on the newest
 * maxNotes real notes (not draft, not system generated). rank 0 = most recent.
 * Each person appears once at their best rank; at the same rank the author wins.
 */
function engagementFromNotes(json, { maxNotes = 20 } = {}) {
  const all = json && Array.isArray(json.notes) ? json.notes : (Array.isArray(json) ? json : []);
  let notes = all.filter((n) => n && typeof n === 'object' && n.draft !== true && n.system_generated !== true);
  const times = notes.map((n) => _noteTime(n.created_at));
  if (notes.length && times.every((t) => t) && times.every((t) => t.kind === times[0].kind)) {
    notes = notes.map((n, i) => ({ n, i, ms: times[i].ms }))
      .sort((a, b) => (b.ms - a.ms) || (a.i - b.i)).map((x) => x.n);
  }
  notes = notes.slice(0, Math.max(0, maxNotes));
  const byKey = new Map();
  const add = (p, rank, asAuthor) => {
    if (!p || typeof p !== 'object' || Number(p.groupId) !== DEALER_GROUP_ID) return;
    const id = String(p.id == null ? '' : p.id).trim().toLowerCase();
    const name = String(p.name == null ? '' : p.name).trim();
    const key = id || ('name:' + _normName(name));
    if (key === 'name:') return;
    const prev = byKey.get(key);
    if (prev && (prev.rank < rank || (prev.rank === rank && (prev.asAuthor || !asAuthor)))) return;
    byKey.set(key, { id, name, jobRole: String(p.job_role == null ? '' : p.job_role).trim(), rank, asAuthor });
  };
  notes.forEach((n, rank) => {
    add(n.from, rank, true);
    (Array.isArray(n.recipients) ? n.recipients : []).forEach((p) => add(p, rank, false));
  });
  return [...byKey.values()]
    .sort((a, b) => (a.rank - b.rank) || (Number(b.asAuthor) - Number(a.asAuthor)))
    .map(({ id, name, jobRole, rank }) => ({ id, name, jobRole, rank }));
}

/**
 * Set of lower-case contact ids of every dealer-side (groupId -1) author or
 * recipient on the feed's non-draft notes, system-generated ones included
 * (live: some dealer contacts appear only on those). Used to scope a
 * directory-sized roster to the people engaged on the case. Ids only; a
 * person without a UUID id cannot be matched to a roster entry and is skipped.
 */
const _UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function engagedDealerIds(json) {
  const all = json && Array.isArray(json.notes) ? json.notes : (Array.isArray(json) ? json : []);
  const out = new Set();
  const add = (p) => {
    if (!p || typeof p !== 'object' || Number(p.groupId) !== DEALER_GROUP_ID) return;
    const id = String(p.id == null ? '' : p.id).trim().toLowerCase();
    if (_UUID_RE.test(id)) out.add(id);
  };
  for (const n of all) {
    if (!n || typeof n !== 'object' || n.draft === true) continue;
    add(n.from);
    (Array.isArray(n.recipients) ? n.recipients : []).forEach(add);
  }
  return out;
}

/**
 * Roster entries (normalizeRoster shape) whose id is in engagedIds, Amazon-side
 * contacts excluded. Order follows the roster.
 */
function scopeRosterByEngagement(contacts, engagedIds) {
  const ids = engagedIds instanceof Set ? engagedIds : new Set(Array.isArray(engagedIds) ? engagedIds : []);
  return (Array.isArray(contacts) ? contacts : [])
    .filter((c) => c && c.id && ids.has(String(c.id).toLowerCase()) && !isAmazonSide(c));
}

/**
 * opts.escalate === true (off-site follow-up, design §B14): from the base tier at index i in
 * TIERS, the first non-empty tier above i, plus the engaged Service Advisor when the base pick
 * was 'engaged'. No higher tier -> the base result.
 */
function _escalate(base, rows) {
  const i = TIERS.indexOf(base.tier);
  if (i < 0) return base;
  for (let j = i + 1; j < TIERS.length; j++) {
    const ids = rows.filter((r) => r.cls === TIERS[j]).map((r) => r.id);
    if (!ids.length) continue;
    const all = base.basis === 'engaged' ? base.ids.concat(ids.filter((id) => !base.ids.includes(id))) : ids;
    return { ids: all.slice(0, MAX_RECIPIENTS), tier: TIERS[j], basis: 'escalated', label: TIER_LABELS[TIERS[j]] + ' (escalated)' };
  }
  return base;
}

/** { ids, tier, basis:'engaged'|'tier'|'last-engaged'|'escalated'|'none', label } */
function suggestRecipients(contacts, engaged, opts) {
  const all = (Array.isArray(contacts) ? contacts : []).filter((c) => c && c.id);
  const list = all.filter((c) => !isAmazonSide(c));
  const eng = Array.isArray(engaged) ? engaged : [];
  const nameCount = new Map();
  all.forEach((c) => { const k = _normName(c.name); if (k) nameCount.set(k, (nameCount.get(k) || 0) + 1); });
  const rows = list.map((c) => {
    const id = String(c.id).toLowerCase();
    let e = eng.find((x) => x && x.id && x.id === id) || null;
    if (!e) {
      // Name fallback only when the name is unique on the roster (note ids may differ).
      const k = _normName(c.name);
      if (k && nameCount.get(k) === 1) e = eng.find((x) => x && _normName(x.name) === k) || null;
    }
    let role = String(c.jobRole || '').trim();
    if (!role && e && String(e.jobRole || '').trim()) role = String(e.jobRole).trim();
    return { id: c.id, cls: classifyRole(role), rank: e ? e.rank : null };
  });
  const byRank = (a, b) => a.rank - b.rank;
  const out = (ids, tier, basis) => ({ ids: ids.slice(0, MAX_RECIPIENTS), tier, basis, label: tier ? TIER_LABELS[tier] : '' });
  const done = (r) => (opts && opts.escalate === true ? _escalate(r, rows) : r);
  for (const tier of TIERS) {
    const inTier = rows.filter((r) => r.cls === tier);
    if (!inTier.length) continue;
    if (tier === ROLE_CLASSES.SERVICE_ADVISOR) {
      const eSa = inTier.filter((r) => r.rank != null).sort(byRank);
      if (eSa.length) return done(out([eSa[0].id], tier, 'engaged'));
    }
    return done(out(inTier.map((r) => r.id), tier, 'tier'));
  }
  const blank = rows.filter((r) => r.cls === ROLE_CLASSES.BLANK && r.rank != null).sort(byRank);
  if (blank.length) return out([blank[0].id], 'unclassified', 'last-engaged');
  return { ids: [], tier: null, basis: 'none', label: '' };
}

module.exports = {
  ROLE_CLASSES, TIER_LABELS, normalizeRole, classifyRole, isAmazonSide, engagementFromNotes, suggestRecipients,
  engagedDealerIds, scopeRosterByEngagement,
};
