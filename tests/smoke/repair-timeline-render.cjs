'use strict';
// tests/smoke/repair-timeline-render.cjs — headless Electron screenshot harness for the Unit Detail
// Repair Timeline (plan item 22). Modelled on tests/smoke/autopilot-view-render.cjs.
// Run (from the worktree root):
//   node_modules\electron\dist\electron.exe tests\smoke\repair-timeline-render.cjs --root=. --mode=after
//     --payloads=<task>\payloads.json --out=<task>\screens [--units=39582,39351,320170,321908]
// It never touches the Fleet app's data: userData is a fresh temp dir, every non-file:/data: request is
// cancelled, and the page gets the units' rows + repair-timeline payloads from payloads.json (built
// read-only from a temp COPY of the live data) through stubbed preload namespaces. The generated
// html + mjs live in a temp dir and load <root>/renderer/src/... by absolute file: URL, so the same
// harness renders a temporary worktree of the base commit (--mode=before: no rtGet, today's view).
// Captures per unit: default, Show more, details expanded, History toggle, legacy mode (after mode;
// before mode has only the default view). Writes report-<mode>.json and report.json (all modes run so
// far in --out); exit 1 on a console error, a page error or an infinite animation.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const { app, BrowserWindow, session } = require('electron');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-render-ud-'));
app.setPath('userData', userData);
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.slice(k.length + 3).replace(/^"|"$/g, '') : d; };
const ROOT = path.resolve(arg('root', '.'));
const MODE = arg('mode', 'after') === 'before' ? 'before' : 'after';
const PAYLOADS = path.resolve(arg('payloads', path.join(ROOT, 'payloads.json')));
const OUT = path.resolve(arg('out', path.join(os.tmpdir(), 'rt-render')));
const UNITS = arg('units', '39582,39351,320170,321908').split(',').filter(Boolean);
const W = parseInt(arg('width', '620'), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writePage(dir, data) {
  const ud = pathToFileURL(path.join(ROOT, 'renderer/src/js/views/unit-detail.js')).href;
  const css = (f) => pathToFileURL(path.join(ROOT, 'renderer/src/css', f)).href;
  fs.writeFileSync(path.join(dir, 'data.js'), 'window.__RT_DATA = ' + JSON.stringify(data) + ';\n');
  fs.writeFileSync(path.join(dir, 'page.html'), `<!doctype html>
<html lang="en" data-theme="default">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'self' 'unsafe-inline' file: data:; connect-src 'none'" />
<link rel="stylesheet" href="${css('nexus-theme.css')}" />
<link rel="stylesheet" href="${css('fleet.css')}" />
<style>
  html, body { margin: 0; background: var(--bg); color: var(--txt); font-family: 'Segoe UI', Inter, sans-serif; }
  #bar { padding: 8px 14px; font: 12px monospace; color: var(--txt2); border-bottom: 1px solid var(--bdr); background: var(--panel); }
  #root { width: ${W - 20}px; padding: 10px; box-sizing: border-box; background: var(--panel); }
  #root .dp-pane { display: block !important; }
</style>
</head>
<body>
<div id="bar"></div>
<div id="root"></div>
<script>
  (function () {
    const stub = new Proxy(function () {}, {
      get: (t, k) => (k === 'then' ? undefined : (k === Symbol.toPrimitive ? () => '' : stub)),
      apply: () => stub,
    });
    for (const k of ['ai', 'sp', 'auth', 'settings', 'aap', 'relay', 'dtna', 'slack', 'zoomMeet', 'aperia', 'autopilot', 'relayWrites', 'aapApi']) window[k] = stub;
    window.app = new Proxy({ platform: 'win32' }, { get: (t, k) => (k in t ? t[k] : stub) });
    window.__stub = stub;
    window.__rtErrors = [];
    window.addEventListener('error', (e) => window.__rtErrors.push(String(e.message || e)));
    window.addEventListener('unhandledrejection', (e) => window.__rtErrors.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  })();
</script>
<script src="./data.js"></script>
<script type="module">
  import * as UD from ${JSON.stringify(ud)};
  const D = window.__RT_DATA;
  const MODE = ${JSON.stringify(MODE)};
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = document.getElementById('root');
  let listeners = new Set();
  const ymd = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  function pageFor(u, o) {
    const off = (o && o.offset) || 0;
    if (o && o.episodeId) {
      const ep = (u.episodePayloads[o.episodeId] || {})['0'] || u.pages['0'];
      const all = Object.keys(u.pages).sort((a, b) => a - b).flatMap((k) => u.pages[k].events);
      const lim = (o && o.limit) || (off ? 20 : 5);
      return Object.assign({}, ep, { events: all.slice(off, off + lim).map((e) => Object.assign({}, e, { readOnly: true })) });
    }
    if (u.pages[String(off)]) return u.pages[String(off)];
    const all = Object.keys(u.pages).sort((a, b) => a - b).flatMap((k) => u.pages[k].events);
    const lim = (o && o.limit) || 5;
    return Object.assign({}, u.pages['0'], { events: all.slice(off, off + lim) });
  }
  function fleetFor(id, structured) {
    const u = D.units[id];
    const f = {
      onNotesUpdated(cb) { listeners.add(cb); return () => listeners.delete(cb); },
      addTimeline: async () => ({ ok: true }), hideTimeline: async () => ({ ok: true }), editTimeline: async () => ({ ok: true }),
      breakdownHistory: async () => ({ summary: '', breakdowns: ((u.episodes && u.episodes.episodes) || []).map((e) => ({
        downDate: ymd(e.openedAt), backDate: e.closedAt ? ymd(e.closedAt) : null, ongoing: !e.closedAt,
        days: Math.round(((e.closedAt || Date.now()) - e.openedAt) / 86400000), rootCause: (u.row && u.row.savedPrimaryComponent) || 'Repair', vendor: u.row && u.row.vendor })) }),
    };
    if (structured) {
      f.rtGet = async (_id, o) => pageFor(u, o);
      f.rtEpisodes = async () => u.episodes;
      f.rtNoteManual = async () => ({ ok: true });
      f.rtHideEvent = async () => ({ ok: true });
      f.rtEditEvent = async () => ({ ok: true });
    }
    return new Proxy(f, { get: (t, k) => (k in t ? t[k] : (/^rt[A-Z]/.test(String(k)) ? undefined : window.__stub)) });
  }
  window.__rt = {
    ready: true,
    async mount(id, state) {
      const u = D.units[id];
      const structured = MODE === 'after' && state !== 'legacy';
      window.fleet = fleetFor(id, structured);
      window.notes = { getUnit: async () => u.notesEntry || {} };
      document.getElementById('bar').textContent = MODE + ' \u00b7 ' + id + ' \u00b7 ' + state;
      if (state === 'history') {
        if (typeof UD.renderHistoryPane !== 'function') { root.innerHTML = '<div class="dp-empty">History toggle not in this build</div>'; return { skipped: true }; }
        root.innerHTML = UD.renderHistoryPane(u.row);
        UD._wireHistoryPane(u.row);
        await sleep(300);
        const t = document.querySelector('[data-bd-tl]');
        if (t) { t.click(); await sleep(400); }
        const rep = document.getElementById('dp-ri-report'); if (rep) rep.style.display = 'none';
        return { toggle: t ? t.textContent : null };
      }
      root.innerHTML = UD.renderRepairPane(u.row);
      await sleep(500);
      if (state === 'showmore') {
        const b = document.querySelector('.dp-rt-more:not([hidden])');
        if (b) { b.click(); await sleep(300); }
      }
      if (state === 'details') {
        const d = document.querySelector('.dp-rt-details-btn');
        if (d) { d.click(); await sleep(150); }
        const it = d && d.closest('.dp-tl3-item');
        if (it) it.classList.add('is-hover');
      }
      return {};
    },
    async rerender(id, n) {
      const u = D.units[id];
      window.fleet = fleetFor(id, MODE === 'after');
      listeners = new Set();
      window.fleet = fleetFor(id, MODE === 'after');
      for (let i = 0; i < n; i++) root.innerHTML = UD.renderRepairPane(u.row);
      await sleep(400);
      return listeners.size;
    },
  };
</script>
</body>
</html>
`);
  return path.join(dir, 'page.html');
}

const PROBE = `(() => {
  // Infinite animations inside the Repair Timeline / Reason-Status block fail the run; ones elsewhere in
  // the pane (existing work-duration bar, loading placeholders) are listed as pre-existing.
  const inf = [], pre = [];
  for (const el of document.querySelectorAll('#root *')) {
    const cs = getComputedStyle(el);
    if (cs.animationName && cs.animationName !== 'none' && /infinite/.test(cs.animationIterationCount)) {
      (el.closest('.dp-orcha-timeline, .dp-wo-cause-block, .dp-bd-timeline, .dp-hist-toggle') ? inf : pre).push(String(el.className || el.tagName));
    }
  }
  return { errors: window.__rtErrors || [], infinite: inf, preexistingInfinite: pre, events: document.querySelectorAll('#root .dp-rt-ev').length,
    legacyItems: document.querySelectorAll('#root .dp-orcha-timeline > .dp-tl3-item').length,
    animations: document.getAnimations ? document.getAnimations().length : null,
    reason: (document.querySelector('#root .dp-wo-reason, #root .dp-wo-cause') || {}).textContent || null,
    count: (document.querySelector('#root .dp-section-count') || {}).textContent || null,
    height: Math.ceil(document.getElementById('bar').offsetHeight + document.getElementById('root').getBoundingClientRect().height) + 4 };
})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const data = JSON.parse(fs.readFileSync(PAYLOADS, 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-render-page-'));
  const page = writePage(tmp, data);
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(file|data|devtools):/i.test(d.url) }));
  const win = new BrowserWindow({ width: W, height: 1200, show: false, paintWhenInitiallyHidden: true, backgroundColor: '#0d1117',
    useContentSize: true, enableLargerThanScreen: true,
    // Offscreen rendering lets the window be taller than the screen, so a whole pane fits in one PNG.
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: true } });
  win.webContents.setFrameRate(30);
  const consoleErrors = [];
  win.webContents.on('console-message', (e, level, message) => {
    const lv = e && typeof e.level === 'string' ? e.level : level;
    const msg = e && typeof e.message === 'string' ? e.message : message;
    if (lv === 'error' || lv === 3) consoleErrors.push(String(msg));
  });
  await win.loadFile(page);
  let ready = false;
  for (let i = 0; i < 100; i++) { if (await win.webContents.executeJavaScript('!!(window.__rt && window.__rt.ready)')) { ready = true; break; } await sleep(50); }
  if (!ready) throw new Error('page did not load: ' + JSON.stringify(await win.webContents.executeJavaScript('window.__rtErrors || []')) + ' ' + consoleErrors.join(' | '));
  const STATES = MODE === 'after' ? ['default', 'showmore', 'details', 'history', 'legacy'] : ['default'];
  const report = { mode: MODE, root: ROOT, userData, out: OUT, payloads: PAYLOADS, units: {}, consoleErrors, files: [] };
  let infinite = [];
  let pre = [];
  for (const id of UNITS) {
    if (!data.units[id]) { report.units[id] = { missing: true }; continue; }
    report.units[id] = {};
    for (const st of STATES) {
      const info = await win.webContents.executeJavaScript('window.__rt.mount(' + JSON.stringify(id) + ',' + JSON.stringify(st) + ')');
      const probe = await win.webContents.executeJavaScript(PROBE);
      infinite = infinite.concat(probe.infinite);
      pre = pre.concat(probe.preexistingInfinite);
      win.setContentSize(W, Math.min(Math.max(probe.height, 400), 8000));
      await sleep(400);
      win.webContents.invalidate();
      await sleep(400);
      const img = await win.webContents.capturePage();
      const file = path.join(OUT, MODE + '-' + id + '-' + st + '.png');
      fs.writeFileSync(file, img.toPNG());
      report.files.push(file);
      report.units[id][st] = Object.assign({}, probe, { info });
    }
    report.units[id].listenersAfter20Renders = await win.webContents.executeJavaScript('window.__rt.rerender(' + JSON.stringify(id) + ', 20)');
  }
  const pageErrors = Object.values(report.units).flatMap((u) => Object.values(u).flatMap((p) => (p && p.errors) || []));
  report.infinite = [...new Set(infinite)];
  report.preexistingInfinite = [...new Set(pre)];
  report.pass = !consoleErrors.length && !pageErrors.length && !report.infinite.length &&
    Object.values(report.units).every((u) => !u.missing && (u.listenersAfter20Renders === 1));
  fs.writeFileSync(path.join(OUT, 'report-' + MODE + '.json'), JSON.stringify(report, null, 2));
  // report.json: every mode run so far into this --out dir.
  const all = {};
  for (const m of ['before', 'after']) { try { all[m] = JSON.parse(fs.readFileSync(path.join(OUT, 'report-' + m + '.json'), 'utf8')); } catch (_) {} }
  const combined = { modes: all, pass: Object.values(all).every((r) => r.pass === true) };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(combined, null, 2));
  win.destroy();
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  return report.pass ? 0 : 1;
}

app.whenReady().then(main).then((code) => app.exit(code), (e) => {
  try { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, 'report-' + MODE + '.json'), JSON.stringify({ mode: MODE, pass: false, fatal: String(e && e.stack || e) }, null, 2)); } catch (_) {}
  app.exit(2);
});
