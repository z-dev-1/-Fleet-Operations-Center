'use strict';
/**
 * slack/avatars.js — Slack profile photos, fetched in the MAIN process only (DESIGN 12.6, AC-18).
 *
 * The renderer CSP stays closed: photos reach it as data: URLs built here from validated, cached bytes.
 * Everything about a photo URL or its bytes is untrusted until it passes these checks:
 *   - https, no credentials, port 443 only, <= 500 chars, host on the Slack image allow-list
 *   - <= 2 redirects, every hop re-validated against the allow-list
 *   - status 200, <= 256 KB (aborted as soon as the cap is exceeded), content-type image/jpeg|png|gif|webp
 *     (never svg), and the first bytes must match the declared type
 * Cache: <dataDir>/avatars/<SLACKID>-<size>-<hash16>.<ext>, index key `slackAvatarIndex`. A photo is refetched
 * only when its URL changes. A failed fetch backs off 1 h, 4 h, 24 h for the same URL; a new URL resets it.
 *
 * Containment: this module and ipc/avatars.js are the only code that touches photo URLs or bytes. Nothing here
 * logs a URL (host only), and nothing under src/orcha, src/ai or src/autopilot may require it.
 *
 * Deps (all injectable): { httpGet, fs, now, store, dir, logger, getPhotoUrl }
 *   httpGet(url, {timeoutMs, maxBytes}) -> {status, headers, body:Buffer, tooLarge?}   ONE hop, never follows redirects
 */

const crypto = require('crypto');
const path = require('path');

const MAX_BYTES = 256 * 1024;
const MAX_URL = 500;
const MAX_REDIRECTS = 2;
const TIMEOUT_MS = 10000;
const SIZES = [72, 192];
const INDEX_KEY = 'slackAvatarIndex';
const MAX_IDS = 200;
const INDEX_CAP = 5000;
const BACKOFF_MS = [3600 * 1000, 4 * 3600 * 1000, 24 * 3600 * 1000];
const HOST_SUFFIXES = ['.slack-edge.com', '.slack-files.com', '.slack.com'];
const HOST_EXACT = ['secure.gravatar.com'];
const ID_RE = /^[A-Za-z0-9]{1,32}$/;

const TYPES = {
  'image/jpeg': { ext: 'jpg', magic: (b) => b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
  'image/png': { ext: 'png', magic: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 },
  'image/gif': { ext: 'gif', magic: (b) => b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  'image/webp': { ext: 'webp', magic: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
};
const EXT_TO_MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

/** The mime type whose magic number matches `buf`, or null. The declared type is never trusted for delivery. */
function sniffMime(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  for (const mime of Object.keys(TYPES)) if (TYPES[mime].magic(buf)) return mime;
  return null;
}

/** Returns the parsed URL when it passes every URL check, else null. */
function checkUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL) return null;
  let u;
  try { u = new URL(raw); } catch (_) { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  const h = u.hostname.toLowerCase();
  if (!(HOST_EXACT.includes(h) || HOST_SUFFIXES.some((s) => h.endsWith(s) && h.length > s.length))) return null;
  return u;
}

function _hostOf(raw) { try { return new URL(raw).hostname.slice(0, 80); } catch (_) { return 'invalid'; } }
const _hash16 = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

/** Production single-hop GET: no cookies, no auth, no redirects, streamed with a byte cap. */
function nodeHttpGet(url, opts) {
  const https = require('https');
  const maxBytes = (opts && opts.maxBytes) || MAX_BYTES;
  const timeoutMs = (opts && opts.timeoutMs) || TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { Accept: 'image/*', 'User-Agent': 'fleet-app' }, timeout: timeoutMs }, (res) => {
      const status = res.statusCode || 0;
      const headers = res.headers || {};
      if (status !== 200) { res.resume(); return resolve({ status, headers, body: Buffer.alloc(0) }); }
      const len = parseInt(headers['content-length'], 10);
      if (Number.isFinite(len) && len > maxBytes) { req.destroy(); return resolve({ status, headers, body: Buffer.alloc(0), tooLarge: true }); }
      const chunks = []; let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) { req.destroy(); resolve({ status, headers, body: Buffer.alloc(0), tooLarge: true }); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function createAvatars(deps) {
  const d = deps || {};
  const fs = d.fs || require('fs');
  const store = d.store || require('../store');
  const now = d.now || Date.now;
  const httpGet = d.httpGet || nodeHttpGet;
  const dir = d.dir || path.join(require('../config/paths').P.dataDir, 'avatars');
  let logger = d.logger;
  if (!logger) { try { logger = require('../utils/logger').createLogger('avatars'); } catch (_) { logger = null; } }
  if (!logger) logger = { warn() {}, info() {} };
  const getPhotoUrl = d.getPhotoUrl || _defaultPhotoUrl(store);
  const inflight = new Map();

  const _plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  function _index() {
    let idx = null;
    try { idx = store.load(INDEX_KEY, null); } catch (_) { idx = null; }
    if (!_plain(idx) || idx.version !== 1 || !_plain(idx.byId)) idx = { version: 1, byId: {} };
    return idx;
  }
  function _saveIndex(idx) {
    try {
      const ids = Object.keys(idx.byId);
      if (ids.length > INDEX_CAP) {
        const stamp = (id) => Math.max(0, ...Object.values(idx.byId[id]).map((e) => (e && (e.fetchedAt || e.failedAt)) || 0));
        ids.sort((a, b) => stamp(a) - stamp(b));
        for (const id of ids.slice(0, ids.length - INDEX_CAP)) {
          for (const e of Object.values(idx.byId[id])) _unlink(e && e.file);
          delete idx.byId[id];
        }
      }
      store.save(INDEX_KEY, idx);
    } catch (e) { logger.warn('[avatars] index save failed'); }
  }
  function _unlink(file) {
    if (typeof file !== 'string' || !/^[A-Z0-9]+-\d+-[0-9a-f]{16}\.(jpg|png|gif|webp)$/.test(file)) return;
    try { fs.unlinkSync(path.join(dir, file)); } catch (_) { /* already gone */ }
  }

  async function _download(startUrl) {
    let url = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = checkUrl(url);
      if (!u) return { reject: 'host', host: _hostOf(url) };
      const res = await httpGet(u.toString(), { timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
      if (!res) return { fail: 'no-response' };
      if (res.status >= 300 && res.status < 400 && res.headers && res.headers.location) {
        let next;
        try { next = new URL(res.headers.location, u).toString(); } catch (_) { return { fail: 'bad-redirect' }; }
        url = next;
        continue;
      }
      if (res.tooLarge) return { fail: 'too-large' };
      if (res.status !== 200) return { fail: 'status' };
      const body = res.body;
      if (!Buffer.isBuffer(body) || body.length === 0) return { fail: 'empty' };
      if (body.length > MAX_BYTES) return { fail: 'too-large' };
      const declared = String((res.headers && res.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(TYPES, declared)) return { fail: 'content-type' };
      if (!TYPES[declared].magic(body)) return { fail: 'magic' };
      return { bytes: body, mime: declared };
    }
    return { fail: 'redirects' };
  }

  function _fileFor(id, size, hash, ext) { return id + '-' + size + '-' + hash + '.' + ext; }

  async function _ensure(slackId, size) {
    const id = String(slackId).toUpperCase();
    const url = getPhotoUrl(slackId, size);
    if (!url) return null;
    if (!checkUrl(url)) {
      const host = _hostOf(url);
      logger.warn('[avatars] rejected host ' + host);
      const idx = _index();
      (idx.byId[id] = idx.byId[id] || {})[size] = { rejectedHost: host, url, failedAt: now(), failCount: 1 };
      _saveIndex(idx);
      return null;
    }
    const idx0 = _index();
    const cur = idx0.byId[id] && idx0.byId[id][size];
    if (cur && cur.url === url) {
      if (cur.file) {
        let ok = false;
        try { ok = fs.existsSync(path.join(dir, cur.file)); } catch (_) { ok = false; }
        if (ok) return cur;                       // unchanged URL, file present: no fetch
      } else if (cur.failedAt) {
        const wait = BACKOFF_MS[Math.min((cur.failCount || 1) - 1, BACKOFF_MS.length - 1)];
        if (now() - cur.failedAt < wait) return null;
      }
    }
    let got;
    try { got = await _download(url); } catch (_) { got = { fail: 'network' }; }
    const idx = _index();
    const slot = (idx.byId[id] = idx.byId[id] || {});
    if (!got || !got.bytes) {
      if (got && got.reject) {
        logger.warn('[avatars] redirect to rejected host ' + got.host);
        slot[size] = { rejectedHost: got.host, url, failedAt: now(), failCount: 1 };
      } else {
        const count = cur && cur.url === url ? (cur.failCount || 0) + 1 : 1;
        if (cur && cur.file && cur.url !== url) _unlink(cur.file);   // the old photo no longer matches the profile
        slot[size] = { url, failedAt: now(), failCount: count };
        logger.warn('[avatars] fetch failed (' + ((got && got.fail) || 'error') + ') host ' + _hostOf(url));
      }
      _saveIndex(idx);
      return null;
    }
    const hash = _hash16(got.bytes);
    const ext = TYPES[got.mime].ext;
    const file = _fileFor(id, size, hash, ext);
    const entry = { url, hash, file, bytes: got.bytes.length, fetchedAt: now() };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const full = path.join(dir, file);
      fs.writeFileSync(full + '.tmp', got.bytes);
      fs.renameSync(full + '.tmp', full);
      if (cur && cur.file && cur.file !== file) _unlink(cur.file);
      slot[size] = entry;
      _saveIndex(idx);
    } catch (e) {
      logger.warn('[avatars] disk write failed');
      return Object.assign({}, entry, { file: '', memory: got.bytes });   // usable for this call only, no index entry
    }
    return entry;
  }

  /** Cached or freshly fetched entry {url, hash, file, bytes, fetchedAt}, or null (initials). Never throws. */
  function ensureAvatar(slackId, size) {
    if (typeof slackId !== 'string' || !ID_RE.test(slackId) || !SIZES.includes(size)) return Promise.resolve(null);
    const key = slackId.toUpperCase() + ':' + size;
    if (inflight.has(key)) return inflight.get(key);
    const p = _ensure(slackId, size).catch(() => null).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  /** {hash, dataUrl} rebuilt from the cached bytes (size, hash and magic re-checked), or null. */
  function dataUrlFor(entry) {
    if (!entry) return null;
    let bytes = entry.memory || null;
    if (!bytes) {
      try { bytes = fs.readFileSync(path.join(dir, entry.file)); } catch (_) { return null; }
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_BYTES) return null;
    const mime = sniffMime(bytes);
    if (!mime) return null;
    const hash = _hash16(bytes);
    if (entry.hash && entry.hash !== hash) return null;
    return { hash, dataUrl: 'data:' + mime + ';base64,' + bytes.toString('base64') };
  }

  /**
   * getMany({ids, size, have}) -> {[id]: {hash, dataUrl} | null}. Ids whose `have` hash is current are left out;
   * null means "show initials". Up to 200 ids, fetched 4 at a time.
   */
  async function getMany(input) {
    const o = input || {};
    const ids = Array.isArray(o.ids) ? o.ids.filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, MAX_IDS) : [];
    const size = SIZES.includes(o.size) ? o.size : 72;
    const have = _plain(o.have) ? o.have : {};
    const out = {};
    let next = 0;
    async function worker() {
      while (next < ids.length) {
        const id = ids[next++];
        const entry = await ensureAvatar(id, size);
        const r = dataUrlFor(entry);
        if (!r) out[id] = null;
        else if (have[id] !== r.hash) out[id] = r;
      }
    }
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }

  return { ensureAvatar, dataUrlFor, getMany };
}

function _defaultPhotoUrl(store) {
  return (slackId, size) => {
    try {
      const key = String(slackId).trim().toLowerCase();
      const c = (store.load('contacts', []) || []).find((x) => x && x.slackId && String(x.slackId).trim().toLowerCase() === key);
      if (!c) return '';
      const p = c.photoUrls || {};
      return (size === 192 ? p.p192 : p.p72) || c.imageUrl || '';
    } catch (_) { return ''; }
  };
}

let _default = null;
/** The production instance (real https, real store, <dataDir>/avatars). Created on first use. */
function defaultService() {
  if (!_default) _default = createAvatars({});
  return _default;
}

module.exports = {
  createAvatars, defaultService, checkUrl, sniffMime, nodeHttpGet,
  MAX_BYTES, MAX_IDS, SIZES, INDEX_KEY, BACKOFF_MS, HOST_SUFFIXES, HOST_EXACT,
};
