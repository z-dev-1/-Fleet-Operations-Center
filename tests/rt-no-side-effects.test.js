// tests/rt-no-side-effects.test.js — the timeline writes only rt_* rows (design §19; plan item 9).
// A build + IPC run leaves notesStore, fleetData.rows[].repairTimeline, timelineDigest, relayWritesPending
// and every ap_* table byte-identical; a static scan pins every SQL write in src/repair-timeline/** to rt_ tables.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import * as u39582 from './fixtures/repair-timeline/u39582.js';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import { freshDb, engine, seedAp, apSnapshot, paths } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const handlers = {};
{
  const resolved = require.resolve('electron');
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } } };
}
const store = require('../src/store');
const B = require('../src/repair-timeline/build');
const { registerRepairTimelineIPC } = require('../src/ipc/repair-timeline');
const ROOT = path.join(__dirname, '..');

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('nse'); });

function fileBytes() {
  const out = {};
  for (const f of fs.readdirSync(paths.P.dataDir)) {
    if (/\.json$/.test(f)) out[f] = fs.readFileSync(path.join(paths.P.dataDir, f), 'utf8');
  }
  return out;
}

describe('runtime', () => {
  it('builds and every IPC channel leave the JSON stores and the ap_* tables byte-identical', async () => {
    for (const fx of [u39582, u320170]) seedAp(fx);
    const ns = { [u39582.UNIT]: u39582.notesStore(), [u320170.UNIT]: Object.assign(u320170.notesStore(), { timelineDigest: { v: 1, text: 'digest' } }) };
    store.save('notesStore', ns);
    store.save('fleetData', { rows: [u39582.row(), u320170.row()] });
    store.save('relayWritesPending', { items: [{ id: 'x' }] });
    store.save('decisivCaseCache', { [u39582.decisivCase().estimateId]: u39582.decisivCase() });
    const files = fileBytes();
    const ap = apSnapshot();
    for (const fx of [u39582, u320170]) B.buildUnit(fx.row(), { now: fx.NOW, stores: { notesStore: store.load('notesStore', {}) } });
    for (const k of Object.keys(handlers)) delete handlers[k];
    registerRepairTimelineIPC({}, { now: () => u39582.NOW + 60e3, notify: () => {}, getCurrentUsername: () => 'tester' });
    const call = (ch, ...a) => handlers[ch]({}, ...a);
    const p = await call('repair-timeline:get', u39582.UNIT);
    await call('repair-timeline:episodes', u39582.UNIT);
    await call('repair-timeline:hide-event', u39582.UNIT, p.events[0].id);
    await call('repair-timeline:edit-event', u39582.UNIT, p.events[1].id, 'mine');
    await call('repair-timeline:note-manual', u39582.UNIT, '11/29 - typed');
    await call('repair-timeline:get', u320170.UNIT);
    const after = fileBytes();
    for (const f of Object.keys(files)) expect(after[f], f).toBe(files[f]);
    expect(Object.keys(after).sort()).toEqual(Object.keys(files).sort());
    expect(apSnapshot()).toBe(ap);
    expect(store.load('fleetData', {}).rows.map((r) => r.repairTimeline)).toEqual([u39582.row().repairTimeline, u320170.row().repairTimeline]);
  });
  it('a full cycle (note watch, builds, location, AI) leaves every JSON store and ap_* table byte-identical when no new note arrives', async () => {
    const cycle = require('../src/repair-timeline/cycle');
    cycle._resetForTests();
    for (const fx of [u39582, u320170]) seedAp(fx);
    store.save('notesStore', { [u39582.UNIT]: u39582.notesStore(), [u320170.UNIT]: u320170.notesStore() });
    store.save('fleetData', { rows: [u39582.row(), u320170.row()] });
    store.save('relayWritesPending', { items: [{ id: 'x' }] });
    store.save('decisivCaseCache', { [u39582.decisivCase().estimateId]: u39582.decisivCase() });
    const files = fileBytes();
    const ap = apSnapshot();
    const decisiv = { isWarm: () => false, getActivityLogsIfWarm: async () => { throw Object.assign(new Error('cold'), { code: 'DECISIV_NOT_WARM' }); } };
    const reason = async () => ({ ok: true, data: { situation: 'Repair continues.', notes: {} } });
    const quiet = { info() {}, warn() {}, debug() {} };
    const r = await cycle.run({ deps: {
      now: () => u39582.NOW, notify: () => {}, log: quiet,
      noteWatchDeps: { decisiv, log: quiet, runCanonicalPass: () => { throw new Error('no canonical pass expected'); } },
      locationDeps: { aperiaSession: { status: () => ({ state: 'signed-out' }) }, reverseGeocodeGps: async () => null, log: quiet },
      aiDeps: { reason, log: quiet },
    } });
    expect(r).toMatchObject({ ran: true, built: 2 });
    expect(r.ai.called).toBe(2);
    const after = fileBytes();
    for (const f of Object.keys(files)) expect(after[f], f).toBe(files[f]);
    expect(Object.keys(after).sort()).toEqual(Object.keys(files).sort());
    expect(apSnapshot()).toBe(ap);
  });
});

describe('static', () => {
  const files = fs.readdirSync(path.join(ROOT, 'src/repair-timeline')).filter((f) => f.endsWith('.js')).map((f) => 'src/repair-timeline/' + f)
    .concat(['src/ipc/repair-timeline.js']);
  it('every SQL write in src/repair-timeline/** (and the IPC module) names an rt_ table', () => {
    const WRITE_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DELETE\s+FROM|(?<!DO\s)UPDATE|ALTER\s+TABLE|DROP\s+TABLE)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
    let n = 0;
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      for (const m of src.matchAll(WRITE_RE)) {
        n += 1;
        if (/ALTER\s+TABLE/.test(m[0]) && m[1] === 'table') continue;   // schema._migrate: the table name comes from MIGRATED_COLUMNS_BY_TABLE (rt_ only)
        expect(m[1], f + ': ' + m[0]).toMatch(/^rt_/);
      }
    }
    expect(n).toBeGreaterThan(10);
    const sch = require('../src/repair-timeline/schema');
    for (const t of Object.keys(sch.MIGRATED_COLUMNS_BY_TABLE)) expect(t).toMatch(/^rt_/);
  });
  it('no JSON store write and no AI / network module in the timeline modules, except the design-assigned ones', () => {
    // Design §13 / §12 / §16: only note-watch.js saves fleetData (the note splice) and reads Decisiv
    // (warm windows only), only ai-summary.js calls reason(), only location.js reads Aperia.
    const ALLOW = {
      'src/repair-timeline/note-watch.js': { saves: ["save('fleetData'"], mods: ['scrapers/decisiv_api'] },
      'src/repair-timeline/ai-summary.js': { saves: [], mods: ['orcha/reason'] },
      'src/repair-timeline/location.js': { saves: [], mods: ['aperia/client'] },
    };
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      const allow = ALLOW[f] || { saves: [], mods: [] };
      for (const m of src.match(/\.(save|update|updateAsync|remove)\(\s*['"][^'"]*['"]/g) || []) {
        expect(allow.saves.some((a) => m.startsWith('.' + a)), f + ': ' + m).toBe(true);
      }
      for (const m of src.matchAll(/require\(['"][^'"]*(orcha\/reason|orcha\/relay|scrapers\/decisiv_api|aperia\/client|writes\/)[^'"]*['"]\)/g)) {
        expect(allow.mods, f + ': ' + m[0]).toContain(m[1]);
      }
    }
  });
  it('the guarded files are unchanged from the base commit', () => {
    const { execFileSync } = require('child_process');
    let out;
    try {
      out = execFileSync('git', ['diff', '--name-only', 'a9746b3', '--', 'src/store/index.js', 'src/ipc/notes.js', 'src/orcha/repair-history.js', 'src/orcha/timeline-text.js',
        'src/email-intel', 'src/scheduler', 'src/scrapers/emailBuilder.js', 'src/scrapers/email-summary.js', 'src/scrapers/carrier_briefing.js', 'src/orcha/timeline-digest.js',
        'tests/autopilot-no-write.test.js'], { cwd: ROOT, encoding: 'utf8' });
    } catch (e) {
      console.warn('git unavailable; skipping the base-commit diff check: ' + e.message);
      return;
    }
    expect(out.trim()).toBe('');
  });
});
