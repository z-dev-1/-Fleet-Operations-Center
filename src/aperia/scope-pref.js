'use strict';
/**
 * src/aperia/scope-pref.js — the user's "Aperia: fetch only my domiciles/operators" choice on disk
 * (<dataDir>/aperia_scope_pref.json). Same pattern as alerts-pref.js.
 *
 *   load()          -> { enabled } (missing or corrupt file -> enabled:true: scoping is on by default). Never throws.
 *   save(enabled)   -> boolean. Atomic: writes <file>.tmp then renames. Contents { version:1, enabled }
 *                      (+ the file's existing "unitParams", kept as is).
 *   unitParams()    -> the per-unit search param try order: the file's "unitParams" array (names from
 *                      C.UNIT_SEARCH_PARAMS only, unknown names dropped) | C.UNIT_SEARCH_PARAMS when absent or
 *                      invalid. [] turns the per-unit search off (straight to the full pull). Never throws.
 *   filePath()      -> the absolute file path (tests).
 *
 * Written only by the set-scope IPC (src/ipc/aperia.js) (the user's toggle); "unitParams" is edited by hand
 * (e.g. { "version":1, "enabled":true, "unitParams":["search"] }) to apply a live-check result without a
 * code change.
 */
const fs = require('fs');
const path = require('path');
const C = require('./constants');
const { safeJson } = require('./safe-json');
const { safeErr } = require('./redact');
const log = require('../utils/logger')('aperia');

const FILE = 'aperia_scope_pref.json';

function filePath() { return path.join(require('../config/paths').getDataDir(), FILE); }

function _read() {
  let text;
  try { text = fs.readFileSync(filePath(), 'utf8'); } catch (_) { return null; }
  const p = safeJson(text);
  return p.ok && p.value && typeof p.value === 'object' ? p.value : undefined;
}

function load() {
  const v = _read();
  if (v === null) return { enabled: true };
  if (!v || typeof v.enabled !== 'boolean') {
    log.warn('[aperia] scope-pref load', { code: 'APERIA_PREF_CORRUPT' });
    return { enabled: true };
  }
  return { enabled: v.enabled };
}

/** _cleanParams(list) -> the allowed names of `list` in order, de-duplicated | null when not an array. */
function _cleanParams(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const k of list) if (C.UNIT_SEARCH_PARAMS.includes(k) && !out.includes(k)) out.push(k);
  return out;
}

function unitParams() {
  try {
    const v = _read();
    const list = v ? _cleanParams(v.unitParams) : null;
    return list || C.UNIT_SEARCH_PARAMS.slice();
  } catch (_) { return C.UNIT_SEARCH_PARAMS.slice(); }
}

function save(enabled) {
  const file = filePath();
  const tmp = file + '.tmp';
  try {
    const prev = _read();
    const keep = prev ? _cleanParams(prev.unitParams) : null;
    const out = { version: 1, enabled: enabled === true };
    if (keep) out.unitParams = keep;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log.warn('[aperia] scope-pref save', { code: 'APERIA_PREF_WRITE_FAILED', err: safeErr(e) });
    return false;
  }
}

module.exports = { load, save, unitParams, filePath };
