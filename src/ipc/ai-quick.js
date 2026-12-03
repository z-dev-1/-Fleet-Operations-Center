'use strict';
// src/ipc/ai-quick.js — guarded Quick IPC. preload.js is also injected into AAP pages,
// so every handler checks the sender first. Renderer arguments are ignored and
// the handlers never throw to the renderer; a throwing _isAppSender fails closed.
const ID_RE = /^[\w:.-]{1,80}$/;
const NAME_RE = /^[\w:.-]{1,60}$/;
// Validate the renderer's query: anything outside the allowed shape is dropped (defaults apply).
function vlogQuery(q) {
  const o = (q && typeof q === 'object' && !Array.isArray(q)) ? q : {};
  const out = { limit: 50 };
  if (Number.isInteger(o.limit) && o.limit >= 1 && o.limit <= 100) out.limit = o.limit;
  if (typeof o.ref === 'string' && ID_RE.test(o.ref)) out.ref = o.ref;
  if (typeof o.source === 'string' && NAME_RE.test(o.source)) out.source = o.source;
  if (typeof o.kind === 'string' && NAME_RE.test(o.kind)) out.kind = o.kind;
  if (typeof o.sinceMs === 'number' && Number.isFinite(o.sinceMs) && o.sinceMs >= 0) out.sinceMs = o.sinceMs;
  return out;
}
function registerQuickIPC(handle, relay, sc) {
  const guard = (fn) => async (e) => {
    let isApp = false;
    try { isApp = !!sc._isAppSender(e); } catch (_) {}
    if (!isApp) return { ok: false, error: 'NOT_APP_UI' };
    try { return await fn(); } catch (err) { return { ok: false, error: (err && err.code) || 'error' }; }
  };
  // Read-only verify log (Quick verify mode). The only handler here that reads an argument: it is validated, and a
  // bad shape falls back to defaults. Never throws.
  const guardArgs = (fn) => async (e, q) => {
    let isApp = false;
    try { isApp = !!sc._isAppSender(e); } catch (_) {}
    if (!isApp) return { ok: false, error: 'NOT_APP_UI' };
    try { return await fn(q); } catch (err) { return { ok: false, error: (err && err.code) || 'error' }; }
  };
  handle('ai:verify-log', guardArgs((q) => relay.verifyLog(vlogQuery(q))));
  handle('ai:test-quick',    guard(() => relay.testQuick()));
  handle('ai:quick-connect', guard(() => relay.connectQuick()));
  handle('ai:quick-forget',  guard(() => relay.forgetQuick()));
  handle('ai:quick-status',  guard(() => relay.quickStatus()));
}
module.exports = { registerQuickIPC, vlogQuery };
