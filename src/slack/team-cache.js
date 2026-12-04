'use strict';
/**
 * slack/team-cache.js — company names for Slack Connect people, and the workspace custom-field schema
 * (DESIGN 12.4). Store key `slackTeamCache` (device-local):
 *   { version:1, ownTeamId, schema:{fetchedAt, ok, fields:[{id,label}]}, byTeam:{[teamId]:{ok, name, domain, at}} }
 *
 *   companyFor(teamId, {isStranger})  -> name | null     team.info at most once per team id per 30 days
 *   schemaLabels()                    -> {[fieldId]: label}  team.profile.get at most once per 24 hours
 *
 * Only a team id that differs from our own, or a stranger, is looked up. A failure is cached for 1 day
 * (`ok:false`) so a bad team id is not retried on every contact. Calls go through slack_send (so the lane).
 * Deps are injectable: { store, slack:{fetchTeamInfo, fetchTeamProfileSchema, checkLiveAuth}, now, logger }.
 */

const KEY = 'slackTeamCache';
const TEAM_OK_MS = 30 * 24 * 3600 * 1000;
const TEAM_FAIL_MS = 24 * 3600 * 1000;
const SCHEMA_MS = 24 * 3600 * 1000;
const MAX_TEAMS = 300;
const OTHER_ORG = 'Other organization';
const TEAM_ID_RE = /^[A-Z0-9]{1,32}$/;

function createTeamCache(deps) {
  const d = deps || {};
  const store = d.store || require('../store');
  const slack = d.slack || require('../scrapers/slack_send');
  const now = d.now || Date.now;
  const logger = d.logger || { warn() {}, info() {} };
  const inflight = new Map();   // teamId -> Promise, so concurrent callers share one request
  let schemaInflight = null;

  const _plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  function _doc() {
    let doc = null;
    try { doc = store.load(KEY, null); } catch (_) { doc = null; }
    if (!_plain(doc) || doc.version !== 1) doc = { version: 1 };
    if (!_plain(doc.byTeam)) doc.byTeam = {};
    return doc;
  }
  function _save(doc) {
    const ids = Object.keys(doc.byTeam);
    if (ids.length > MAX_TEAMS) {
      ids.sort((a, b) => (doc.byTeam[a].at || 0) - (doc.byTeam[b].at || 0));
      for (const id of ids.slice(0, ids.length - MAX_TEAMS)) delete doc.byTeam[id];
    }
    try { store.save(KEY, doc); } catch (e) { logger.warn('[team-cache] save failed: ' + (e && e.message)); }
  }

  function ownTeamId() { return _doc().ownTeamId || ''; }
  function setOwnTeamId(id) {
    if (typeof id !== 'string' || !TEAM_ID_RE.test(id)) return false;
    const doc = _doc();
    if (doc.ownTeamId === id) return true;
    doc.ownTeamId = id;
    _save(doc);
    return true;
  }
  /** Learns our own team id from auth.test (through checkLiveAuth) when it is not stored yet. */
  async function ensureOwnTeamId() {
    const have = ownTeamId();
    if (have) return have;
    try {
      const a = await slack.checkLiveAuth();
      if (a && a.authenticated && a.teamId) setOwnTeamId(a.teamId);
    } catch (_) { /* best effort */ }
    return ownTeamId();
  }

  /** Cached name only, never a request. */
  function peek(teamId) {
    const e = _doc().byTeam[teamId];
    return e && e.ok ? e.name : null;
  }

  async function companyFor(teamId, opts) {
    if (typeof teamId !== 'string' || !TEAM_ID_RE.test(teamId)) return null;
    const own = await ensureOwnTeamId();
    const stranger = !!(opts && opts.isStranger);
    if (!stranger && (!own || teamId === own)) return null;
    if (teamId === own && !stranger) return null;
    const hit = _doc().byTeam[teamId];
    if (hit) {
      const ttl = hit.ok ? TEAM_OK_MS : TEAM_FAIL_MS;
      if (now() - (hit.at || 0) < ttl) return hit.ok ? hit.name : null;
    }
    if (inflight.has(teamId)) return inflight.get(teamId);
    const p = (async () => {
      let r;
      try { r = await slack.fetchTeamInfo(teamId); } catch (_) { r = { ok: false }; }
      const doc = _doc();
      if (r && r.ok && r.team && r.team.name) {
        doc.byTeam[teamId] = { ok: true, name: r.team.name, domain: r.team.domain || '', at: now() };
      } else {
        doc.byTeam[teamId] = { ok: false, at: now() };
        logger.warn('[team-cache] team.info failed for ' + teamId + ': ' + ((r && r.error) || 'error'));
      }
      _save(doc);
      return doc.byTeam[teamId].ok ? doc.byTeam[teamId].name : null;
    })();
    inflight.set(teamId, p);
    try { return await p; } finally { inflight.delete(teamId); }
  }

  /** {[fieldId]: label}; refreshes at most once per 24 h (or when force). Empty object when unavailable. */
  async function schemaLabels(opts) {
    const force = !!(opts && opts.force);
    const doc = _doc();
    const s = doc.schema;
    const fresh = s && now() - (s.fetchedAt || 0) < SCHEMA_MS;
    if (!force && fresh) return _labels(s);
    if (schemaInflight) return schemaInflight;
    schemaInflight = (async () => {
      let r;
      try { r = await slack.fetchTeamProfileSchema(); } catch (_) { r = { ok: false }; }
      const cur = _doc();
      if (r && r.ok) cur.schema = { fetchedAt: now(), ok: true, fields: r.fields };
      else cur.schema = { fetchedAt: now(), ok: false, fields: (cur.schema && cur.schema.fields) || [] };
      _save(cur);
      return _labels(cur.schema);
    })();
    try { return await schemaInflight; } finally { schemaInflight = null; }
  }
  function _labels(s) {
    const out = {};
    for (const f of (s && Array.isArray(s.fields) ? s.fields : [])) out[f.id] = f.label;
    return out;
  }

  return { companyFor, peek, schemaLabels, ownTeamId, setOwnTeamId, ensureOwnTeamId };
}

module.exports = { createTeamCache, KEY, OTHER_ORG, TEAM_OK_MS, TEAM_FAIL_MS, SCHEMA_MS };
