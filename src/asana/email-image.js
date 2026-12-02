'use strict';
/**
 * asana/email-image.js -- render a built SOS/EOS email (asana/email-export.build)
 * as a PNG that looks like the message open in Outlook's reading pane: subject,
 * sender avatar, From / To / Cc, date, then the email body.
 *
 * Rendered in an OFFSCREEN BrowserWindow (no flash, no network: the page is a
 * local temp file, JavaScript only used for measuring) and captured with
 * capturePage. Read-only: nothing is sent.
 *
 *   renderPng(msg, { from }) -> { pngPath, thumbDataUrl, width, height }
 */
const logger = require('../utils/logger')('asana:email-image');

const ZOOM = 1.5;            // render at 1.5x for crisp text when pasted into Asana
const CSS_WIDTH = 880;       // reading-pane width in CSS px
const MAX_CSS_HEIGHT = 4600; // capture limit (x1.5 ~= 6900 px)
const MAX_CSS_WIDTH = 1500;  // widest the capture window may grow to fit the email

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let _chain = Promise.resolve();   // one render at a time

function _esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }

function _initials(from) {
  const name = String(from || '').split('@')[0].replace(/[^A-Za-z. _-]/g, ' ').trim();
  const parts = name.split(/[ ._-]+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : name.slice(0, 2);
  return (s || '?').toUpperCase();
}

function _outlookDate(iso) {
  const d = iso ? new Date(iso) : new Date();
  const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
  return wd + ' ' + (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear() + ' '
    + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/** Full HTML page: Outlook reading-pane header + the email's own styles and body. */
function outlookPageHtml(msg, opts) {
  const o = opts || {};
  const html = String(msg.html || '');
  const styles = (html.match(/<style[\s\S]*?<\/style>/gi) || []).join('\n');
  const bodyM = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  const body = bodyM ? bodyM[1] : html.replace(/<\/?(html|head)[^>]*>/gi, '').replace(/<title[\s\S]*?<\/title>/gi, '');
  const from = o.from || '';
  const line = (k, v) => (v && v.length ? `<div class="ol-rcpt"><span>${k}:</span> ${_esc(v.join('; '))}</div>` : '');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:">
<style>
  html, body { margin: 0; padding: 0; background: #fff; }
  .ol-wrap { width: 100%; min-width: ${CSS_WIDTH}px; box-sizing: border-box; padding: 18px 22px 22px; font-family: 'Segoe UI', 'Segoe UI Web', Calibri, Arial, sans-serif; color: #242424; }
  .ol-subject { font-size: 20px; font-weight: 600; line-height: 1.3; margin: 0 0 14px; word-break: break-word; }
  .ol-meta { display: flex; align-items: flex-start; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid #e1e1e1; margin-bottom: 14px; }
  .ol-avatar { width: 40px; height: 40px; border-radius: 50%; background: #0f6cbd; color: #fff; font-size: 15px; font-weight: 600;
    display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .ol-who { flex: 1; min-width: 0; }
  .ol-from { font-size: 14px; font-weight: 600; }
  .ol-rcpt { font-size: 12px; color: #616161; margin-top: 2px; word-break: break-word; }
  .ol-rcpt span { color: #424242; }
  .ol-date { font-size: 12px; color: #616161; white-space: nowrap; }
  .ol-body { font-size: 14px; }
</style>
${styles}
</head><body><div class="ol-wrap">
  <div class="ol-subject">${_esc(msg.subject)}</div>
  <div class="ol-meta">
    <div class="ol-avatar">${_esc(_initials(from))}</div>
    <div class="ol-who">
      <div class="ol-from">${_esc(from || 'Fleet Operations')}</div>
      ${line('To', msg.to)}${line('Cc', msg.cc)}
    </div>
    <div class="ol-date">${_esc(_outlookDate(msg.builtAt))}</div>
  </div>
  <div class="ol-body">${body}</div>
</div></body></html>`;
}

async function _render(msg, opts) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const crypto = require('crypto');
  const { BrowserWindow } = require('electron');
  const dir = path.join(os.tmpdir(), 'fleet-asana-email');
  fs.mkdirSync(dir, { recursive: true });
  const tag = crypto.randomBytes(6).toString('hex');
  const pageFile = path.join(dir, 'page-' + tag + '.html');
  fs.writeFileSync(pageFile, outlookPageHtml(msg, opts), 'utf8');
  // Same recipe the app's other hidden scrapers use (Decisiv / DTNA / Aperia): a real-sized window parked
  // far off-screen that paints while hidden. (offscreen:true failed with Chromium's UnknownVizError.)
  const win = new BrowserWindow({
    show: false, skipTaskbar: true, x: -4000, y: -4000, paintWhenInitiallyHidden: true,
    width: Math.round(CSS_WIDTH * ZOOM), height: 1200, useContentSize: true,
    webPreferences: { zoomFactor: ZOOM, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  // Links in the email must never navigate this capture window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  try {
    // A fresh window's first file:// load can fail with ERR_FAILED; loading about:blank first avoids it.
    try { await win.loadURL('about:blank'); } catch (_) {}
    await win.loadFile(pageFile);
    await sleep(350);
    // The report is wider than the reading-pane frame: measure its real width and grow the window to fit
    // so nothing on the right is clipped, then measure the height at that width.
    const cssW = Math.min(Math.max(await win.webContents.executeJavaScript('Math.ceil(document.documentElement.scrollWidth)') || CSS_WIDTH, CSS_WIDTH), MAX_CSS_WIDTH);
    win.setContentSize(Math.round(cssW * ZOOM), 1200);
    await sleep(350);
    const cssH = await win.webContents.executeJavaScript('Math.ceil(document.documentElement.scrollHeight)');
    const h = Math.round(Math.min(Math.max(cssH || 600, 200), MAX_CSS_HEIGHT) * ZOOM);
    win.setContentSize(Math.round(cssW * ZOOM), h);
    await sleep(450);
    const img = await win.webContents.capturePage();
    if (!img || img.isEmpty()) throw new Error('capture was empty');
    const size = img.getSize();
    const pngPath = path.join(dir, 'email-' + tag + '.png');
    fs.writeFileSync(pngPath, img.toPNG());
    const thumb = img.resize({ width: 340, quality: 'best' });
    return { pngPath, thumbDataUrl: thumb.toDataURL(), width: size.width, height: size.height, truncated: (cssH || 0) > MAX_CSS_HEIGHT };
  } finally {
    try { win.destroy(); } catch (_) {}
    try { fs.unlinkSync(pageFile); } catch (_) {}
  }
}

async function _renderWithRetry(msg, opts) {
  try {
    return await _render(msg, opts);
  } catch (e) {
    logger.warn('[asana:email-image] render failed, retrying once: ' + e.message);
    await sleep(600);
    return _render(msg, opts);
  }
}

/** renderPng(msg, { from }) -- serialized so captures never overlap. */
function renderPng(msg, opts) {
  const run = _chain.then(() => _renderWithRetry(msg, opts));
  _chain = run.catch((e) => { logger.warn('[asana:email-image] render failed: ' + e.message); });
  return run;
}

module.exports = { renderPng, outlookPageHtml };
