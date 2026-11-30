// tests/helpers/rt-env.js — shared temp-SQLite setup for the repair-timeline (rt-*) tests.
// Same pattern as tests/autopilot-case-store.test.js: setDataDir(tmp) + sqlite_engine.close() +
// schema._resetForTests(). The read-only ap_* rows of a fixture are seeded through the real
// Autopilot schema so the timeline reads them exactly as it does in the app.
import os from 'os';
import path from 'path';
import fs from 'fs';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

export const paths = require('../../src/config/paths');
export const engine = require('../../src/store/sqlite_engine');
export const rtSchema = require('../../src/repair-timeline/schema');
export const rtStore = require('../../src/repair-timeline/store');
export const apSchema = require('../../src/autopilot/schema');

export function freshDb(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-' + (label || 't') + '-'));
  paths.setDataDir(dir);
  engine.close();
  rtSchema._resetForTests();
  rtStore._resetForTests();
  apSchema._resetForTests();
  return dir;
}

function _insert(table, obj) {
  const cols = new Set(engine.prepare('PRAGMA table_info(' + table + ')').all().map((r) => r.name));
  const keys = Object.keys(obj).filter((k) => cols.has(k));
  engine.prepare('INSERT INTO ' + table + ' (' + keys.join(',') + ') VALUES (' + keys.map(() => '?').join(',') + ')')
    .run(...keys.map((k) => obj[k]));
}

/** seedAp(fx) -> writes the fixture's ap_case / ap_fu_ledger / ap_fu_commitment rows. */
export function seedAp(fx, opts) {
  const o = opts || {};
  apSchema.ensureSchema();
  const base = { domicile: 'x', issue_key: 'k', state_changed_at: 1, opened_by: 'oos_rule', reasons_json: '[]', schema_version: 2, priority: 0, attempts: 0 };
  if (!o.noCase) for (const c of fx.apCase()) _insert('ap_case', Object.assign({}, base, c));
  if (!o.noLedger) for (const l of fx.ledger()) _insert('ap_fu_ledger', l);
  if (!o.noCommitments) for (const c of fx.commitments()) _insert('ap_fu_commitment', c);
}

export function insertLedger(row) { _insert('ap_fu_ledger', row); }

/** ctxFor(fx, now, extra) -> a buildUnit ctx over the fixture's stores. */
export function ctxFor(fx, now, extra) {
  const dc = fx.decisivCase();
  const cache = {};
  if (dc) cache[dc.estimateId] = dc;
  const e = Object.assign({}, extra || {});
  const stores = Object.assign({ notesStore: { [fx.UNIT]: fx.notesStore() }, decisivCaseCache: cache }, e.stores || {});
  delete e.stores;
  return Object.assign({ now, stores }, e);
}

/** apSnapshot() -> JSON of every ap_* table (row order by rowid). */
export function apSnapshot() {
  const names = engine.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ap\\_%' ESCAPE '\\' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const n of names) out[n] = engine.prepare('SELECT * FROM ' + n + ' ORDER BY rowid').all();
  return JSON.stringify(out);
}
