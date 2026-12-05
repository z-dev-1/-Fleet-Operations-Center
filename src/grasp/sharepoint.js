'use strict';
/**
 * src/grasp/sharepoint.js - GRASP transport for SharePoint pushes.
 *
 * GRASP (grasp-mcp over stdio) finds, downloads and uploads the .xlsx. The edit itself is the
 * same code the browser path runs (xlsx_edit -> sp_push_script.js), so workbook output is
 * identical. Rows at or above the header row (the hand-maintained top summary section) are
 * never written: spEditWorkbook aborts the whole edit if one would change.
 *
 * Logging rule: op names, counts and codes only. Workbooks are identified by index, never by
 * name, path or URL. Errors surfaced to callers are codes, never message text from a reply.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GraspError, GRASP_CODES, getGraspClient } = require('./client');

const SP_CODES = Object.freeze({
  FILE_NOT_FOUND: 'SP_FILE_NOT_FOUND',
  AMBIGUOUS: 'SP_AMBIGUOUS',
  WORKBOOK_CHANGED: 'SP_WORKBOOK_CHANGED',
  EDIT_FAILED: 'SP_EDIT_FAILED',
  BACKUP_FAILED: 'SP_BACKUP_FAILED',
  SIZE_LIMIT: 'SP_SIZE_LIMIT',
  UPLOAD_FAILED: 'SP_UPLOAD_FAILED',
  UPLOAD_UNKNOWN: 'SP_UPLOAD_UNKNOWN',
  NOT_APPROVED: 'SP_NOT_APPROVED',
});

const TRANSPORTS = ['grasp', 'browser', 'auto'];
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PAGES = 10;
const UUID_XLSX_RE = /^[0-9a-f-]{36}\.xlsx$/;
const WB_PATH_RE = /^\/sites\/([^/]+)\/([^/]+(?:\/[^/]+)*)\/([^/]+\.xlsx)$/i;
const BACKUP_KEEP = 5;
const BACKUP_MIN = 2;
const BACKUP_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const BACKUP_TOTAL_CAP = 1024 * 1024 * 1024;
const LEFTOVER_AGE_MS = 3600 * 1000;
const STATUS_TTL_MS = 30000;
const IO_TIMEOUT_MS = 120000;

// ── normalizers (reply field names are matched case-insensitively) ───────────
function pick(o, names) {
  if (!o || typeof o !== 'object') return undefined;
  const keys = Object.keys(o);
  for (const n of names) {
    const k = keys.find((x) => x.toLowerCase() === n.toLowerCase());
    if (k !== undefined && o[k] != null) return o[k];
  }
  return undefined;
}
const _str = (v) => (typeof v === 'string' && v.trim() ? v : (typeof v === 'number' ? String(v) : ''));

function normalizeItem(raw) {
  const size = pick(raw, ['size']);
  const f = pick(raw, ['folder']);
  const type = String(pick(raw, ['type', 'itemType']) || '').toLowerCase();
  return {
    id: _str(pick(raw, ['id', 'itemId'])),
    name: _str(pick(raw, ['name'])),
    webUrl: _str(pick(raw, ['webUrl', 'web_url'])),
    size: size == null || size === '' || isNaN(Number(size)) ? null : Number(size),
    eTag: _str(pick(raw, ['eTag', 'etag'])),
    cTag: _str(pick(raw, ['cTag', 'ctag'])),
    lastModified: _str(pick(raw, ['lastModifiedDateTime', 'lastModified', 'last_modified'])),
    isFolder: !!f || type === 'folder',
  };
}
function normalizeSite(raw) {
  return { id: _str(pick(raw, ['id', 'siteId'])), name: _str(pick(raw, ['name', 'displayName'])), webUrl: _str(pick(raw, ['webUrl', 'web_url'])) };
}
/** reply -> {items:[raw], nextPageToken} (accepts a bare array or an object wrapping one). */
function normalizePage(reply) {
  let items = [];
  if (Array.isArray(reply)) items = reply;
  else if (reply && typeof reply === 'object') {
    for (const k of ['value', 'items', 'files', 'sites', 'libraries', 'children', 'results', 'data']) {
      const key = Object.keys(reply).find((x) => x.toLowerCase() === k);
      if (key && Array.isArray(reply[key])) { items = reply[key]; break; }
    }
    if (!items.length) { const key = Object.keys(reply).find((x) => Array.isArray(reply[x])); if (key) items = reply[key]; }
  }
  const t = pick(reply, ['nextPageToken', 'next_page_token']);
  return { items, nextPageToken: typeof t === 'string' && t ? t : '' };
}

function _dec(s) { try { return decodeURIComponent(s); } catch (_) { return String(s); } }
function _urlPath(u) { try { return _dec(new URL(u).pathname); } catch (_) { return _dec(String(u || '')); } }
const _ci = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Version fields compared before an upload: eTag, else cTag, else lastModified+size. */
function compareVersions(a, b) {
  if (a.eTag && b.eTag) return a.eTag === b.eTag ? 'same' : 'changed';
  if (a.cTag && b.cTag) return a.cTag === b.cTag ? 'same' : 'changed';
  if (a.lastModified && b.lastModified && a.size != null && b.size != null) {
    return (a.lastModified === b.lastModified && a.size === b.size) ? 'same' : 'changed';
  }
  return 'none';
}
function hasVersion(it) { return !!(it.eTag || it.cTag || (it.lastModified && it.size != null)); }
function versionLabel(it) { return it.eTag ? 'eTag' : (it.cTag ? 'cTag' : (hasVersion(it) ? 'lastModified+size' : 'none')); }

function _err(code, op) { return new GraspError(code, op); }

function createGraspSp(deps) {
  const d = deps || {};
  const getClient = () => d.client || getGraspClient();
  const getStore = () => d.store || require('../store');
  const getDataDir = () => (d.dataDir ? d.dataDir() : require('../config/paths').P.dataDir);
  const editor = d.editor || require('./xlsx_edit');
  const now = d.now || Date.now;
  const uuid = d.uuid || (() => crypto.randomUUID());
  const logger = d.logger || (() => { try { return require('../utils/logger').createLogger('grasp-sp'); } catch (_) { return { info() {}, warn() {}, error() {} }; } })();

  const dlDir = () => path.join(getDataDir(), 'sp-dl');
  const backupRoot = () => path.join(getDataDir(), 'sp-backups');

  // ── settings (all writes via store.update, never load-then-save) ────────────
  function _spSettings() { const s = getStore().load('settings', {}) || {}; return s.sharepoint || {}; }
  function _patchSp(patch) {
    getStore().update('settings', (s) => { s = s || {}; s.sharepoint = Object.assign({}, s.sharepoint, patch); return s; }, {});
  }
  function getTransportSetting() { const v = _spSettings().transport; return TRANSPORTS.indexOf(v) >= 0 ? v : 'auto'; }
  function isWriteApproved() { return _spSettings().graspWriteApproved === true; }
  function setTransport(value) { _patchSp({ transport: value }); return getTransportSetting(); }
  function approveWrites() { _patchSp({ graspWriteApproved: true }); return true; }
  function saveLastRun(run) { _patchSp({ lastRun: { at: new Date(now()).toISOString(), transport: run.transport, fellBack: !!run.fellBack, code: run.code || 'none' } }); }
  function getLastRun() { return _spSettings().lastRun || null; }

  // ── run flag / status ───────────────────────────────────────────────────────
  let _runActive = false; let _activeTransport = null;
  let _statusCache = null; let _probeOk = false;
  function beginRun() { _runActive = true; _cleanupLeftovers(); }
  function endRun() { _runActive = false; _activeTransport = null; }
  function setActiveTransport(t) { _activeTransport = t; }

  async function getTransportStatus(opts) {
    const refresh = !!(opts && opts.refresh);
    const transport = getTransportSetting();
    const base = () => ({ transport, writesApproved: isWriteApproved(), activeTransport: _runActive ? _activeTransport : null, lastRun: getLastRun(), backupDir: backupRoot() });
    if (transport === 'browser') return Object.assign(base(), { state: 'unknown', checkedAt: new Date(now()).toISOString() });
    if (_runActive && _statusCache) return Object.assign(base(), { state: _statusCache.state, checkedAt: _statusCache.checkedAt });
    if (_runActive) return Object.assign(base(), { state: 'unknown', checkedAt: new Date(now()).toISOString() });
    if (!refresh && _statusCache && now() - _statusCache.at < STATUS_TTL_MS) return Object.assign(base(), { state: _statusCache.state, checkedAt: _statusCache.checkedAt });
    let state = 'ready';
    try { await getClient().call('get_profile', { appContext: 'file' }); }
    catch (e) {
      const c = e && e.code;
      state = c === GRASP_CODES.AUTH ? 'auth-needed' : (c === GRASP_CODES.BINARY_MISSING ? 'binary-missing' : 'unavailable');
    }
    _statusCache = { state, at: now(), checkedAt: new Date(now()).toISOString() };
    return Object.assign(base(), { state, checkedAt: _statusCache.checkedAt });
  }

  // ── GRASP calls ─────────────────────────────────────────────────────────────
  async function getMeta(ids) {
    const raw = await getClient().call('get_drive_item', { driveId: ids.driveId, itemId: ids.itemId });
    const it = normalizeItem(raw);
    if (!it.id) throw _err(GRASP_CODES.PROTOCOL, 'get_drive_item');
    if (it.size != null && it.size < 0) throw _err(GRASP_CODES.PROTOCOL, 'get_drive_item');
    return it;
  }

  async function listAll(tool, args, match) {
    const matches = []; let token = ''; let pages = 0; let capped = false;
    for (;;) {
      const a = Object.assign({ maxResults: 100 }, args);
      if (token) a.pageToken = token;
      const page = normalizePage(await getClient().call(tool, a));
      pages++;
      for (const raw of page.items) { const r = match(raw); if (r) matches.push(r); }
      if (!page.nextPageToken) break;
      if (pages >= MAX_PAGES) { capped = true; break; }
      token = page.nextPageToken;
    }
    return { matches, capped };
  }

  function _one(res, code) {
    if (res.matches.length > 1) throw _err(SP_CODES.AMBIGUOUS, 'resolve');
    if (!res.matches.length) throw _err(res.capped ? SP_CODES.AMBIGUOUS : code, 'resolve');
    return res.matches[0];
  }

  /** wb.path -> {siteId, driveId, itemId}. Deterministic walk, no search. */
  async function _walk(wbPath) {
    const m = WB_PATH_RE.exec(String(wbPath || ''));
    if (!m) throw _err(SP_CODES.FILE_NOT_FOUND, 'resolve');
    const siteSeg = _dec(m[1]);
    const parts = m[2].split('/').map(_dec);
    const libSeg = parts[0]; const folders = parts.slice(1); const fileName = _dec(m[3]);

    // Graph site search finds nothing for a hyphenated term (observed live), so search with
    // hyphens/underscores as spaces first, then the raw segment. The URL match stays exact.
    const terms = [siteSeg.replace(/[-_]+/g, ' ').trim(), siteSeg].filter((t, i, a) => t && a.indexOf(t) === i);
    let siteRes = null;
    for (const term of terms) {
      siteRes = await listAll('list_sharepoint_sites', { searchTerm: term }, (raw) => {
        const s = normalizeSite(raw);
        if (!s.id) return null;
        return _ci(_urlPath(s.webUrl).replace(/\/+$/, ''), '/sites/' + siteSeg) ? s : null;   // sub-sites are unsupported
      });
      if (siteRes.matches.length) break;
    }
    const site = _one(siteRes, SP_CODES.FILE_NOT_FOUND);

    const libs = [];
    const byUrl = await listAll('list_sharepoint_site_libraries', { siteId: site.id }, (raw) => {
      const l = normalizeSite(raw);
      if (!l.id) return null;
      libs.push(l);
      const last = _urlPath(l.webUrl).replace(/\/+$/, '').split('/').pop();
      return _ci(last, libSeg) ? l : null;
    });
    let lib;
    if (byUrl.matches.length) lib = _one(byUrl, SP_CODES.FILE_NOT_FOUND);
    else {
      const byName = libs.filter((l) => _ci(l.name, libSeg));
      if (byName.length !== 1) throw _err(byName.length > 1 ? SP_CODES.AMBIGUOUS : SP_CODES.FILE_NOT_FOUND, 'resolve');
      lib = byName[0];
    }

    let folderId = 'root'; let item = null;
    const names = folders.concat([fileName]);
    for (let i = 0; i < names.length; i++) {
      const want = names[i];
      item = _one(await listAll('list_library_files', { libraryId: lib.id, siteId: site.id, folderId }, (raw) => {
        const it = normalizeItem(raw);
        return it.id && _ci(it.name, want) ? it : null;
      }), SP_CODES.FILE_NOT_FOUND);
      folderId = item.id;
    }
    return { siteId: site.id, driveId: lib.id, itemId: item.id, name: item.name || fileName };
  }

  function _readCache() { try { return getStore().load('spGraspIds', {}) || {}; } catch (_) { return {}; } }
  function _writeCache(key, val) {
    try { getStore().update('spGraspIds', (c) => { c = c || {}; if (val) c[key] = val; else delete c[key]; return c; }, {}); } catch (_) { /* cache is best effort */ }
  }

  /** {siteId, driveId, itemId} plus the item meta that validated it. */
  async function resolveWorkbook(wb) {
    const key = wb.path;
    const base = path.posix.basename(String(wb.path || ''));
    const cached = _readCache()[key];
    if (cached && cached.driveId && cached.itemId) {
      try {
        const meta = await getMeta(cached);
        if (_ci(meta.name, base)) return { ids: { siteId: cached.siteId, driveId: cached.driveId, itemId: cached.itemId }, meta };
      } catch (e) {
        if (e && e.code !== GRASP_CODES.TOOL_ERROR && e.code !== GRASP_CODES.PROTOCOL) throw e;
      }
      _writeCache(key, null);
    }
    const w = await _walk(wb.path);   // second failure is SP_FILE_NOT_FOUND from the walk
    const ids = { siteId: w.siteId, driveId: w.driveId, itemId: w.itemId };
    const meta = await getMeta(ids);
    _writeCache(key, { siteId: ids.siteId, driveId: ids.driveId, itemId: ids.itemId, name: meta.name || w.name, resolvedAt: new Date(now()).toISOString() });
    return { ids, meta };
  }

  /**
   * Spawn, initialize, get_profile (file registration), then a one-time capability probe: the
   * first workbook must come back with a usable version field, else GRASP_PROTOCOL.
   */
  async function ensureReady(firstWb) {
    await getClient().ensureStarted();
    await getClient().call('get_profile', { appContext: 'file' });
    if (!_probeOk && firstWb) {
      const r = await resolveWorkbook(firstWb);
      if (!hasVersion(r.meta)) throw _err(GRASP_CODES.PROTOCOL, 'probe');
      _probeOk = true;
      logger.info('[grasp-sp] capability probe ok version=' + versionLabel(r.meta));
    }
    return true;
  }

  // ── download / upload ───────────────────────────────────────────────────────
  async function _download(ids, meta) {
    if (meta.size != null && meta.size > MAX_BYTES) throw _err(SP_CODES.SIZE_LIMIT, 'download');
    const name = uuid() + '.xlsx';
    if (!UUID_XLSX_RE.test(name)) throw _err(GRASP_CODES.PROTOCOL, 'download');
    const p = path.join(dlDir(), name);
    try {
      await getClient().call('download_sharepoint_file', {
        fileId: ids.itemId, driveId: ids.driveId, siteId: ids.siteId, savePath: name, maxSizeBytes: MAX_BYTES,
      }, { timeoutMs: IO_TIMEOUT_MS });
      let st;
      try { st = fs.statSync(p); } catch (_) { throw _err(GRASP_CODES.PROTOCOL, 'download'); }
      if (st.size > MAX_BYTES) throw _err(SP_CODES.SIZE_LIMIT, 'download');
      if (st.size === 0) throw _err(SP_CODES.EDIT_FAILED, 'download');
      return fs.readFileSync(p);
    } finally { try { fs.unlinkSync(p); } catch (_) { /* already gone */ } }
  }

  function _cleanupLeftovers() {
    try {
      const dir = dlDir();
      for (const f of fs.readdirSync(dir)) {
        if (!UUID_XLSX_RE.test(f)) continue;
        try { const st = fs.statSync(path.join(dir, f)); if (now() - st.mtimeMs > LEFTOVER_AGE_MS) fs.unlinkSync(path.join(dir, f)); } catch (_) {}
      }
    } catch (_) { /* dir may not exist yet */ }
  }

  // ── backups ─────────────────────────────────────────────────────────────────
  const workbookKey = (wb) => crypto.createHash('sha1').update(String(wb.path || '')).digest('hex').slice(0, 10);

  function _writeBackup(wb, bytes, ids, meta) {
    try {
      const dir = path.join(backupRoot(), workbookKey(wb));
      fs.mkdirSync(dir, { recursive: true });
      const t = new Date(now());
      const stamp = t.toISOString().replace(/[-:]/g, '').replace('.', '').replace(/Z$/, '');   // yyyyMMddTHHmmssSSS
      let n = 1; let base;
      do { base = stamp + '-' + String(n).padStart(2, '0'); n++; } while (fs.existsSync(path.join(dir, base + '.xlsx')));
      fs.writeFileSync(path.join(dir, base + '.xlsx'), bytes);
      fs.writeFileSync(path.join(dir, base + '.json'), JSON.stringify({
        itemId: ids.itemId, driveId: ids.driveId, size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        version: versionLabel(meta), pushedAt: t.toISOString(), reason: 'push',
      }));
      return path.join(dir, base + '.xlsx');
    } catch (_) { throw _err(SP_CODES.BACKUP_FAILED, 'backup'); }
  }

  function _listBackups(dir) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.xlsx')); } catch (_) { return []; }
    return names.map((f) => {
      const p = path.join(dir, f); let st = null;
      try { st = fs.statSync(p); } catch (_) { return null; }
      return { file: f, p, mtime: st.mtimeMs, size: st.size };
    }).filter(Boolean).sort((a, b) => (a.file < b.file ? 1 : -1));   // newest first (timestamped names)
  }
  function _rm(b) { try { fs.unlinkSync(b.p); } catch (_) {} try { fs.unlinkSync(b.p.replace(/\.xlsx$/, '.json')); } catch (_) {} }

  /** Keep the newest 5, drop older than 14 days, always keep the newest 2; then a 1 GB total cap. */
  function pruneBackups(key, nowMs) {
    const t = nowMs != null ? nowMs : now();
    try {
      const list = _listBackups(path.join(backupRoot(), key));
      list.forEach((b, i) => { if (i >= BACKUP_MIN && (i >= BACKUP_KEEP || t - b.mtime > BACKUP_MAX_AGE_MS)) _rm(b); });
      const all = [];
      for (const k of fs.readdirSync(backupRoot())) {
        const l = _listBackups(path.join(backupRoot(), k));
        l.forEach((b, i) => { if (i >= BACKUP_MIN) all.push(b); });
      }
      let total = 0;
      for (const k of fs.readdirSync(backupRoot())) total += _listBackups(path.join(backupRoot(), k)).reduce((n, b) => n + b.size, 0);
      all.sort((a, b) => a.mtime - b.mtime);
      for (const b of all) { if (total <= BACKUP_TOTAL_CAP) break; _rm(b); total -= b.size; }
    } catch (_) { logger.warn('[grasp-sp] prune failed'); }
  }

  // ── push / verify ───────────────────────────────────────────────────────────
  const UNKNOWN_OUTCOME = new Set([GRASP_CODES.TIMEOUT, GRASP_CODES.CRASH, GRASP_CODES.AUTH, GRASP_CODES.RATE_LIMIT]);

  /**
   * pushWorkbook(wb, sheets, {dryRun, target, run}) -> {pushed, updated, errors, log, uploadFailed?, uploadOutcomeUnknown?}
   * Throws a GraspError only BEFORE the upload call. Once run.uploadsStarted is incremented it never throws.
   */
  async function pushWorkbook(wb, sheets, o) {
    const opt = o || {};
    const run = opt.run || { uploadsStarted: 0 };
    let ids; let meta0;
    if (opt.target) { ids = opt.target; meta0 = await getMeta(ids); }
    else { const r = await resolveWorkbook(wb); ids = r.ids; meta0 = r.meta; }

    const bytes = await _download(ids, meta0);
    const t0 = now();
    const ed = await editor.editWorkbook(bytes, { sheets, dryRun: !!opt.dryRun, quiet: true });
    const res = ed.results;
    const out = (extra) => Object.assign({ pushed: res.pushed, updated: res.updated, removed: res.removed, errors: res.errors, log: res.log, editMs: now() - t0 }, extra || {});

    if (res.errors > 0 && !ed.newZip) return out();                       // (1) hard abort / every sheet errored
    if (!ed.changed && res.errors === 0) return out({ noChange: true });  // (2) no change: verify only
    if (opt.dryRun) { res.log.push('DRY RUN - skipping upload'); return out({ dryRun: true }); }

    // (3) upload path: write the new bytes where GRASP is known to read/write, check the version, back up, upload
    const tmp = path.join(dlDir(), uuid() + '.xlsx');
    try {
      fs.mkdirSync(dlDir(), { recursive: true });
      fs.writeFileSync(tmp, ed.newZip);
      const meta1 = await getMeta(ids);
      const cmp = compareVersions(meta0, meta1);
      if (cmp === 'none') throw _err(GRASP_CODES.PROTOCOL, 'version');
      if (cmp === 'changed') throw _err(SP_CODES.WORKBOOK_CHANGED, 'version');
      _writeBackup(wb, bytes, ids, meta0);

      run.uploadsStarted++;
      try {
        await getClient().call('upload_file_content', { driveId: ids.driveId, siteId: ids.siteId, itemId: ids.itemId, localPath: tmp }, { timeoutMs: IO_TIMEOUT_MS });
      } catch (e) {
        const code = e && e.code;
        if (UNKNOWN_OUTCOME.has(code)) {
          res.log.push('ERROR: upload outcome unknown (' + SP_CODES.UPLOAD_UNKNOWN + ')');
          return out({ uploadOutcomeUnknown: true, code: SP_CODES.UPLOAD_UNKNOWN });
        }
        res.errors++;
        res.log.push('ERROR: upload failed (' + SP_CODES.UPLOAD_FAILED + ')');
        return out({ uploadFailed: true, code: SP_CODES.UPLOAD_FAILED });
      }
      res.log.push('Upload SUCCESS');
      pruneBackups(workbookKey(wb), now());
      return out();
    } finally { try { fs.unlinkSync(tmp); } catch (_) { /* may not exist */ } }
  }

  /** Re-download and run the same read-back checks. Same object spVerifyWorkbook returns. */
  async function verifyWorkbook(wb, verifySheets, o) {
    const opt = o || {};
    try {
      let ids; let meta;
      if (opt.target) { ids = opt.target; meta = await getMeta(ids); }
      else { const r = await resolveWorkbook(wb); ids = r.ids; meta = r.meta; }
      const bytes = await _download(ids, meta);
      const v = await editor.verifyBuffer(bytes, { sheets: verifySheets });
      v.downloadedBytes = bytes.length;
      return v;
    } catch (e) {
      return { ok: false, downloadedBytes: 0, sheets: [], errors: ['verify exception: ' + ((e && e.code) || 'ERROR')], log: [] };
    }
  }

  return {
    getTransportSetting, isWriteApproved, setTransport, approveWrites, saveLastRun, getLastRun,
    ensureReady, resolveWorkbook, pushWorkbook, verifyWorkbook, beginRun, endRun, setActiveTransport,
    pruneBackups, getTransportStatus, workbookKey,
  };
}

let _default = null;
function getGraspSp() { if (!_default) _default = createGraspSp(); return _default; }

/** Register the quit hook once (no main.js change). Skipped outside Electron. */
function registerShutdown() {
  try { require('electron').app.once('will-quit', () => { try { getGraspClient().shutdown(); } catch (_) {} }); } catch (_) { /* not in Electron */ }
}

module.exports = {
  createGraspSp, getGraspSp, registerShutdown, SP_CODES, TRANSPORTS,
  normalizeItem, normalizeSite, normalizePage, compareVersions, hasVersion,
};
