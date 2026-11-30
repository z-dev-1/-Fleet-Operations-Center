'use strict';
/**
 * orcha/startup-stagger.js — spread background AI jobs over the first minutes
 * after app start so they do not all hit Orcha at once.
 *
 * relay.runWithTimeout calls acquire(source, signal) BEFORE it arms its timeout
 * timer. Only after markStart() (called in app.js before fleetBrain.init) and
 * only for the first WINDOW_MS:
 *   - sources listed in the schedule wait until start + offset AND until the
 *     previous gated job released (one gated job at a time),
 *   - the window end releases every waiter,
 *   - every other source (briefing, chat, ...) is never held.
 * Outside the window, or for unlisted sources, acquire() returns null
 * synchronously and runWithTimeout behaves exactly as before.
 */

let logger; try { logger = require('../utils/logger')('startup-stagger'); } catch (_) { logger = { info() {}, warn() {}, error() {} }; }

const WINDOW_MS = 6 * 60 * 1000;
// Background sources only. breakdown_analysis is NOT listed: it runs when the
// user opens a unit's History tab. reason:relay-reconcile is held only for the
// sync / runner path (relay.runWithTimeout skips the gate when o.stagger === false).
const DEFAULT_SCHEDULE = Object.freeze({
  repair_timeline: 45000,
  repair_intel_analysis: 75000,
  'reason:relay-reconcile': 105000,
  autopilot: 135000,
});

function _abortErr() { return Object.assign(new Error('Aborted'), { name: 'AbortError' }); }

function create(o = {}) {
  const now = o.now || Date.now;
  const st = o.setTimeout || setTimeout;
  const ct = o.clearTimeout || clearTimeout;
  const schedule = o.schedule || DEFAULT_SCHEDULE;
  const windowMs = typeof o.windowMs === 'number' ? o.windowMs : WINDOW_MS;
  const log = o.logger || logger;
  let start = null;
  let tail = Promise.resolve(); // resolves when the last gated holder released
  const logged = new Set();

  function markStart(at) { start = typeof at === 'number' ? at : now(); }
  function active() { return start !== null && now() - start < windowMs; }

  function acquire(source, signal) {
    if (!active() || !Object.prototype.hasOwnProperty.call(schedule, source)) return null;
    const offset = schedule[source];
    const prev = tail;
    let passLane;
    tail = new Promise((r) => { passLane = r; });
    if (!logged.has(source)) {
      logged.add(source);
      try { log.info('[startup-stagger] holding ' + source + ' for startup window (earliest +' + Math.round(offset / 1000) + 's)'); } catch (_) {}
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let offsetReached = false;
      let prevDone = false;
      let offTimer = null;
      let endTimer = null;
      let onAbort = null;
      let released = false;
      const release = () => { if (released) return; released = true; passLane(); };
      const cleanup = () => {
        if (offTimer) { ct(offTimer); offTimer = null; }
        if (endTimer) { ct(endTimer); endTimer = null; }
        if (onAbort && signal) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} onAbort = null; }
      };
      const grant = () => { if (settled) return; settled = true; cleanup(); resolve(release); };
      const check = () => { if (offsetReached && prevDone) grant(); };
      if (signal && signal.aborted) {
        settled = true;
        prev.then(passLane);
        reject(_abortErr());
        return;
      }
      if (signal) {
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          prev.then(passLane); // keep one-at-a-time: next waiter still waits for prev
          reject(_abortErr());
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const t = now();
      endTimer = st(() => { endTimer = null; grant(); }, Math.max(0, start + windowMs - t));
      const wait = start + offset - t;
      if (wait > 0) offTimer = st(() => { offTimer = null; offsetReached = true; check(); }, wait);
      else offsetReached = true;
      prev.then(() => { prevDone = true; check(); });
    });
  }

  return { markStart, active, acquire };
}

const _default = create();

module.exports = {
  create,
  DEFAULT_SCHEDULE,
  WINDOW_MS,
  markStart: (at) => _default.markStart(at),
  active: () => _default.active(),
  acquire: (source, signal) => _default.acquire(source, signal),
};
