'use strict';
/**
 * services/contact-audit.js — permission-relevant change log and the merged history (DESIGN 10.8).
 *
 *   contactAuditLog (ring 1000, newest first): {at, actor:'operator'|'auto', via, contactId, slackId, field, from, to}
 *
 * diffForAudit compares a stored contact with its merged result; contact-book writes the entries.
 * mergeHistory joins this log with slackIdentityChangeLog (written by slack/contact-sync, unchanged).
 * Phone values are stored as ***-1234 (last 4 digits only).
 */

const AUDIT_KEY = 'contactAuditLog';
const AUDIT_CAP = 1000;
const IDENTITY_LOG_KEY = 'slackIdentityChangeLog';
const DEDUPE_MS = 5000;

const AUDIT_FIELDS = [
  'identityType', 'operators', 'domiciles', 'scopeVersion', 'lifecyclePermission', 'createWrPermission',
  'coverMe', 'communicationPreferences', 'autoReply', 'enabled', 'hidden', 'archived', 'phone',
  'primaryForTickets', 'title', 'email', 'slackTeamName', 'slackFlags.deleted',
];

function _get(c, field) {
  if (!c) return undefined;
  if (field === 'enabled') return c.enabled !== false;   // absent means enabled
  if (field === 'slackFlags.deleted') return c.slackFlags && typeof c.slackFlags === 'object' ? c.slackFlags.deleted : undefined;
  return c[field];
}

function _blank(v) {
  return v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && v.length === 0)
    || (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
}

function _short(field, v) {
  if (v === false) return 'false';
  if (_blank(v)) return '';
  if (field === 'phone') return '***-' + String(v).replace(/\D/g, '').slice(-4);
  if (Array.isArray(v)) return v.join(',').slice(0, 80);
  if (typeof v === 'object') return JSON.stringify(v).slice(0, 80);
  return String(v).slice(0, 80);
}

/** diffForAudit(base, merged, {actor, via, at}) -> entries for the audited fields whose value changed. */
function diffForAudit(base, merged, meta) {
  const m = meta || {};
  const out = [];
  for (const field of AUDIT_FIELDS) {
    const a = _get(base, field);
    const b = _get(merged, field);
    if (JSON.stringify(_blank(a) ? null : a) === JSON.stringify(_blank(b) ? null : b)) continue;
    out.push({
      at: m.at || new Date().toISOString(), actor: m.actor === 'auto' ? 'auto' : 'operator', via: m.via || 'edit',
      contactId: (merged && merged.id) || (base && base.id) || '', slackId: (merged && merged.slackId) || (base && base.slackId) || '',
      field, from: _short(field, a), to: _short(field, b),
    });
  }
  return out;
}

/** Prepends entries (newest first) to the stored ring. Best effort: an audit failure never blocks a contact write. */
function appendAudit(store, entries) {
  if (!entries || !entries.length) return;
  try {
    const cur = store.load(AUDIT_KEY, []);
    const arr = Array.isArray(cur) ? cur : [];
    store.save(AUDIT_KEY, entries.slice().reverse().concat(arr).slice(0, AUDIT_CAP));
  } catch (_) { /* best effort */ }
}

const _ms = (at) => { const t = Date.parse(at); return Number.isFinite(t) ? t : 0; };

/**
 * mergeHistory(audit, identityLog, {contactId, limit}) -> [{at, source:'audit'|'auto-identity', actor, via, field, from, to, note}]
 * newest first. An audit entry {actor:'auto', field:'identityType'} whose (slackId, to) matches an identity-log entry within
 * 5 seconds is shown once, as the auto-identity entry.
 */
function mergeHistory(audit, identityLog, opts) {
  const o = opts || {};
  const limit = Math.max(1, Math.min(500, Number.isFinite(o.limit) ? Math.floor(o.limit) : 100));
  const idLog = (Array.isArray(identityLog) ? identityLog : []).filter((e) => e && (e.change === 'identity' || e.change === 'identity-suggested'));
  const wanted = (e) => !o.contactId || e.contactId === o.contactId;

  const fromIdentity = idLog.map((e) => {
    const suggested = e.change === 'identity-suggested';
    return {
      at: e.at, source: 'auto-identity', actor: 'auto', via: e.source || 'auto-classified', contactId: e.contactId || '', slackId: e.slackId || '',
      field: 'identityType', from: suggested ? '' : String(e.from || ''), to: suggested ? '' : String(e.to || ''),
      note: suggested ? 'suggested ' + String(e.suggested || '') : '',
    };
  });
  const idBySlack = fromIdentity.filter((e) => e.note === '');

  const fromAudit = (Array.isArray(audit) ? audit : []).filter((e) => e && wanted(e)).filter((e) => {
    if (e.actor !== 'auto' || e.field !== 'identityType') return true;
    return !idBySlack.some((i) => i.slackId === e.slackId && i.to === e.to && Math.abs(_ms(i.at) - _ms(e.at)) <= DEDUPE_MS);
  }).map((e) => ({
    at: e.at, source: 'audit', actor: e.actor, via: e.via, contactId: e.contactId || '', slackId: e.slackId || '',
    field: e.field, from: e.from, to: e.to, note: '',
  }));

  // An identity-log entry carries a contact id only when written by the People tab; match the others by Slack id.
  const slackIds = new Set();
  if (o.contactId) {
    for (const e of (Array.isArray(audit) ? audit : [])) if (e && e.contactId === o.contactId && e.slackId) slackIds.add(e.slackId);
    if (o.slackId) slackIds.add(o.slackId);
  }
  const idPart = fromIdentity.filter((e) => !o.contactId || e.contactId === o.contactId || (e.slackId && slackIds.has(e.slackId)));

  return fromAudit.concat(idPart).sort((a, b) => _ms(b.at) - _ms(a.at)).slice(0, limit);
}

module.exports = { AUDIT_KEY, AUDIT_CAP, IDENTITY_LOG_KEY, AUDIT_FIELDS, diffForAudit, appendAudit, mergeHistory };
