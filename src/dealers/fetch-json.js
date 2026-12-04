'use strict';
/**
 * dealers/fetch-json.js — fetchJson(url, {maxBytes, timeoutMs, hosts, httpGet})
 *
 * https only, host allow-list, at most 2 redirects (each re-validated), byte
 * cap enforced while streaming, content-type must contain "json". All failures
 * are returned as {ok:false, code}; nothing throws.
 *
 * httpGet(url, {timeoutMs, maxBytes, headers}) -> Promise<{status, headers, body}>
 * is injectable so tests never touch the network.
 */
const https = require('https');

const MAX_REDIRECTS = 2;

function defaultHttpGet(url, opts) {
  const o = opts || {};
  const maxBytes = o.maxBytes || 5 * 1024 * 1024;
  const timeoutMs = o.timeoutMs || 15000;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = https.request(url, { method: 'GET', headers: Object.assign({ Accept: 'application/json' }, o.headers || {}) }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) {
          const e = new Error('TOO_LARGE'); e.code = 'TOO_LARGE';
          req.destroy(); done(reject, e); return;
        }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, { status: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => done(reject, e));
    });
    req.setTimeout(timeoutMs, () => {
      const e = new Error('TIMEOUT'); e.code = 'TIMEOUT';
      req.destroy(); done(reject, e);
    });
    req.on('error', (e) => done(reject, e));
    req.end();
  });
}

function _checkUrl(url, hosts) {
  let u;
  try { u = new URL(url); } catch (_) { return null; }
  if (u.protocol !== 'https:') return null;
  if (!Array.isArray(hosts) || !hosts.includes(u.hostname)) return null;
  return u;
}

async function fetchJson(url, opts) {
  const o = opts || {};
  const maxBytes = o.maxBytes || 5 * 1024 * 1024;
  const timeoutMs = o.timeoutMs || 15000;
  const httpGet = o.httpGet || defaultHttpGet;
  let cur = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!_checkUrl(cur, o.hosts)) return { ok: false, code: hop === 0 ? 'BAD_URL' : 'BAD_REDIRECT' };
    let res;
    try {
      res = await httpGet(cur, { timeoutMs, maxBytes, headers: o.headers });
    } catch (e) {
      return { ok: false, code: (e && e.code === 'TOO_LARGE') ? 'TOO_LARGE' : (e && e.code === 'TIMEOUT') ? 'TIMEOUT' : 'NETWORK' };
    }
    const status = res && res.status;
    if (status >= 300 && status < 400) {
      const loc = res.headers && (res.headers.location || res.headers.Location);
      if (!loc) return { ok: false, code: 'BAD_REDIRECT' };
      try { cur = new URL(loc, cur).toString(); } catch (_) { return { ok: false, code: 'BAD_REDIRECT' }; }
      continue;
    }
    if (status !== 200) return { ok: false, code: 'HTTP_' + status };
    const ct = String((res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '');
    if (!/json/i.test(ct)) return { ok: false, code: 'BAD_CONTENT_TYPE' };
    const body = typeof res.body === 'string' ? res.body : String(res.body || '');
    if (Buffer.byteLength(body, 'utf8') > maxBytes) return { ok: false, code: 'TOO_LARGE' };
    try {
      return { ok: true, json: JSON.parse(body) };
    } catch (_) {
      return { ok: false, code: 'BAD_JSON' };
    }
  }
  return { ok: false, code: 'TOO_MANY_REDIRECTS' };
}

module.exports = { fetchJson, defaultHttpGet, MAX_REDIRECTS };
