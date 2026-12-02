'use strict';
/**
 * repair-timeline/schema.js — rt_* tables in the existing transactional.sqlite (design §6.1).
 * Same idempotent pattern as src/repair-intel/schema.js and src/autopilot/schema.js:
 * CREATE ... IF NOT EXISTS, an additive _migrate(), SCHEMA_VERSION in rt_meta, _resetForTests().
 * No existing table is altered. Only store.js calls ensureSchema().
 */

const engine = require('../store/sqlite_engine');

const SCHEMA_VERSION = 1;

const DDL = `
CREATE TABLE IF NOT EXISTS rt_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS rt_episode (
  episode_id   TEXT PRIMARY KEY,
  unit_id      TEXT NOT NULL,
  opened_at    INTEGER NOT NULL,
  opened_basis TEXT NOT NULL,
  closed_at    INTEGER,
  closed_basis TEXT,
  reopen_count INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_rt_episode_unit ON rt_episode(unit_id, opened_at);

CREATE TABLE IF NOT EXISTS rt_event (
  event_id      TEXT PRIMARY KEY,
  unit_id       TEXT NOT NULL,
  episode_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,
  at            INTEGER NOT NULL,
  at_precision  TEXT NOT NULL,
  sort_at       INTEGER NOT NULL,
  source        TEXT NOT NULL,
  source_ref    TEXT NOT NULL,
  verification  TEXT NOT NULL,
  owner         TEXT NOT NULL,
  actor_side    TEXT NOT NULL,
  headline      TEXT NOT NULL,
  context       TEXT NOT NULL DEFAULT '',
  context_method TEXT NOT NULL DEFAULT 'template',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  span_json     TEXT,
  prev_value    TEXT, new_value TEXT,
  conflict_json TEXT,
  hidden        INTEGER NOT NULL DEFAULT 0,
  user_headline TEXT, user_at INTEGER,
  template_v    INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_rt_event_ref ON rt_event(unit_id, source, source_ref);
CREATE INDEX IF NOT EXISTS ix_rt_event_list ON rt_event(unit_id, episode_id, hidden, sort_at DESC);

CREATE TABLE IF NOT EXISTS rt_unit_state (
  unit_id        TEXT PRIMARY KEY,
  rev            INTEGER NOT NULL DEFAULT 0,
  inputs_fp      TEXT,
  status_json    TEXT,
  situation_json TEXT,
  location_json  TEXT,
  notewatch_json TEXT,
  built_at       INTEGER, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rt_manual_meta (
  unit_id TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  mmdd TEXT NOT NULL,
  sig TEXT NOT NULL,
  at INTEGER NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (unit_id, episode_id, mmdd, sig)
);
CREATE INDEX IF NOT EXISTS ix_rt_manual_meta_unit ON rt_manual_meta(unit_id, created_at);

CREATE TABLE IF NOT EXISTS rt_geocode (
  cell TEXT PRIMARY KEY, city TEXT, state TEXT, at INTEGER NOT NULL
);
`;

// Columns added after v1 go here: { table: [[name, type], ...] }. Additive only.
const MIGRATED_COLUMNS_BY_TABLE = {
  // Unit repair journey (autopilot defects FIX-PLAN item 4): one journey per rt_episode.
  rt_unit_state: [['journey_json', 'TEXT']],
};

let _ensuredPath = null;

function _migrate() {
  for (const table of Object.keys(MIGRATED_COLUMNS_BY_TABLE)) {
    const cols = new Set(engine.prepare('PRAGMA table_info(' + table + ')').all().map((r) => r.name));
    for (const [name, type] of MIGRATED_COLUMNS_BY_TABLE[table]) {
      if (!cols.has(name)) engine.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
    }
  }
}

/** ensureSchema() -> true when the rt_* tables are ready, false when SQLite is unavailable or the DDL failed. */
function ensureSchema() {
  try {
    const p = engine._currentDbPath();
    if (_ensuredPath === p && engine.getDb()) return true;
    if (!engine.isAvailable()) return false;
    if (!engine.exec(DDL)) return false;
    _migrate();
    engine.prepare('INSERT INTO rt_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('schema_version', String(SCHEMA_VERSION));
    _ensuredPath = p;
    return true;
  } catch (_) {
    return false;
  }
}

function _resetForTests() { _ensuredPath = null; }

module.exports = { ensureSchema, SCHEMA_VERSION, DDL, MIGRATED_COLUMNS_BY_TABLE, _migrate, _resetForTests };
