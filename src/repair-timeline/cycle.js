'use strict';
/**
 * repair-timeline/cycle.js — run({ pushData, ctx }): the repair-timeline work of one API-load cycle
 * (design §13, §15.1). Chained in src/window/index.js after the existing stage refresh; it has no
 * timer of its own. A _running guard and a 4.5-minute minimum gap keep it to one run per cycle.
 *
 * Steps: (1) note watch; (2) buildUnit for every down unit and every unit with an open episode;
 * (3) location refresh (units with a confirmed transition are built again); (3b) repair journey; (4) AI summaries;
 * (5) notes:updated { unitId, rt: { rev } } for every unit whose rev changed; (6) daily retention.
 */

const CFG = require('./config');

const GAP_MS = 4.5 * 60 * 1000;

let _running = false;
let _lastAt = 0;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _isDown(row) { return /unavail/i.test(_s(row && (row.lifecycleState || row.atsState))); }

/**
 * run({ pushData, ctx, force, deps }) -> { ran:false, reason } | { ran:true, built, changed, notified, noteWatch, location, ai, retention, ms }
 * deps (tests): { now, store, rtStore, cfg, noteWatch, build, location, ai, notify, log }
 * Never throws.
 */
async function run(opts) {
  const o = opts || {};
  const d = o.deps || {};
  const now = d.now ? d.now() : Date.now();
  if (_running) return { ran: false, reason: 'already running' };
  if (!o.force && _lastAt && now - _lastAt < GAP_MS) return { ran: false, reason: 'throttled' };
  const log = d.log || (() => { try { return require('../utils/logger')('repair-timeline'); } catch (_) { return { info() {}, warn() {}, debug() {} }; } })();
  let cfg;
  try { cfg = d.cfg || CFG.load(d.store ? { store: d.store } : undefined); } catch (_) { cfg = CFG.resolve({}); }
  if (!cfg.enabled) return { ran: false, reason: 'disabled' };
  const S = d.rtStore || require('./store');
  if (!S.ready()) return { ran: false, reason: 'unavailable' };
  _running = true;
  _lastAt = now;
  const t0 = Date.now();
  const out = { ran: true, built: 0, changed: [], notified: [], noteWatch: null, location: null, ai: null, retention: null, ms: 0 };
  try {
    const store = d.store || require('../store');
    const B = d.build || require('./build');
    const NW = d.noteWatch || require('./note-watch');
    const LOC = d.location || require('./location');
    const AI = d.ai || require('./ai-summary');
    const notify = d.notify || require('../ipc/repair-timeline').notifyRev;

    // (1) note watch
    let rawNotes = {};
    if (cfg.noteWatch.enabled) {
      try {
        out.noteWatch = await NW.checkNewNotes({ pushData: o.pushData, ctx: o.ctx, now, cfg, deps: d.noteWatchDeps });
        rawNotes = (out.noteWatch && out.noteWatch.rawNotes) || {};
      } catch (e) { log.warn('[rt] note watch failed (non-fatal): ' + e.message); }
    }

    // (2) builds
    const rows = ((store.load('fleetData', {}) || {}).rows) || [];
    const byId = new Map();
    for (const r of rows) if (_isObj(r) && r.equipmentId) byId.set(_s(r.equipmentId), r);
    const open = new Set();
    try { for (const u of S.openEpisodeUnits()) open.add(u); } catch (_) {}
    const targets = [...byId.values()].filter((r) => _isDown(r) || open.has(_s(r.equipmentId)));
    const revOf = (id) => { try { const st = S.getUnitState(id); return st ? st.rev : 0; } catch (_) { return 0; } };
    const before = new Map(targets.map((r) => [_s(r.equipmentId), revOf(_s(r.equipmentId))]));
    let messages = null;
    const stores = {
      notesStore: store.load('notesStore', {}),
      decisivCaseCache: store.load('decisivCaseCache', {}),
      dtnaCaseCache: store.load('dtnaCaseCache', {}),
      canonicalState: store.load('canonicalState', {}),
      emailLedger: store.load('emailIntelTimelineLedger', {}),
      loadEmailMessages: () => { if (messages === null) messages = store.load('emailIntelMessages', {}); return messages; },
    };
    const buildOne = (row) => {
      try {
        const r = B.buildUnit(row, { now, rtStore: S, rawNotes, stores });
        if (r && r.ok) out.built += 1;
      } catch (e) { log.warn('[rt] build ' + _s(row.equipmentId) + ': ' + e.message); }
    };
    for (const row of targets) buildOne(row);

    // (3) location
    if (cfg.location.enabled) {
      try {
        out.location = await LOC.refresh({ rows: targets, now, cfg, stores, ctx: o.ctx, deps: d.locationDeps });
        for (const id of (out.location && out.location.changed) || []) if (byId.has(id)) buildOne(byId.get(id));
      } catch (e) { log.warn('[rt] location refresh failed (non-fatal): ' + e.message); }
    }

    // (3b) unit repair journey (autopilot defects item 4): bounded WR detail reads, warm AAP session only
    try {
      const J = d.journey || require('./journey');
      out.journey = await J.refresh({ rows: targets, now, stores, deps: Object.assign({ rtStore: S, log }, d.journeyDeps || {}) });
    } catch (e) { log.warn('[rt] journey refresh failed (non-fatal): ' + e.message); }

    // (4) AI summaries (down units only, under the caps)
    if (cfg.ai.enabled) {
      try { out.ai = await AI.run({ unitIds: targets.filter(_isDown).map((r) => _s(r.equipmentId)), now, cfg, deps: d.aiDeps }); }
      catch (e) { log.warn('[rt] AI summaries failed (non-fatal): ' + e.message); }
    }

    // (5) live update for every unit whose rev changed
    for (const [id, rev0] of before) {
      const rev = revOf(id);
      if (rev !== rev0) {
        out.changed.push(id);
        try { notify(id, rev); out.notified.push(id); } catch (_) {}
      }
    }

    // (6) daily retention
    try {
      const day = require('./sources').localYmd(now);
      if (S.getMeta('retention_day') !== day) {
        out.retention = S.retention(now);
        S.setMeta('retention_day', day);
      }
    } catch (e) { log.warn('[rt] retention skipped: ' + e.message); }
  } catch (e) {
    try { log.warn('[rt] cycle error (non-fatal): ' + e.message); } catch (_) {}
    out.error = e.message;
  } finally {
    _running = false;
  }
  out.ms = Date.now() - t0;
  return out;
}

function _resetForTests() { _running = false; _lastAt = 0; }

module.exports = { run, GAP_MS, _resetForTests };
