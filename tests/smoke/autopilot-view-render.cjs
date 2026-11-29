'use strict';
// tests/smoke/autopilot-view-render.cjs — Electron screenshot harness for the Part C Autopilot view.
// Run (from the worktree root):
//   node_modules\electron\dist\electron.exe tests\smoke\autopilot-view-render.cjs --out=%TEMP%\ap-render-c [--themes=default,light,solar]
// It never touches the Fleet app's data: userData is a fresh temp dir, every non-file: request is
// cancelled, and the page uses synthetic fixture data with stubbed preload namespaces. For each theme it
// captures Needs You, Staged, Watching, Activity, the ⚙ drawer and the case drawer, then writes
// report.json (card counts, console errors, elements with an infinite animation). Exit 1 on a console
// error or an infinite animation.

const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, BrowserWindow, session } = require('electron');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-render-ud-'));
app.setPath('userData', userData);
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.slice(k.length + 3) : d; };
const OUT = path.resolve(arg('out', path.join(os.tmpdir(), 'ap-render-c')));
const THEMES = arg('themes', 'default,light,midnight,void,solar,arctic,ember').split(',').filter(Boolean);
const W = parseInt(arg('width', '1440'), 10);
const Hh = parseInt(arg('height', '1150'), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STATES = [
  ['needs-you', "document.querySelector('[data-tab=\"needs\"]').click()"],
  ['staged', "document.querySelector('[data-tab=\"staged\"]').click()"],
  ['watching', "document.querySelector('[data-tab=\"watching\"]').click()"],
  ['activity', "document.querySelector('[data-tab=\"activity\"]').click()"],
  ['settings', "document.querySelector('[data-tab=\"needs\"]').click(); document.querySelector('button[aria-label=\"Settings\"]').click()"],
  ['settings-rules', "document.querySelector('button[aria-label=\"Settings\"]').click(); document.querySelector('[data-drawer=\"settings\"]').scrollTop = 1000"],
  ['staged-dtna', "document.querySelector('[data-tab=\"staged\"]').click(); document.getElementById('view-autopilot').scrollTop = 760"],
  ['case-drawer', "document.querySelector('[data-drawer=\"settings\"]').style.display !== 'none' && document.querySelector('button[aria-label=\"Settings\"]').click(); document.querySelector('[data-case]').click()"],
];
const RESET = "(() => { const d = document.querySelector('.ap-drawer:not(.ap-settings)'); if (d && d.style.display !== 'none') { const b = [...d.querySelectorAll('button')].find((x) => x.textContent === 'Close'); if (b) b.click(); } const s = document.querySelector('[data-drawer=\"settings\"]'); if (s && s.style.display !== 'none') document.querySelector('button[aria-label=\"Settings\"]').click(); const r = document.getElementById('view-autopilot'); if (r) r.scrollTop = 0; })()";
const PROBE = `(() => {
  const root = document.getElementById('view-autopilot');
  const inf = [];
  for (const el of root ? root.querySelectorAll('*') : []) {
    const cs = getComputedStyle(el);
    if (cs.animationName && cs.animationName !== 'none' && /infinite/.test(cs.animationIterationCount)) inf.push(el.className || el.tagName);
  }
  const vis = (sel) => [...document.querySelectorAll(sel)].filter((n) => n.offsetParent !== null).length;
  return { errors: window.__apErrors || [], infinite: inf, cards: vis('.ap-card'), groups: vis('.ap-group'), activity: vis('.ap-arow'), tiles: vis('.ap-kpi') };
})()`;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  session.defaultSession.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(file|data|devtools):/i.test(d.url) }));
  const win = new BrowserWindow({ width: W, height: Hh, show: false, paintWhenInitiallyHidden: true, backgroundColor: '#0d1117',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } });
  const consoleErrors = [];
  win.webContents.on('console-message', (e, level, message) => {
    const lv = e && typeof e.level === 'string' ? e.level : level;
    const msg = e && typeof e.message === 'string' ? e.message : message;
    if (lv === 'error' || lv === 3) consoleErrors.push(String(msg));
  });
  await win.loadFile(path.join(__dirname, 'autopilot-view-render.html'));
  for (let i = 0; i < 100; i++) { if (await win.webContents.executeJavaScript('!!(window.__ap && window.__ap.ready)')) break; await sleep(50); }
  await sleep(400);
  const report = { userData, out: OUT, size: [W, Hh], themes: {}, consoleErrors, files: [] };
  let infinite = [];
  for (const theme of THEMES) {
    await win.webContents.executeJavaScript('document.documentElement.setAttribute("data-theme", ' + JSON.stringify(theme) + ')');
    report.themes[theme] = {};
    for (const [name, js] of STATES) {
      await win.webContents.executeJavaScript(RESET);
      await sleep(120);
      await win.webContents.executeJavaScript(js);
      await sleep(450);
      const probe = await win.webContents.executeJavaScript(PROBE);
      infinite = infinite.concat(probe.infinite);
      report.themes[theme][name] = probe;
      const img = await win.webContents.capturePage();
      const file = path.join(OUT, theme + '-' + name + '.png');
      fs.writeFileSync(file, img.toPNG());
      report.files.push(file);
    }
  }
  const pageErrors = Object.values(report.themes).flatMap((t) => Object.values(t).flatMap((p) => p.errors));
  report.infinite = [...new Set(infinite)];
  report.pass = !consoleErrors.length && !pageErrors.length && !report.infinite.length;
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  win.destroy();
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  return report.pass ? 0 : 1;
}

app.whenReady().then(main).then((code) => app.exit(code), (e) => {
  try { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ fatal: String(e && e.stack || e) }, null, 2)); } catch (_) {}
  app.exit(2);
});
