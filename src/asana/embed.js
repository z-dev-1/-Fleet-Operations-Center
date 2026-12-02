'use strict';
/**
 * asana/embed.js -- Asana embedded inside the Fleet main window (Asana tab).
 *
 * A WebContentsView on the persist:asana partition (the same Asana sign-in the
 * rest of the app uses) is attached to the main window and positioned over the
 * Asana tab's stage rectangle, which the renderer reports. null bounds hide it
 * (another tab is showing, or a drawer/lightbox is open over it).
 *
 * Same pattern as src/zoom-meet/view.js. Does not touch src/asana/session.js
 * or the Asana API client.
 */
const logger = require('../utils/logger')('asana:embed');

const PARTITION = 'persist:asana';
const HOME_URL = 'https://app.asana.com/0/my-tasks';
const ASANA_RE = /^https:\/\/([a-z0-9-]+\.)*asana\.com(\/|$)/i;

let _view = null;
let _parent = null;
let _seeded = false;

const _alive = (w) => !!(w && !(typeof w.isDestroyed === 'function' && w.isDestroyed()));

async function _seed(ses) {
  if (_seeded) return;
  _seeded = true;
  // Disk Midway cookies + a fresh posture-token AEA, so an expired Asana login
  // can redo the Amazon SSO inside the view without the "AEA extension" wall.
  try {
    const auth = require('../scrapers/auth');
    try { await auth.injectCookies(ses); } catch (_) {}
    try { await auth.injectAeaFromPostureToken(ses); } catch (_) {}
  } catch (_) {}
}

function _ensureView() {
  if (_view) return _view;
  const { WebContentsView, shell } = require('electron');
  _view = new WebContentsView({
    webPreferences: { partition: PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  const wc = _view.webContents;
  // Asana pop-ups (e.g. "open in new tab") stay in the embed; other sites go to the OS browser.
  wc.setWindowOpenHandler(({ url }) => {
    if (ASANA_RE.test(url)) { wc.loadURL(url).catch(() => {}); return { action: 'deny' }; }
    if (/^https?:/i.test(url)) { try { shell.openExternal(url); } catch (_) {} }
    return { action: 'deny' };
  });
  wc.on('render-process-gone', (_e, d) => {
    logger.warn('[asana:embed] view crashed: ' + ((d && d.reason) || 'unknown'));
    dispose();
  });
  _view.setVisible(false);
  return _view;
}

function _attach(win) {
  if (!_view || !_alive(win)) return false;
  if (_parent === win) return true;
  if (_alive(_parent)) { try { _parent.contentView.removeChildView(_view); } catch (_) {} }
  win.contentView.addChildView(_view);
  _parent = win;
  win.once('closed', () => { if (_parent === win) { _parent = null; _view = null; _seeded = false; } });
  return true;
}

/** setBounds(win, rect|null): rect in CSS px of the main window; null hides the view. */
async function setBounds(win, rect) {
  if (!rect) {
    if (_view) _view.setVisible(false);
    return { ok: true, visible: false };
  }
  if (!_alive(win)) return { ok: false, error: 'no window' };
  const first = !_view;
  _ensureView();
  _attach(win);
  if (first) {
    await _seed(_view.webContents.session);
    _view.webContents.loadURL(HOME_URL).catch((e) => logger.warn('[asana:embed] load failed: ' + e.message));
  }
  let z = 1;
  try { z = win.webContents.getZoomFactor() || 1; } catch (_) {}
  _view.setBounds({
    x: Math.max(0, Math.round(rect.x * z)), y: Math.max(0, Math.round(rect.y * z)),
    width: Math.max(1, Math.round(rect.width * z)), height: Math.max(1, Math.round(rect.height * z)),
  });
  _view.setVisible(true);
  return { ok: true, visible: true };
}

/** nav(action): 'home' | 'back' | 'forward' | 'reload' | an https://app.asana.com/... URL */
function nav(action) {
  if (!_view) return { ok: false, error: 'Asana is not open yet' };
  const wc = _view.webContents;
  const h = wc.navigationHistory;
  if (action === 'home') wc.loadURL(HOME_URL).catch(() => {});
  else if (action === 'back') { if (h ? h.canGoBack() : wc.canGoBack()) (h ? h.goBack() : wc.goBack()); }
  else if (action === 'forward') { if (h ? h.canGoForward() : wc.canGoForward()) (h ? h.goForward() : wc.goForward()); }
  else if (action === 'reload') wc.reload();
  else if (typeof action === 'string' && ASANA_RE.test(action)) wc.loadURL(action).catch(() => {});
  else return { ok: false, error: 'unknown action' };
  return { ok: true };
}

function dispose() {
  try { if (_view && _alive(_parent)) _parent.contentView.removeChildView(_view); } catch (_) {}
  try { if (_view) _view.webContents.close(); } catch (_) {}
  _view = null;
  _parent = null;
  _seeded = false;
}

module.exports = { setBounds, nav, dispose, HOME_URL, PARTITION };
