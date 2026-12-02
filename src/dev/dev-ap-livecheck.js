'use strict';
/**
 * dev/dev-ap-livecheck.js — TEMPORARY, DEV-ONLY, READ-ONLY live probe (run 4: Decisiv case roster).
 * REMOVE after the data is captured (this file + the FLEET_DEV_AP_LIVECHECK hook in src/app.js).
 *
 * Inert unless process.env.FLEET_DEV_AP_LIVECHECK === '1' (src/app.js requires this module only then).
 * start() waits for the app's own AAP page to be warm (sign-in done; up to 20 min), then run()
 * executes once and writes pretty JSON to OUT_PATH (override: FLEET_DEV_AP_LIVECHECK_OUT).
 *
 * Case 321838 (Volvo). For estimate ids {21404878, 21409444, 21409432} x group_id in
 * {-1, -2, -3, every distinct group id seen in note from / recipients} x filter in
 * {subcase_dealer, dealer, omitted} it GETs estimate_contacts_for_group.json and records total,
 * looksLikeDirectory (> DIRECTORY_SIZE) and how many engaged dealer-side people the list holds,
 * or the error code. It also dumps the dealer-authored notes (from.groupId -1, Bergey's) with
 * their recipients (names, ids, roles, group ids; no email or phone).
 *
 * Reads only: Decisiv GETs through decisiv_api.apiGetForCase, plus the warm-up GET
 * (getCaseStatusSummary) that makes the app open its own hidden Decisiv window and auto-sign-in.
 * Never calls AAP, never calls a create/update/post/reply path, never touches Slack.
 * run() never throws; every error lands in the JSON.
 */
const fs = require('fs');
const path = require('path');

const OUT_PATH = process.env.FLEET_DEV_AP_LIVECHECK_OUT
  || 'c:\\Users\\zilasant\\Desktop\\Z Santiago\\fleet-version-c\\.agents\\tasks\\autopilot-deepdive\\livecheck-roster.json';
const START_DELAY_MS = 20000;
const WARM_POLL_MS = 5000;
const WARM_WAIT_MS = 20 * 60 * 1000;
const DECISIV_WARM_WAIT_MS = 180000;
const VOLVO_HOST = 'https://volvopg.asist.decisiv.net';
const UNIT = '321838';
const PARENT_ESTIMATE = '21404878';
const ESTIMATES = ['21404878', '21409444', '21409432'];
const BASE_GROUPS = [-1, -2, -3];
const MAX_EXTRA_GROUPS = 20;
const FILTERS = ['subcase_dealer', 'dealer', null];   // null = filter param omitted
const DEALER_GROUP_ID = -1;

function _err(e) {
  return { ok: false, code: (e && e.code) || null, status: (e && e.status) || null, error: String((e && e.message) || e).slice(0, 300) };
}
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const _url = (est) => VOLVO_HOST + '/fleet/estimates/' + est;

function _rosterPath(est, groupId, filter) {
  return '/mobilecomm/api/contacts/estimate_contacts_for_group.json?estimate_id=' + encodeURIComponent(String(est)) +
    '&group_id=' + encodeURIComponent(String(groupId)) + (filter ? '&filter=' + encodeURIComponent(filter) : '') + '&mobile=false';
}
function _feedPath(est) {
  return '/mobilecomm/api/estimates/' + encodeURIComponent(String(est)) + '/activity_logs?page=1&per_page=50';
}
function _list(raw) {
  return Array.isArray(raw) ? raw : (raw && Array.isArray(raw.contacts) ? raw.contacts : null);
}
function _person(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    id: p.id == null ? null : String(p.id),
    name: p.name == null ? null : String(p.name),
    groupId: p.groupId == null ? null : p.groupId,
    groupName: p.groupName || p.group_name || null,
    jobRole: p.job_role || p.jobRole || null,
  };
}
function _counts(arr) {
  const o = {};
  for (const v of arr) { const k = String(v == null ? '(none)' : v); o[k] = (o[k] || 0) + 1; }
  return o;
}

// Warm the Decisiv origin: trigger the app's normal read path once, then poll isWarm().
async function _warmDecisiv(srUrl) {
  const dapi = require('../scrapers/decisiv_api');
  const out = { srUrl, warmAtStart: false, triggers: [], waitedMs: 0, warm: false };
  try { out.warmAtStart = dapi.isWarm(srUrl); } catch (_) {}
  if (out.warmAtStart) { out.warm = true; return out; }
  const t0 = Date.now();
  let pending = null;
  const fire = () => {
    const rec = { at: new Date().toISOString(), path: 'getCaseStatusSummary(' + PARENT_ESTIMATE + ')' };
    out.triggers.push(rec);
    pending = Promise.resolve()
      .then(() => dapi.getCaseStatusSummary(PARENT_ESTIMATE, { srUrl }))
      .then((r) => { rec.result = { ok: !!(r && r.ok), stage: r && r.stage, status: r && r.status, code: (r && r.code) || null }; })
      .catch((e) => { rec.result = _err(e); })
      .then(() => { rec.endedMs = Date.now() - t0; pending = null; });
  };
  fire();
  while (Date.now() - t0 < DECISIV_WARM_WAIT_MS) {
    let w = false;
    try { w = dapi.isWarm(srUrl); } catch (_) {}
    if (w) { out.warm = true; break; }
    if (!pending && out.triggers.length < 2) fire();
    await _sleep(WARM_POLL_MS);
  }
  out.waitedMs = Date.now() - t0;
  return out;
}

async function _feed(est) {
  const dapi = require('../scrapers/decisiv_api');
  try {
    const raw = await dapi.apiGetForCase(_url(est), _feedPath(est));
    const notes = raw && Array.isArray(raw.notes) ? raw.notes : (Array.isArray(raw) ? raw : []);
    return { ok: true, total_count: raw && raw.total_count, notes };
  } catch (e) { return _err(e); }
}

async function run() {
  const dapi = require('../scrapers/decisiv_api');
  const dr = require('../writes/decisiv-reply');
  const DIRECTORY_SIZE = dr.DIRECTORY_SIZE;
  const res = { generatedAt: new Date().toISOString(), unit: UNIT, estimates: ESTIMATES, directorySize: DIRECTORY_SIZE,
    targetCaseRoster: '34-56', feeds: {}, groupIds: [], combinations: [] };
  try {
    res.warmup = await _warmDecisiv(_url(PARENT_ESTIMATE));
    if (!res.warmup.warm) res.warmNote = 'DECISIV_NOT_WARM after warm-up; reads still attempted (each opens the app window itself)';

    // Feeds: note authors / recipients, dealer-authored notes, distinct group ids.
    const groups = new Set();
    const engagedDealer = new Map();   // id -> person (dealer side, groupId -1)
    for (const est of ESTIMATES) {
      const f = await _feed(est);
      if (!f.ok) { res.feeds[est] = f; continue; }
      const notes = f.notes.filter((n) => n && typeof n === 'object');
      for (const n of notes) {
        const ps = [n.from].concat(Array.isArray(n.recipients) ? n.recipients : []);
        for (const p of ps) {
          if (!p || p.groupId == null) continue;
          groups.add(Number(p.groupId));
          if (Number(p.groupId) === DEALER_GROUP_ID && p.id != null) engagedDealer.set(String(p.id).toLowerCase(), _person(p));
        }
      }
      res.feeds[est] = {
        ok: true,
        total_count: f.total_count,
        noteCount: notes.length,
        distinctEstimateIds: [...new Set(notes.map((n) => n.estimate_id).filter((x) => x != null).map(String))],
        authorsByGroupId: _counts(notes.map((n) => n.from && n.from.groupId)),
        recipientGroupIds: _counts([].concat(...notes.map((n) => (Array.isArray(n.recipients) ? n.recipients : []).map((p) => p && p.groupId)))),
        dealerAuthoredNotes: notes.filter((n) => n.from && Number(n.from.groupId) === DEALER_GROUP_ID).map((n) => ({
          id: n.id, estimate_id: n.estimate_id, created_at: n.created_at, draft: n.draft, system_generated: n.system_generated,
          subject: n.subject || null,
          from: _person(n.from),
          recipients: (Array.isArray(n.recipients) ? n.recipients : []).map(_person),
        })),
        allNotes: notes.map((n) => ({ id: n.id, estimate_id: n.estimate_id, created_at: n.created_at,
          fromGroupId: n.from ? n.from.groupId : null, fromName: n.from ? n.from.name || null : null,
          recipientCount: Array.isArray(n.recipients) ? n.recipients.length : 0 })),
      };
    }
    res.engagedDealerPeople = [...engagedDealer.values()];
    const extra = [...groups].filter((g) => Number.isFinite(g) && !BASE_GROUPS.includes(g)).sort((a, b) => a - b);
    res.extraGroupIdsSeen = extra;
    res.groupIds = BASE_GROUPS.concat(extra.slice(0, MAX_EXTRA_GROUPS));
    if (extra.length > MAX_EXTRA_GROUPS) res.groupIdsCapped = extra.length + ' extra ids seen, first ' + MAX_EXTRA_GROUPS + ' tried';

    // Roster matrix.
    for (const est of ESTIMATES) {
      for (const g of res.groupIds) {
        for (const f of FILTERS) {
          const c = { estimateId: est, groupId: g, filter: f || '(omitted)' };
          try {
            const raw = await dapi.apiGetForCase(_url(est), _rosterPath(est, g, f));
            const list = _list(raw);
            if (!list) {
              Object.assign(c, { ok: false, code: 'UNEXPECTED_SHAPE', shape: raw && typeof raw === 'object' ? Object.keys(raw).slice(0, 10) : typeof raw });
            } else {
              const ids = new Set(list.map((x) => String(x && x.id == null ? '' : x.id).toLowerCase()));
              Object.assign(c, {
                ok: true,
                total: list.length,
                looksLikeDirectory: list.length > DIRECTORY_SIZE,
                caseSized: list.length >= 34 && list.length <= 56,
                engagedDealerInList: [...engagedDealer.keys()].filter((id) => ids.has(id)).length,
                filterNames: _counts(list.map((x) => x && x.filter_name)),
              });
            }
          } catch (e) { Object.assign(c, _err(e)); }
          res.combinations.push(c);
        }
      }
    }
    res.summary = {
      combinations: res.combinations.length,
      withTotal: res.combinations.filter((c) => c.ok).length,
      withError: res.combinations.filter((c) => !c.ok).length,
      caseSized: res.combinations.filter((c) => c.caseSized).map((c) => c.estimateId + '/' + c.groupId + '/' + c.filter + '=' + c.total),
      nonDirectoryNonEmpty: res.combinations.filter((c) => c.ok && c.total > 0 && !c.looksLikeDirectory)
        .map((c) => c.estimateId + '/' + c.groupId + '/' + c.filter + '=' + c.total),
      engagedDealerPeople: engagedDealer.size,
    };
  } catch (e) { res.error = _err(e); }
  res.finishedAt = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, JSON.stringify(res, null, 2), 'utf8');
    res.outPath = OUT_PATH;
  } catch (e) { res.writeError = _err(e); }
  return res;
}

// Waits (non-blocking) for the app's own AAP page to be warm (sign-in done), then runs once.
function start({ log } = {}) {
  const L = log || console;
  let waited = 0;
  const tick = async () => {
    let warm = false;
    try { warm = require('../scrapers/aap_api').isWarm(); } catch (_) {}
    if (!warm && waited < WARM_WAIT_MS) { waited += WARM_POLL_MS; setTimeout(tick, WARM_POLL_MS); return; }
    try {
      L.info('[ap-livecheck] running roster probe (Decisiv warm-up may take up to ' + (DECISIV_WARM_WAIT_MS / 1000) + 's)');
      const r = await run();
      if (r.outPath) L.info('[ap-livecheck] wrote ' + r.outPath);
      else L.warn('[ap-livecheck] write failed: ' + ((r.writeError && r.writeError.error) || 'unknown'));
    } catch (e) { L.warn('[ap-livecheck] failed: ' + ((e && e.message) || e)); }
  };
  setTimeout(tick, START_DELAY_MS);
}

module.exports = { run, start };
