'use strict';
/**
 * repair-timeline/config.js — settings.repairTimeline defaults and validation (design §17).
 * Settings live under the existing `settings` store key; no new store key. An out-of-range or
 * wrongly typed value falls back to its default with one warn log per value per process.
 */

const DEFAULTS = Object.freeze({
  enabled: true,
  ai: Object.freeze({ enabled: true, dailyMax: 60 }),
  noteWatch: Object.freeze({ enabled: true, maxUnits: 40 }),
  location: Object.freeze({ enabled: true, aperiaFallback: true, staleHours: 24, yardRadiusMi: 0.5 }),
});

// [path, type, min, max]
const RULES = [
  ['enabled', 'bool'],
  ['ai.enabled', 'bool'],
  ['ai.dailyMax', 'int', 0, 500],
  ['noteWatch.enabled', 'bool'],
  ['noteWatch.maxUnits', 'int', 1, 80],
  ['location.enabled', 'bool'],
  ['location.aperiaFallback', 'bool'],
  ['location.staleHours', 'int', 1, 168],
  ['location.yardRadiusMi', 'num', 0.1, 5],
];

const _warned = new Set();
let _logger = null;
function _log() {
  if (_logger) return _logger;
  try { _logger = require('../utils/logger')('repair-timeline'); } catch (_) { _logger = { warn() {}, info() {}, debug() {} }; }
  return _logger;
}

function _get(obj, path) {
  let cur = obj;
  for (const k of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}
function _valid(v, type, min, max) {
  if (type === 'bool') return typeof v === 'boolean';
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  if (type === 'int' && !Number.isInteger(v)) return false;
  return v >= min && v <= max;
}

/** resolve(raw, { logger }) -> a full settings object; bad values take their default (one warn each). */
function resolve(raw, opts) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const log = (opts && opts.logger) || _log();
  const out = {
    enabled: DEFAULTS.enabled,
    ai: Object.assign({}, DEFAULTS.ai),
    noteWatch: Object.assign({}, DEFAULTS.noteWatch),
    location: Object.assign({}, DEFAULTS.location),
  };
  for (const [path, type, min, max] of RULES) {
    const v = _get(src, path);
    if (v === undefined) continue;
    const keys = path.split('.');
    if (_valid(v, type, min, max)) {
      if (keys.length === 1) out[keys[0]] = v;
      else out[keys[0]][keys[1]] = v;
    } else if (!_warned.has(path)) {
      _warned.add(path);
      try { log.warn('[rt] settings.repairTimeline.' + path + ' invalid; using default'); } catch (_) {}
    }
  }
  return out;
}

/** load(deps) -> resolve(settings.repairTimeline) from the store (or deps.settings). */
function load(deps) {
  const d = deps || {};
  let settings = d.settings;
  if (settings === undefined) {
    try { settings = (d.store || require('../store')).load('settings', {}); } catch (_) { settings = {}; }
  }
  return resolve(settings && settings.repairTimeline, { logger: d.logger });
}

function _resetForTests() { _warned.clear(); }

module.exports = { DEFAULTS, RULES, resolve, load, _resetForTests };
