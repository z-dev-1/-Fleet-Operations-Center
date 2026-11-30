'use strict';
/**
 * dev/dev-quick-smoke.js — DEV-ONLY, env-gated live smoke for the Amazon Quick lane
 * (design 2.14 live checks 5 and 5b).
 *
 * Inert unless process.env.FLEET_DEV_QUICK_SMOKE === '1' (src/app.js requires this module only then).
 * Runs once, START_DELAY_MS after launch (after app.js's 20 s warm), and only when a Quick mode is
 * selected. It never changes the saved preference.
 *
 *  5.  relay.testQuick(), then 2 parallel asks ("reply with A" / "reply with B"), then one long answer
 *      ("list 40 numbered facts about trucks") checked for ending with item 40.
 *  5b. 3 data-lookup prompts.
 *
 * Logs outcomes, latencies, expected-letter yes/no, the answering lane, reply lengths (numbers), the
 * relay requestId and the lane's demux state. Never logs prompt or response text.
 * Gap: the Quick lane resolves text only, so per-ask `segments`, `maxGapMs`, per-segment lengths and
 * frame type names are not visible here. The lane's own `[quick] <requestId> ... segments=<n>` log line
 * carries `segments`; match it by the requestId this smoke logs.
 */

const START_DELAY_MS = 45000;
const ASK_TIMEOUT_MS = 180000;
const SOURCE = 'dev_quick_smoke';

const LETTER_PROMPTS = [
  { letter: 'A', prompt: 'Reply with exactly the single letter A and nothing else.' },
  { letter: 'B', prompt: 'Reply with exactly the single letter B and nothing else.' },
];
const LONG_PROMPT = 'List 40 numbered facts about trucks, one per line, numbered 1 to 40.';
const LOOKUP_PROMPTS = [
  'How many datasets can you see? Answer with a number',
  'Which dashboards do I have access to? List up to 5 names',
  'What topics are available to you? List up to 5',
];

function _code(e) {
  if (e && typeof e.code === 'string' && /^[A-Z_]{1,40}$/.test(e.code)) return e.code;
  return (e && e.name) || 'error';
}

function _letterMatch(text, letter) {
  const t = String(text || '').trim().replace(/[\s.!"'`*]+/g, '');
  return t.toUpperCase() === letter;
}

function _endsWithItem40(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return false;
  return /^\**\s*40\s*[.):-]/.test(lines[lines.length - 1]);
}

function _demux(relay) {
  try { const s = relay.quickStatus(); return s && s.demux !== undefined ? String(s.demux) : 'unknown'; } catch (_) { return 'unknown'; }
}

async function _ask(relay, prompt) {
  let rec = null;
  const t0 = Date.now();
  try {
    const text = await relay.askWithTimeout(prompt, {
      source: SOURCE, timeoutMs: ASK_TIMEOUT_MS, timeoutMessage: 'quick smoke ask timed out',
      __gwOnRecord: (r) => { rec = r; },
    });
    return { ok: true, text: typeof text === 'string' ? text : '', ms: Date.now() - t0, rec };
  } catch (e) {
    return { ok: false, code: _code(e), ms: Date.now() - t0, rec };
  }
}

function _recTag(r) {
  const rec = r.rec || {};
  return 'via=' + (rec.via || 'unknown') + ' req=' + (rec.requestId || 'unknown');
}

async function run({ log, relay }) {
  const L = log;
  relay = relay || require('../orcha/relay');
  if (!relay.isQuickMode()) {
    L.info('[quick-smoke] skipped: no Quick mode selected');
    return { ok: false, code: 'NOT_QUICK_MODE' };
  }

  // 5. testQuick
  let t0 = Date.now();
  let tq;
  try { tq = await relay.testQuick(); } catch (e) { tq = { ok: false, error: _code(e) }; }
  L.info('[quick-smoke] testQuick outcome=' + (tq && tq.ok ? 'ok' : (tq && tq.error) || 'error')
    + ' ' + (Date.now() - t0) + 'ms demux=' + _demux(relay));
  if (!tq || !tq.ok) return { ok: false, code: (tq && tq.error) || 'error' };

  // 5. two parallel asks
  const par = await Promise.all(LETTER_PROMPTS.map((p) => _ask(relay, p.prompt)));
  par.forEach((r, i) => {
    const letter = LETTER_PROMPTS[i].letter;
    L.info('[quick-smoke] parallel ' + letter + ' outcome=' + (r.ok ? 'ok' : r.code) + ' ' + r.ms + 'ms '
      + 'expected=' + (r.ok && _letterMatch(r.text, letter) ? 'yes' : 'no') + ' ' + _recTag(r) + ' demux=' + _demux(relay));
  });

  // 5. long answer
  const long = await _ask(relay, LONG_PROMPT);
  L.info('[quick-smoke] long outcome=' + (long.ok ? 'ok' : long.code) + ' ' + long.ms + 'ms '
    + 'len=' + (long.ok ? long.text.length : 0) + 'ch endsWith40=' + (long.ok && _endsWithItem40(long.text) ? 'yes' : 'no')
    + ' ' + _recTag(long) + ' demux=' + _demux(relay));

  // 5b. data-lookup prompts (sequential)
  for (let i = 0; i < LOOKUP_PROMPTS.length; i++) {
    const r = await _ask(relay, LOOKUP_PROMPTS[i]);
    L.info('[quick-smoke] lookup ' + (i + 1) + ' outcome=' + (r.ok ? 'ok' : r.code) + ' ' + r.ms + 'ms '
      + 'len=' + (r.ok ? r.text.length : 0) + 'ch ' + _recTag(r) + ' demux=' + _demux(relay)
      + ' segments=see [quick] line for req');
  }

  L.info('[quick-smoke] done');
  return { ok: true };
}

function start({ log }) {
  if (process.env.FLEET_DEV_QUICK_SMOKE !== '1') return;
  log.info('[quick-smoke] scheduled in ' + (START_DELAY_MS / 1000) + 's');
  const t = setTimeout(() => {
    run({ log }).catch((e) => { try { log.warn('[quick-smoke] failed: ' + _code(e)); } catch (_) {} });
  }, START_DELAY_MS);
  if (t && t.unref) t.unref();
}

module.exports = { start, run, _letterMatch, _endsWithItem40 };
