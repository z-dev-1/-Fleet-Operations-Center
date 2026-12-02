'use strict';
/**
 * ipc/asana.js - Asana IPC handlers
 * Auth, workspaces, projects, sections, tasks, task actions.
 * All calls go through the PAT-authenticated client.
 *
 * Stage 4 hardening (2026-06-28):
 *   - Issue #20: all 14 handlers migrated from bare ipcMain.handle to handle()
 *   - Issue #21: asana:link-unit validates unitId format (KEY_RE) and taskId length
 *   - Issue #22: asana:create-task / update-task require plain object, cap key count
 *   - Issue #23: asana:search-tasks caps query string at 256 chars
 *   - asana:add-comment caps comment text at 4096 chars
 */

const logger = require('../utils/logger')('ipc:asana');
const { handle, requireString, requireStringMax, requireObject, requireArrayMax } = require('./_safe');
const { ConfigError } = require('../utils/errors');

// ── Issue #21: key format validation (mirrors credentials.js pattern) ─────────
const KEY_RE    = /^[A-Za-z0-9._:@-]{1,64}$/;
const MAX_GID   = 32;   // Asana GIDs are numeric strings, 16-18 digits in practice
const MAX_QUERY = 256;
const MAX_COMMENT_LEN = 4096;
const MAX_TASK_KEYS   = 30;   // Issue #22: reasonable upper bound on task data object

function _validateGid(val, field) {
  requireString(val, field);
  if (val.length > MAX_GID) {
    throw new ConfigError(field + ' exceeds maximum length (' + MAX_GID + ')', field);
  }
}

function _validateUnitId(unitId) {
  requireString(unitId, 'unitId');
  if (!KEY_RE.test(unitId)) {
    throw new ConfigError(
      'unitId contains invalid characters (allowed: A-Z a-z 0-9 . _ : @ - , max 64)',
      'unitId'
    );
  }
}

function _validateTaskData(data, field) {
  requireObject(data, field);
  const keyCount = Object.keys(data).length;
  if (keyCount > MAX_TASK_KEYS) {
    throw new ConfigError(
      field + ' object too large (' + keyCount + ' keys, max ' + MAX_TASK_KEYS + ')',
      field
    );
  }
}

function registerAsanaIPC() {
  const asana = require('../asana/client');

  // ── Auth + config ──────────────────────────────────────────────────────────
  handle('asana:check-auth',      async () => asana.checkAuth());
  // Midway-SSO one-time interactive sign-in (opens a visible Asana login window).
  handle('asana:sign-in',         async () => require('../asana/session').signIn());
  handle('asana:get-config',      ()       => asana.loadConfig());
  handle('asana:save-config',     (_e, config) => {
    requireObject(config, 'config');
    return asana.saveConfig(config);
  });

  // ── Multi-user PAT manager ──────────────────────────────────────────────────
  // list-users returns metadata ONLY (never a PAT); setup-user takes alias+PAT
  // (PAT stored encrypted main-side) and auto-discovers the user's GIDs.
  const ALIAS_MAX = 64;
  const PAT_MAX    = 128;   // Asana PATs are ~40-80 chars
  handle('asana:list-users',  async () => asana.listUsers());
  handle('asana:setup-user',  async (_e, alias, pat) => {
    requireStringMax(alias, 'alias', ALIAS_MAX);
    requireStringMax(pat, 'pat', PAT_MAX);
    return asana.setupUser(alias, pat);
  });
  handle('asana:switch-user', async (_e, alias) => {
    requireStringMax(alias, 'alias', ALIAS_MAX);
    return asana.switchUser(alias);
  });
  handle('asana:remove-user', async (_e, alias) => {
    requireStringMax(alias, 'alias', ALIAS_MAX);
    return asana.removeUser(alias);
  });

  // ── Workflow helpers (active user) ──────────────────────────────────────────
  handle('asana:get-my-tasks',       async (_e, opts) => asana.getMyTasks(opts || {}));
  handle('asana:get-todays-tasks',   async () => asana.getTodaysTasks());
  handle('asana:complete-task',      async (_e, taskGid) => { _validateGid(taskGid, 'taskGid'); return asana.completeTask(taskGid); });
  handle('asana:reopen-task',        async (_e, taskGid) => { _validateGid(taskGid, 'taskGid'); return asana.reopenTask(taskGid); });
  handle('asana:create-my-task',     async (_e, name, opts) => {
    requireStringMax(name, 'name', 512);
    const o = (opts && typeof opts === 'object') ? opts : {};
    const out = {};
    if (o.dueOn != null) {
      if (typeof o.dueOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.dueOn)) throw new ConfigError('dueOn must be YYYY-MM-DD', 'dueOn');
      out.dueOn = o.dueOn;
    }
    if (o.notes != null) { requireStringMax(o.notes, 'notes', MAX_COMMENT_LEN); out.notes = o.notes; }
    return asana.createMyTask(name, out);
  });
  handle('asana:complete-daily',     async (_e, name, comment) => {
    requireStringMax(name, 'taskName', 256);
    if (comment != null) requireStringMax(comment, 'comment', MAX_COMMENT_LEN);
    return asana.completeDailyTask(name, comment);
  });
  handle('asana:batch-complete',     async (_e, names) => {
    requireArrayMax(names, 'taskNames', 50);
    return asana.batchCompleteDailies(names);
  });
  handle('asana:create-escalation',  async (_e, opts) => {
    requireObject(opts, 'opts');
    _validateGid(opts.projectGid, 'projectGid');
    return asana.createEscalation(opts);
  });
  handle('asana:daily-summary',      async () => asana.getDailySummary());

  // ── Attachments ─────────────────────────────────────────────────────────────
  handle('asana:get-attachments',    async (_e, taskGid) => { _validateGid(taskGid, 'taskGid'); return asana.getAttachments(taskGid); });
  handle('asana:upload-file',        async (_e, taskGid, filePath) => {
    _validateGid(taskGid, 'taskGid');
    requireStringMax(filePath, 'filePath', 1024);
    return asana.uploadFile(taskGid, filePath);
  });
  handle('asana:link-external',      async (_e, taskGid, url, name) => {
    _validateGid(taskGid, 'taskGid');
    requireStringMax(url, 'url', 2048);
    if (name != null) requireStringMax(name, 'name', 256);
    return asana.linkExternalFile(taskGid, url, name);
  });

  // ── User ───────────────────────────────────────────────────────────────────
  handle('asana:get-me',          async () => asana.getMe());

  // ── Workspaces & Projects ──────────────────────────────────────────────────
  handle('asana:get-workspaces',  async () => asana.getWorkspaces());
  handle('asana:get-projects',    async (_e, wsGid, opts) => {
    _validateGid(wsGid, 'wsGid');
    return asana.getProjects(wsGid, opts);
  });
  handle('asana:get-sections',    async (_e, projGid) => {
    _validateGid(projGid, 'projGid');
    return asana.getSections(projGid);
  });

  // ── Tasks ──────────────────────────────────────────────────────────────────
  handle('asana:get-tasks',       async (_e, projGid, opts) => {
    _validateGid(projGid, 'projGid');
    return asana.getTasks(projGid, opts);
  });
  handle('asana:get-task',        async (_e, taskGid) => {
    _validateGid(taskGid, 'taskGid');
    return asana.getTask(taskGid);
  });
  handle('asana:get-task-stories', async (_e, taskGid) => {
    _validateGid(taskGid, 'taskGid');
    return asana.getTaskStories(taskGid);
  });

  // Issue #23: query string length cap
  handle('asana:search-tasks',    async (_e, wsGid, q) => {
    _validateGid(wsGid, 'wsGid');
    requireStringMax(q, 'query', MAX_QUERY);
    return asana.searchTasks(wsGid, q);
  });

  // Issue #22: task data object validation
  handle('asana:create-task',     async (_e, projGid, data) => {
    _validateGid(projGid, 'projGid');
    _validateTaskData(data, 'data');
    return asana.createTask(projGid, data);
  });
  handle('asana:update-task',     async (_e, taskGid, updates) => {
    _validateGid(taskGid, 'taskGid');
    _validateTaskData(updates, 'updates');
    return asana.updateTask(taskGid, updates);
  });

  // Comment length cap
  handle('asana:add-comment',     async (_e, taskGid, text) => {
    _validateGid(taskGid, 'taskGid');
    requireStringMax(text, 'text', MAX_COMMENT_LEN);
    return asana.addComment(taskGid, text);
  });

  handle('asana:move-task',       async (_e, taskGid, sectGid) => {
    _validateGid(taskGid, 'taskGid');
    _validateGid(sectGid, 'sectGid');
    return asana.moveTaskToSection(taskGid, sectGid);
  });

  // Issue #21: unitId format + taskId length validated before notesStore write
  handle('asana:link-unit', (_e, unitId, taskId) => {
    _validateUnitId(unitId);
    requireStringMax(taskId, 'taskId', MAX_GID);
    const store = require('../store');
    const notes = store.load('notesStore', {});
    const unit  = notes[unitId] || {};
    unit.asanaTaskId   = taskId;
    unit.asanaLinkedAt = new Date().toISOString();
    notes[unitId] = unit;
    store.save('notesStore', notes);
    logger.info('Unit linked to Asana task:', unitId, '->', taskId);
    return { ok: true, unitId, taskId };
  });

  _registerAsanaExtras();
  logger.info('Asana IPC handlers registered');
}

// ── Asana tab extras: open Asana in-app + SOS/EOS email export ───────────────
// Read-only with respect to Asana and to SOS/EOS: nothing is sent, the
// scheduler and email builder are untouched, the Asana API client is unused.
const _builtEmails = new Map();     // id -> built message (latest 10)
let _asanaAppWin = null;

function _rememberEmail(msg) {
  const id = require('crypto').randomBytes(8).toString('hex');
  _builtEmails.set(id, msg);
  while (_builtEmails.size > 10) _builtEmails.delete(_builtEmails.keys().next().value);
  return id;
}
function _emailById(id) {
  requireStringMax(id, 'id', 32);
  const msg = _builtEmails.get(id);
  if (!msg) throw new ConfigError('That email preview has expired; build it again', 'id');
  return msg;
}
function _writeTempEml(msg) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const ex = require('../asana/email-export');
  const dir = path.join(os.tmpdir(), 'fleet-asana-email');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ex.safeFileName(msg.subject));
  fs.writeFileSync(file, ex.toEml(msg), 'utf8');
  return file;
}

async function _openAsanaInApp(url) {
  const { BrowserWindow } = require('electron');
  const target = (typeof url === 'string' && /^https:\/\/app\.asana\.com\//.test(url)) ? url : 'https://app.asana.com/0/my-tasks';
  if (_asanaAppWin && !_asanaAppWin.isDestroyed()) {
    if (_asanaAppWin.isMinimized()) _asanaAppWin.restore();
    _asanaAppWin.show();
    _asanaAppWin.focus();
    if (url) _asanaAppWin.loadURL(target);
    return { ok: true };
  }
  const win = new BrowserWindow({
    width: 1320, height: 900, show: false, title: 'Asana',
    autoHideMenuBar: true, backgroundColor: '#ffffff',
    icon: require('../config/app-icon').getAppIconPath(),
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: 'persist:asana' },
  });
  _asanaAppWin = win;
  win.on('closed', () => { if (_asanaAppWin === win) _asanaAppWin = null; });
  // Same Midway seed as the Asana session: disk cookies + fresh posture-token AEA,
  // so an expired Asana login re-runs SSO without the "AEA extension" wall.
  try {
    const auth = require('../scrapers/auth');
    try { await auth.injectCookies(win.webContents.session); } catch (_) {}
    try { await auth.injectAeaFromPostureToken(win.webContents.session); } catch (_) {}
  } catch (_) {}
  // Links to other sites open in the OS browser, not inside this window.
  win.webContents.setWindowOpenHandler(({ url: u }) => {
    if (/^https:\/\/([a-z0-9-]+\.)*asana\.com\//i.test(u)) return { action: 'allow' };
    try { require('electron').shell.openExternal(u); } catch (_) {}
    return { action: 'deny' };
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(target);
  return { ok: true };
}

function _registerAsanaExtras() {
  const { ipcMain, clipboard, dialog, nativeImage, BrowserWindow } = require('electron');
  const ex = () => require('../asana/email-export');

  handle('asana:open-in-app', async (_e, url) => {
    if (url != null) requireStringMax(url, 'url', 2048);
    return _openAsanaInApp(url || null);
  });

  handle('asana:email-scopes', () => ({ scopes: ex().listScopes(), defaultSeries: ex().defaultSeries() }));

  handle('asana:email-build', (_e, opts) => {
    requireObject(opts, 'opts');
    requireStringMax(opts.operator, 'operator', 64);
    if (opts.domicile != null) requireStringMax(opts.domicile, 'domicile', 64);
    if (opts.series !== 'SOS' && opts.series !== 'EOS') throw new ConfigError('series must be SOS or EOS', 'series');
    const built = ex().build({ operator: opts.operator, domicile: opts.domicile || 'ALL', series: opts.series });
    const scope = ex().listScopes().find((s) => s.operator === opts.operator && s.domicile === (opts.domicile || 'ALL')) || {};
    const msg = Object.assign(built, { to: scope.to || [], cc: scope.cc || [] });
    const id = _rememberEmail(msg);
    return { ok: true, id, subject: msg.subject, html: msg.html, headerHtml: ex().outlookHeaderHtml(msg), to: msg.to, cc: msg.cc, builtAt: msg.builtAt };
  });

  handle('asana:email-copy', (_e, id, mode) => {
    const msg = _emailById(id);
    const text = ex().outlookHeaderText(msg) + '\n\n' + msg.text;
    if (mode === 'text') clipboard.writeText(text);
    else clipboard.write({ html: ex().outlookHeaderHtml(msg) + msg.html, text });
    return { ok: true };
  });

  handle('asana:email-save', async (e, id) => {
    const msg = _emailById(id);
    const owner = BrowserWindow.fromWebContents(e.sender) || undefined;
    const r = await dialog.showSaveDialog(owner, {
      title: 'Save email (.eml)', defaultPath: ex().safeFileName(msg.subject),
      filters: [{ name: 'Email message', extensions: ['eml'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    require('fs').writeFileSync(r.filePath, ex().toEml(msg), 'utf8');
    return { ok: true, path: r.filePath };
  });

  // ── Embedded Asana (WebContentsView over the Asana tab's stage) ──────────
  const embed = () => require('../asana/embed');
  const _num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100000;
  handle('asana:embed-bounds', async (e, rect) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (rect == null) return embed().setBounds(win, null);
    requireObject(rect, 'rect');
    if (![rect.x, rect.y, rect.width, rect.height].every(_num)) throw new ConfigError('rect must be 4 non-negative numbers', 'rect');
    return embed().setBounds(win, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  });
  handle('asana:embed-nav', (_e, action) => {
    requireStringMax(action, 'action', 2048);
    return embed().nav(action);
  });

  // ── SOS/EOS emails as Outlook-style images ───────────────────────────────
  const _fromAddr = () => {
    try { return require('os').userInfo().username.toLowerCase() + '@amazon.com'; } catch (_) { return ''; }
  };
  handle('asana:email-render', async (_e, opts) => {
    requireObject(opts, 'opts');
    requireStringMax(opts.operator, 'operator', 64);
    if (opts.domicile != null) requireStringMax(opts.domicile, 'domicile', 64);
    if (opts.series !== 'SOS' && opts.series !== 'EOS') throw new ConfigError('series must be SOS or EOS', 'series');
    const domicile = opts.domicile || 'ALL';
    const built = ex().build({ operator: opts.operator, domicile, series: opts.series });
    const scope = ex().listScopes().find((s) => s.operator === opts.operator && s.domicile === domicile) || {};
    const msg = Object.assign(built, { to: scope.to || [], cc: scope.cc || [] });
    const img = await require('../asana/email-image').renderPng(msg, { from: _fromAddr() });
    msg.pngPath = img.pngPath;
    const id = _rememberEmail(msg);
    return { ok: true, id, subject: msg.subject, thumb: img.thumbDataUrl, width: img.width, height: img.height, truncated: img.truncated, builtAt: msg.builtAt };
  });
  handle('asana:email-image', (_e, id) => {
    const msg = _emailById(id);
    if (!msg.pngPath) throw new ConfigError('No image for that email; build it again', 'id');
    return { ok: true, dataUrl: nativeImage.createFromPath(msg.pngPath).toDataURL(), subject: msg.subject };
  });
  handle('asana:email-copy-image', (_e, id) => {
    const msg = _emailById(id);
    if (!msg.pngPath) throw new ConfigError('No image for that email; build it again', 'id');
    clipboard.writeImage(nativeImage.createFromPath(msg.pngPath));
    return { ok: true };
  });

  // Native file drag: the renderer cancels its own dragstart and asks main to
  // start an OS drag of the email as a PNG (default) or .eml, which Asana
  // accepts as an attachment drop.
  ipcMain.on('asana:email-drag', (e, id, kind) => {
    try {
      const msg = _emailById(id);
      let file;
      if (kind !== 'eml' && msg.pngPath) {
        const fs = require('fs');
        const path = require('path');
        file = path.join(path.dirname(msg.pngPath), ex().safeFileName(msg.subject).replace(/\.eml$/, '.png'));
        fs.copyFileSync(msg.pngPath, file);
      } else {
        file = _writeTempEml(msg);
      }
      let icon = nativeImage.createFromPath(require('../config/app-icon').getAppIconPath());
      if (icon.isEmpty()) icon = nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=');
      else icon = icon.resize({ width: 32, height: 32 });
      e.sender.startDrag({ file, icon });
    } catch (err) {
      logger.warn('[asana] email drag failed: ' + err.message);
    }
  });
}

module.exports = { registerAsanaIPC };
