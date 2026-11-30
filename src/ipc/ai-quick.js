'use strict';
// src/ipc/ai-quick.js — guarded Quick IPC. preload.js is also injected into AAP pages,
// so every handler checks the sender first. Renderer arguments are ignored and
// the handlers never throw to the renderer; a throwing _isAppSender fails closed.
function registerQuickIPC(handle, relay, sc) {
  const guard = (fn) => async (e) => {
    let isApp = false;
    try { isApp = !!sc._isAppSender(e); } catch (_) {}
    if (!isApp) return { ok: false, error: 'NOT_APP_UI' };
    try { return await fn(); } catch (err) { return { ok: false, error: (err && err.code) || 'error' }; }
  };
  handle('ai:test-quick',    guard(() => relay.testQuick()));
  handle('ai:quick-connect', guard(() => relay.connectQuick()));
  handle('ai:quick-forget',  guard(() => relay.forgetQuick()));
  handle('ai:quick-status',  guard(() => relay.quickStatus()));
}
module.exports = { registerQuickIPC };
