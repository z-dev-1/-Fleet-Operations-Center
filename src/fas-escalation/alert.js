'use strict';
/**
 * fas-escalation/alert.js — tell the user when a FAS escalation appears on one
 * of their units. Detection + notify only; nothing here writes to AAP.
 *
 * Run once per fleet build (window/index.js _loadFleetViaApiStartupImpl, fire-
 * and-forget). Each run, when the AAP page is already warm:
 *   1. POST /api/v1/serviceaggregates/search scoped like the fleet build
 *      (DEFAULT_SEARCH_REQUEST + the resolved domicile filter) with the
 *      server-side filter { escalations: [token] }, at most MAX_PAGES pages.
 *   2. Keep only WRs whose own escalations carry the token (the server filter
 *      alone is not trusted).
 *   3. Diff unit|WR keys against the persisted fasEscalationSeen set: new keys
 *      get ONE in-app note (assistant notes feed) and ONE Slack Just Me DM;
 *      keys no longer escalated drop out, so a re-escalation notifies again.
 *
 * Gates: settings.fasEscalationAlerts === false disables it; settings.
 * fasEscalationToken overrides the 'FAS' token. Logs carry counts, unit
 * numbers and WR ids only (plus the distinct escalation names, once).
 *
 * Store keys: fasEscalationSeen (read: settings, slackChannelWatchConfig,
 * operatorChannels).
 */

const TOKEN_DEFAULT = 'FAS';
const TOKEN_RE = /^[A-Za-z0-9 _-]{1,40}$/;
const MAX_PAGES = 3;
const MAX_WRS = MAX_PAGES * 100;
const SLACK_MAX = 5;
const SLACK_TRIES_MAX = 3;
const DISTINCT_MAX = 20;
const DISTINCT_LEN = 40;
const DAY_MS = 86400000;
const SERVICE_URL = 'https://aap-na.corp.amazon.com/v2/service/';
const OBJ_FIELDS = ['value', 'code', 'name', 'label', 'displayName', 'type', 'escalationType', 'team'];

function _str(v) { return v == null ? '' : String(v).trim(); }

// Escalations -> trimmed, de-duped list of labels. Accepts an array or a
// ';'/',' delimited string; items may be strings or objects (first non-empty
// of OBJ_FIELDS).
function normalizeEscalations(v) {
  let items;
  if (Array.isArray(v)) items = v;
  else if (typeof v === 'string') items = v.split(/[;,]/);
  else if (v && typeof v === 'object') items = [v];
  else return [];
  const out = [];
  for (const it of items) {
    let s = '';
    if (typeof it === 'string' || typeof it === 'number') s = _str(it);
    else if (it && typeof it === 'object') {
      for (const f of OBJ_FIELDS) { const x = _str(typeof it[f] === 'object' ? '' : it[f]); if (x) { s = x; break; } }
    }
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function _escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function isFasMatch(tokens, token) {
  const t = _str(token || TOKEN_DEFAULT);
  if (!t || !Array.isArray(tokens)) return false;
  const re = new RegExp('\\b' + _escRe(t) + '\\b', 'i');
  return tokens.some((x) => { const s = _str(x); return s.toLowerCase() === t.toLowerCase() || re.test(s); });
}

function resolveToken(settings) {
  const raw = settings && typeof settings.fasEscalationToken === 'string' ? settings.fasEscalationToken.trim() : '';
  return raw && TOKEN_RE.test(raw) ? raw : TOKEN_DEFAULT;
}

function _escOf(wo) {
  if (!wo || typeof wo !== 'object') return [];
  const v = wo.escalations != null ? wo.escalations : (wo.workRequest && wo.workRequest.escalations);
  return normalizeEscalations(v);
}

function _unitOf(wo) { return _str(wo && (wo.assetDisplayName || wo.equipmentId)); }
function _wrOf(wo) { return _str(wo && (wo.workRequestId || wo.id)); }
function _safeName(s) { return String(s).replace(/[^A-Za-z0-9 _./&-]/g, '').slice(0, DISTINCT_LEN); }

function _defaultMayRunProduction() {
  let c;
  try { c = require('../cluster'); } catch (_) { return true; }
  try { return typeof c.mayRunProduction !== 'function' || c.mayRunProduction(); } catch (_) { return true; }
}

// Slack Just Me DM: the same target and guards as orcha/awareness/notifier
// _deliverSlack. The text starts with <@me> so the Just Me watcher drops it
// instead of treating it as a command.
function createJustMeSender(deps = {}) {
  const load = deps.load || ((k, d) => require('../store').load(k, d));
  const log = deps.log || require('../utils/logger')('fas-escalation');
  const mayRunProduction = deps.mayRunProduction || _defaultMayRunProduction;
  const slack = () => deps.slack || require('../scrapers/slack_send');
  const findJustMeChannel = deps.findJustMeChannel || require('../scrapers/slack_justme_channel').findJustMeChannel;
  return async function sendJustMe(body) {
    let leader = true;
    try { leader = mayRunProduction(); } catch (_) { leader = true; } // fail-open, like the notifier
    if (!leader) return { ok: false, reason: 'not-leader' };
    let ch = null;
    try { ch = findJustMeChannel(load('slackChannelWatchConfig', {}) || {}, { forSend: true }); } catch (_) { ch = null; }
    if (!ch) return { ok: false, reason: 'no-justme-channel' };
    const oc = load('operatorChannels', {}) || {};
    const ops = Array.isArray(oc.operators) ? oc.operators : [];
    if (ops.some((o) => o && o.channelId && o.channelId === ch.id)) {
      log.warn('[fas-escalation] Just Me channel is mapped as a carrier channel — refusing');
      return { ok: false, reason: 'operator-channel' };
    }
    let auth;
    try { auth = await slack().checkLiveAuth(); } catch (_) { return { ok: false, reason: 'auth-check-failed' }; }
    if (!auth || !auth.authenticated || !auth.userId) return { ok: false, reason: 'not-authenticated' };
    try {
      await slack().sendToChannel(ch.id, '<@' + auth.userId + '> ' + body, null, { unfurl: false });
    } catch (e) {
      return { ok: false, reason: 'send-failed' };
    }
    return { ok: true };
  };
}

function createFasEscalationAlert(deps = {}) {
  const aap = () => require('../scrapers/aap_api');
  const store = () => require('../store');
  const isWarm = deps.isWarm || (() => aap().isWarm());
  const search = deps.search || ((req, opts) => aap().searchAllPages(req, opts));
  const resolveDomicileFilter = deps.resolveDomicileFilter || (() => aap().resolveDomicileFilter());
  const load = deps.load || ((k, d) => store().load(k, d));
  const save = deps.save || ((k, v) => store().save(k, v));
  const loadSettings = deps.loadSettings || (() => load('settings', {}) || {});
  const postInApp = deps.postInApp || ((notes) => require('../orcha/awareness/notifier').getNotifier().postInApp(notes));
  const mapVendor = deps.mapVendor || require('../scrapers/aap_api_mapper').mapVendor;
  const now = deps.now || Date.now;
  const log = deps.log || require('../utils/logger')('fas-escalation');
  const sendSlack = deps.sendSlack || createJustMeSender({ load, log });
  const slackEsc = require('../orcha/awareness/notifier')._slackEsc;

  let _running = false;
  let _lastState = '';
  let _distinctLogged = false;
  let _noneLogged = false;

  function _state(s, msg) {
    if (_lastState === s) return;
    _lastState = s;
    if (msg) log.info('[fas-escalation] ' + msg);
  }

  function _rowIndex(rows) {
    const byWr = new Map(); const byUnit = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      if (!r || typeof r !== 'object') continue;
      if (r.workRequestId) byWr.set(String(r.workRequestId), r);
      if (r.equipmentId) byUnit.set(String(r.equipmentId), r);
    }
    return { byWr, byUnit };
  }

  function _daysDown(wo, row, t) {
    if (row && row.daysDown !== '' && row.daysDown != null && Number.isFinite(Number(row.daysDown))) return Math.floor(Number(row.daysDown));
    const ms = Number(wo.actualStartDateTime || wo.expectedStartDateTime || wo.scheduledDateTime);
    if (!ms || Number.isNaN(ms)) return null;
    const d = Math.floor((t - ms) / DAY_MS);
    return d >= 0 ? d : null;
  }

  function _info(wo, idx, t) {
    const unit = _unitOf(wo);
    const wr = _wrOf(wo);
    const row = idx.byWr.get(wr) || idx.byUnit.get(unit) || null;
    let vendor = '';
    try { vendor = _str(mapVendor(wo.vendor)); } catch (_) { vendor = _str(wo.vendor); }
    if (!vendor && row) vendor = _str(row.vendor);
    const site = _str(wo.assetDomicileSite) || _str(row && row.domicileSite);
    const url = (row && /^https:\/\/[^\s<>|]+$/.test(_str(row.serviceUrl)) ? _str(row.serviceUrl) : '')
      || (SERVICE_URL + encodeURIComponent(wr));
    return { unit, wr, vendor, site, days: _daysDown(wo, row, t), url };
  }

  function _parts(i) {
    return [i.vendor || 'no vendor', i.site, i.days == null ? 'days down unknown' : i.days + 'd down'].filter(Boolean);
  }
  function _inAppText(i) { return [i.unit].concat(_parts(i), [i.url]).join(' · '); }
  function _slackBody(i) {
    return '🚨 *FAS escalation* — *' + slackEsc(i.unit) + '* · ' + _parts(i).map(slackEsc).join(' · ') + ' · <' + i.url + '|WR>';
  }

  async function run(opts = {}) {
    let settings = {};
    try { settings = loadSettings() || {}; } catch (_) { settings = {}; }
    if (settings.fasEscalationAlerts === false) { _state('disabled', 'disabled in settings — skipped'); return { ran: false, reason: 'disabled' }; }
    if (_running) return { ran: false, reason: 'busy' };
    _running = true;
    try {
      let warm = false;
      try { warm = !!isWarm(); } catch (_) { warm = false; }
      if (!warm) { _state('cold', 'AAP session not warm — skipped'); return { ran: false, reason: 'cold' }; }
      const token = resolveToken(settings);
      let domiciles = [];
      try { domiciles = resolveDomicileFilter() || []; } catch (_) { domiciles = []; }
      const req = domiciles.length ? { assetDomicileSites: domiciles } : {};
      let list;
      try {
        list = await search(req, { filters: { escalations: [token] }, maxPages: MAX_PAGES });
        if (!Array.isArray(list)) throw new Error('unexpected search result');
      } catch (e) {
        _state('search-failed', 'escalation search failed — skipped');
        return { ran: false, reason: 'search-failed' };
      }
      _state('ok', null);
      list = list.slice(0, MAX_WRS);
      const t = now();

      if (list.length && !_distinctLogged) {
        _distinctLogged = true;
        const names = [];
        for (const wo of list) for (const e of _escOf(wo)) { const n = _safeName(e); if (n && !names.includes(n)) names.push(n); }
        log.info('[fas-escalation] escalation values seen: [' + names.slice(0, DISTINCT_MAX).join(', ') + ']');
      }

      const matches = new Map();
      for (const wo of list) {
        if (!isFasMatch(_escOf(wo), token)) continue;
        const unit = _unitOf(wo); const wr = _wrOf(wo);
        if (!unit || !wr) continue;
        const key = unit + '|' + wr;
        if (!matches.has(key)) matches.set(key, wo);
      }
      if (list.length && !matches.size && !_noneLogged) {
        _noneLogged = true;
        log.info('[fas-escalation] ' + list.length + ' WR(s) returned, none carried token');
      }

      const prev = load('fasEscalationSeen', null);
      const seen = Object.assign({}, (prev && prev.seen && typeof prev.seen === 'object') ? prev.seen : {});
      let cleared = 0;
      for (const k of Object.keys(seen)) if (!matches.has(k)) { delete seen[k]; cleared++; }

      const idx = _rowIndex(opts.fleetRows);
      const fresh = []; const retry = [];
      for (const [key, wo] of matches) {
        if (!seen[key]) {
          seen[key] = { unit: _unitOf(wo), wr: _wrOf(wo), firstSeenAt: t, inAppAt: null, slackAt: null, slackTries: 0 };
          fresh.push({ key, info: _info(wo, idx, t) });
        } else if (!seen[key].slackAt && (Number(seen[key].slackTries) || 0) < SLACK_TRIES_MAX) {
          retry.push({ key, info: _info(wo, idx, t) });
        }
      }
      const state = { initializedAt: (prev && prev.initializedAt) || t, updatedAt: t, seen };
      // Mark + save BEFORE delivery: a crash loses an alert rather than repeating it.
      try { save('fasEscalationSeen', state); }
      catch (e) { log.warn('[fas-escalation] store save failed — skipped'); return { ran: false, reason: 'save-failed' }; }

      let notified = 0;
      if (fresh.length) {
        let r = null;
        try {
          r = postInApp(fresh.map(({ key, info }) => ({
            key: 'fas-esc|' + key, unit: info.unit, wr: info.wr, family: 'fas-esc', icon: '🚨',
            title: 'FAS escalation', text: _inAppText(info), source: 'fas-escalation', severity: 'high',
          })));
        } catch (_) { r = null; }
        if (r && r.ok !== false) {
          notified = fresh.length;
          for (const f of fresh) seen[f.key].inAppAt = t;
        }
        for (const f of fresh) log.info('[fas-escalation] new FAS escalation: unit ' + f.info.unit + ' WR ' + f.info.wr);
      }

      let slackSent = 0;
      const toSlack = fresh.concat(retry);
      for (const s of toSlack.slice(0, SLACK_MAX)) {
        const e = seen[s.key];
        e.slackTries = (Number(e.slackTries) || 0) + 1;
        let r = null;
        try { r = await sendSlack(_slackBody(s.info)); } catch (_) { r = null; }
        if (r && r.ok) { e.slackAt = t; slackSent++; }
      }
      const over = toSlack.slice(SLACK_MAX);
      if (over.length) {
        for (const s of over) seen[s.key].slackTries = (Number(seen[s.key].slackTries) || 0) + 1;
        let r = null;
        try { r = await sendSlack('🚨 +' + over.length + ' more FAS escalation' + (over.length === 1 ? '' : 's') + ', see the app'); } catch (_) { r = null; }
        if (r && r.ok) { for (const s of over) seen[s.key].slackAt = t; slackSent++; }
      }
      if (toSlack.length && slackSent === 0) log.info('[fas-escalation] Slack Just Me DM not sent (will retry)');

      if (fresh.length || toSlack.length) {
        try { save('fasEscalationSeen', state); } catch (_) { log.warn('[fas-escalation] store save (delivery) failed'); }
      }
      log.info('[fas-escalation] found ' + matches.size + ', new ' + fresh.length + ', cleared ' + cleared + ', slack ' + slackSent);
      return { ran: true, found: matches.size, newCount: fresh.length, notified, slackSent, cleared };
    } finally {
      _running = false;
    }
  }

  return { run };
}

let _singleton = null;
async function runSafe(opts) {
  try {
    if (!_singleton) _singleton = createFasEscalationAlert({});
    return await _singleton.run(opts || {});
  } catch (_) {
    return null;
  }
}

module.exports = {
  createFasEscalationAlert,
  createJustMeSender,
  runSafe,
  normalizeEscalations,
  isFasMatch,
  resolveToken,
  TOKEN_DEFAULT,
};
