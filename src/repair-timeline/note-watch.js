'use strict';
/**
 * repair-timeline/note-watch.js — checkNewNotes(): the cheap new-note check of design §13.
 *
 * Runs as the first step of the repair-timeline cycle, which rides the existing 5-minute API load
 * right after the stage refresh. No timer, no window: Decisiv is read only through a window that is
 * already warm (decisiv_api.isWarm + getActivityLogsIfWarm), and nothing is posted. DTNA needs no
 * network: the dtnaCaseCache puller already refreshed it; the watch only notices a new comment id.
 *
 * Per unit (notewatch_json in rt_unit_state): { seenIds (last 100), checkedAt, wrId, dtnaSeen }.
 *  - First sight sets a baseline only (no fleetData change) but still hands the raw notes of all
 *    pages read to that unit's build (ctx.rawNotes), once per unit.
 *  - A new note id re-reads pages 2..4 while the previous page is full, re-extracts offsiteFacts
 *    (keeping the dealer facts the live enrich got from the estimate detail), splices the page-1
 *    text into asistNotes, refreshes the fact mirrors, saves fleetData, and stamps asistScrapedAt
 *    only when every needed page was read and the facts were rebuilt.
 *  - One canonical pass when at least one fleetData row changed.
 */

const SRC = require('./sources');
const B = require('./build');

const PER_PAGE = 50;
const MAX_PAGES = 4;
const SEEN_KEEP = 100;
const ASIST_CAP = 8000;
const EST_MARK = '--- Estimate page comments ---';
const EST_RE = /https?:\/\/(?:volvopg\.asist|pssmfleet|paccarpg)\.decisiv\.net\/fleet\/estimates\/(\d+)/i;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _isDown(row) { return /unavail/i.test(_s(row && (row.lifecycleState || row.atsState))); }

/** notesOf(json) -> the notes array of a raw Decisiv activity_logs page, or null on a bad shape. */
// same rule as decisiv_api._notesOf (raw JSON: {notes:[...]} or a bare array), but null on a bad shape
function notesOf(j) { return (j && Array.isArray(j.notes)) ? j.notes : (Array.isArray(j) ? j : null); }
function _isDraft(n) { return !!(n && (n.draft === true || /^draft$/i.test(_s(n.status)))); }
/** noteIds(notes) -> numeric note ids (drafts ignored), as strings, in served order. */
function noteIds(notes) {
  const out = [];
  for (const n of Array.isArray(notes) ? notes : []) {
    if (!_isObj(n) || _isDraft(n)) continue;
    const id = typeof n.id === 'number' ? n.id : (/^\d+$/.test(_s(n.id)) ? Number(n.id) : NaN);
    if (Number.isFinite(id)) out.push(String(id));
  }
  return out;
}
function dedupeById(notes) {
  const seen = new Set();
  const out = [];
  for (const n of notes) {
    if (!_isObj(n)) continue;
    const k = n.id != null ? 'i' + n.id : 'x' + out.length;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(n);
  }
  return out;
}

/** spliceAsistNotes(prev, pageText) -> new asistNotes (direct estimate: replace; SR rows: only the estimate section). */
function spliceAsistNotes(prev, pageText) {
  const p = _s(prev);
  const text = _s(pageText).trim();
  const i = p.indexOf(EST_MARK);
  if (i >= 0) {
    const start = i + EST_MARK.length;
    const rest = p.slice(start);
    const j = rest.search(/\n\n--- [^\n]+ ---\n/);
    const tail = j >= 0 ? rest.slice(j) : '';
    return (p.slice(0, i) + EST_MARK + '\n' + text + tail).slice(0, ASIST_CAP);
  }
  if (/^--- [^\n]+ ---\n/.test(p)) return (EST_MARK + '\n' + text + '\n\n' + p).slice(0, ASIST_CAP);
  return text.slice(0, ASIST_CAP);
}

function _hostOf(decisiv, url) {
  try { if (typeof decisiv.originFor === 'function') return _s(decisiv.originFor(url)); } catch (_) {}
  try { return new URL(url).host; } catch (_) { return url; }
}

/**
 * checkNewNotes({ pushData, ctx, now, cfg, deps }) -> {
 *   targets, read, cold, baseline, changed: [unitId], saved, stoppedHosts: [host], rawNotes: { unitId: notes[] }, dirty: [unitId] }
 * deps (tests): { store, rtStore, decisiv, runCanonicalPass, loadExtract, woFacts, woExtract, log }
 * Never throws.
 */
async function checkNewNotes(opts) {
  const o = opts || {};
  const d = o.deps || {};
  const out = { targets: 0, read: 0, cold: 0, baseline: 0, changed: [], saved: false, stoppedHosts: [], rawNotes: {}, dirty: [] };
  const log = d.log || (() => { try { return require('../utils/logger')('repair-timeline'); } catch (_) { return { info() {}, warn() {}, debug() {} }; } })();
  const debug = (m) => { try { (log.debug || log.info).call(log, m); } catch (_) {} };
  try {
    const S = d.rtStore || require('./store');
    if (!S.ready()) return out;
    const store = d.store || require('../store');
    const now = Number.isFinite(o.now) ? o.now : Date.now();
    const maxUnits = o.cfg && o.cfg.noteWatch && Number.isInteger(o.cfg.noteWatch.maxUnits) ? o.cfg.noteWatch.maxUnits : 40;
    const rows = ((store.load('fleetData', {}) || {}).rows) || [];
    const caseUrlOf = (r) => { for (const u of [r.offsiteShopEventUrl, r.savedOffsiteUrl, r.asistSrUrl]) { const m = EST_RE.exec(_s(u)); if (m) return { url: m[0], estId: m[1] }; } return null; };
    const nwOf = (id) => { const st = S.getUnitState(id); return st && _isObj(st.notewatch) ? st.notewatch : {}; };
    const putNw = (id, nw) => { try { S.setNotewatchState(id, nw, now); } catch (e) { log.warn('[rt] note watch state ' + id + ': ' + e.message); } };

    // 1. Targets: down rows with a Decisiv estimate URL, oldest checkedAt first, then the cap.
    const targets = [];
    const dtnaRows = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!_isObj(r) || !r.equipmentId || !_isDown(r)) continue;
      const c = caseUrlOf(r);
      const id = _s(r.equipmentId);
      if (c) targets.push({ unitId: id, url: c.url, estId: c.estId, wrId: _s(r._offsiteWrId), nw: nwOf(id) });
      else if (r.asistSource === 'dtna') dtnaRows.push(r);
    }
    targets.sort((a, b) => ((a.nw.checkedAt || 0) - (b.nw.checkedAt || 0)) || (a.unitId < b.unitId ? -1 : (a.unitId > b.unitId ? 1 : 0)));
    const picked = targets.slice(0, maxUnits);
    out.targets = picked.length;

    // 2. Decisiv reads (network only; warm windows only; serialized).
    const decisiv = picked.length ? (d.decisiv || require('../scrapers/decisiv_api')) : null;
    const stopped = new Set();
    const pending = [];
    for (const t of picked) {
      const host = _hostOf(decisiv, t.url);
      if (stopped.has(host)) continue;
      const nw = Object.assign({}, t.nw);
      nw.checkedAt = now;
      let warm = false;
      try { warm = !!decisiv.isWarm(t.url); } catch (_) { warm = false; }
      if (!warm) { out.cold += 1; putNw(t.unitId, nw); continue; }
      let page1 = null;
      try {
        page1 = await decisiv.getActivityLogsIfWarm(t.estId, { srUrl: t.url, page: 1, perPage: PER_PAGE });
      } catch (e) {
        const code = e && e.code;
        putNw(t.unitId, nw);
        if (code === 'DECISIV_SESSION_INVALID') { stopped.add(host); log.info('[rt] note watch: Decisiv session invalid, host stopped for this cycle'); continue; }
        if (code === 'DECISIV_NOT_WARM') { out.cold += 1; continue; }
        log.warn('[rt] note watch ' + t.unitId + ': ' + (code || 'error'));
        continue;
      }
      if (notesOf(page1) === null) { putNw(t.unitId, nw); log.warn('[rt] note watch ' + t.unitId + ': bad activity JSON'); continue; }
      out.read += 1;
      const ids1 = noteIds(notesOf(page1));
      const firstSight = !Array.isArray(nw.seenIds) || nw.wrId !== t.wrId;
      const seen = new Set(firstSight ? [] : nw.seenIds);
      const fresh = ids1.filter((id) => !seen.has(id));
      if (!firstSight && !fresh.length) { putNw(t.unitId, nw); continue; }
      // Pages 2..4 only while the previous page is full (50 notes), same warm window.
      const pages = [page1];
      let complete = true;
      try {
        for (let p = 2; p <= MAX_PAGES && notesOf(pages[pages.length - 1]).length === PER_PAGE; p++) {
          let r = null;
          try { r = await decisiv.getActivityLogsIfWarm(t.estId, { srUrl: t.url, page: p, perPage: PER_PAGE }); }
          catch (e) {
            complete = false;
            if (e && e.code === 'DECISIV_SESSION_INVALID') throw e;   // caught below: stop this host
            debug('[rt] note watch ' + t.unitId + ': page ' + p + ' ' + ((e && e.code) || 'error'));
            break;                                                     // DECISIV_NOT_WARM / API error: keep pages 1..p-1
          }
          if (!notesOf(r)) { complete = false; break; }
          pages.push(r);
        }
      } catch (e) {
        stopped.add(host);
        putNw(t.unitId, Object.assign({}, t.nw, { checkedAt: now }));
        log.info('[rt] note watch: Decisiv session invalid on a later page, host stopped for this cycle');
        continue;
      }
      const rawNotes = dedupeById(pages.flatMap((j) => notesOf(j)));
      const allIds = noteIds(rawNotes);
      if (firstSight) {
        nw.seenIds = allIds.slice(0, SEEN_KEEP);
        nw.wrId = t.wrId;
        putNw(t.unitId, nw);
        out.baseline += 1;
        out.rawNotes[t.unitId] = rawNotes;
        out.dirty.push(t.unitId);
        continue;
      }
      pending.push({ t, nw, pages, complete, rawNotes, allIds });
    }
    out.stoppedHosts = [...stopped];

    // 5. Apply the new notes onto the re-loaded stored rows, one save.
    if (pending.length) {
      const fd = store.load('fleetData', {}) || {};
      const live = Array.isArray(fd.rows) ? fd.rows : [];
      let xf = { enabled: false };
      try { xf = (d.loadExtract || require('../config/perf-flags').loadExtract)() || { enabled: false }; } catch (_) { xf = { enabled: false }; }
      const fmt = d.decisiv || require('../scrapers/decisiv_api');
      const applied = [];
      for (const p of pending) {
        const row = live.find((r) => r && _s(r.equipmentId) === p.t.unitId);
        if (!row || _s(row._offsiteWrId) !== p.t.wrId || p.nw.wrId !== p.t.wrId) { debug('[rt] note watch ' + p.t.unitId + ': WR changed, skipped'); continue; }
        let factsOk = !xf.enabled;
        if (p.complete && xf.enabled) {
          try {
            const prev = row.offsiteFacts;
            const wx = d.woExtract || require('../repair-intel/wo-extract');
            const block = wx.extractDecisivNotes(p.rawNotes, {
              estimateId: p.t.estId,
              estimateDetail: prev && prev.dealer ? { estimate: { dealer: prev.dealer } } : null,  // keeps the dealer facts the live enrich got from estimate detail
              now, partial: p.pages.length === MAX_PAGES && notesOf(p.pages[MAX_PAGES - 1]).length === PER_PAGE,
            });
            if (block && Array.isArray(block.facts)) { row.offsiteFacts = block; factsOk = true; }
            else log.warn('[rt] note watch ' + p.t.unitId + ': extraction returned no facts');
          } catch (e) { log.warn('[rt] note watch ' + p.t.unitId + ': extraction failed (' + ((e && e.name) || 'error') + ')'); }
        }
        let text = '';
        try { text = fmt.formatActivityLogs(p.pages[0]).text; } catch (_) { text = SRC.rawNotesText(notesOf(p.pages[0])); }
        row.asistNotes = spliceAsistNotes(row.asistNotes, text);
        const stamp = p.complete && factsOk;
        if (stamp) row.asistScrapedAt = new Date(now).toISOString();
        applied.push({ p, stamp });
      }
      if (applied.length) {
        if (xf.enabled) {
          try { (d.woFacts || require('../repair-intel/wo-facts')).refreshFleetFacts(live, xf); }
          catch (e) { log.warn('[rt] note watch: fact refresh skipped (' + e.message + ')'); }
        }
        let saved = false;
        try { store.save('fleetData', fd); saved = true; } catch (e) { log.warn('[rt] note watch: fleetData save failed: ' + e.message); }
        if (saved) {
          out.saved = true;
          if (o.ctx) o.ctx.lastData = fd;
          for (const { p } of applied) {
            const merged = p.allIds.concat((p.nw.seenIds || []).filter((id) => !p.allIds.includes(id))).slice(0, SEEN_KEEP);
            putNw(p.t.unitId, Object.assign({}, p.nw, { seenIds: merged }));
            out.rawNotes[p.t.unitId] = p.rawNotes;
            out.changed.push(p.t.unitId);
            out.dirty.push(p.t.unitId);
          }
        }
      }
    }

    // 3. DTNA: compare comment ids with the stored ones (no network).
    if (dtnaRows.length) {
      const cache = store.load('dtnaCaseCache', {}) || {};
      for (const r of dtnaRows) {
        const c = B.dtnaCaseOf(r, cache);
        if (!c) continue;
        const id = _s(r.equipmentId);
        const nw = nwOf(id);
        const ids = (Array.isArray(c.comments) ? c.comments : []).map((x) => x && x.id).filter((x) => x != null).map(String);
        const first = !Array.isArray(nw.dtnaSeen);
        const fresh = first ? [] : ids.filter((x) => !nw.dtnaSeen.includes(x));
        if (!first && !fresh.length && nw.dtnaLastAt === (c.lastCommentAt || null)) continue;
        putNw(id, Object.assign({}, nw, { dtnaSeen: ids.slice(-SEEN_KEEP), dtnaLastAt: c.lastCommentAt || null }));
        if (fresh.length) out.dirty.push(id);
      }
    }

    // 6. One canonical pass when fleetData changed.
    if (out.saved) {
      try {
        const run = d.runCanonicalPass || require('../orcha/canonical_runner').requestCanonicalPass;
        const cr = run({ pushData: o.pushData, ctx: o.ctx });
        if (cr && typeof cr.then === 'function') await cr;
      } catch (e) { log.warn('[rt] note watch: canonical pass failed (non-fatal): ' + e.message); }
    }
    if (out.read || out.cold) log.info('[rt] note watch: ' + out.read + '/' + out.targets + ' read, ' + out.cold + ' cold, ' + out.changed.length + ' changed');
  } catch (e) {
    try { log.warn('[rt] note watch error (non-fatal): ' + e.message); } catch (_) {}
  }
  return out;
}

module.exports = { checkNewNotes, notesOf, noteIds, dedupeById, spliceAsistNotes, PER_PAGE, MAX_PAGES, SEEN_KEEP };
