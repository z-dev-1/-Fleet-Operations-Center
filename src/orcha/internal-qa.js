/**
 * internal-qa.js
 * Internal questions (FAB / Just Me ASK_INTERNAL, FAS agent ASK_INTERNAL tool)
 * go to Amazon Quick through the relay, query-only. Quick can search Z's Slack
 * conversations, email and internal data. Replaces the AITeammate Slack-DM
 * relay (src/orcha/ask-internal.js).
 *
 * - relay.ask(..., { preferQuick:true }) puts Quick first for this call, then
 *   the relay's own Orcha > Claude safety net. No new AI integration.
 * - Every prompt carries QUERY_ONLY_PREAMBLE (and the relay adds its
 *   QUICK_NO_SEND_GUARD on every Quick ask): Quick must never send a Slack
 *   message or email or take an action; the app does all sending.
 * - The reply is consumed as plain text only. It is never parsed for actions.
 * - This module never requires a Slack / email send module.
 */
const logger = require('../utils/logger').createLogger('internal-qa');
const { verifyOptsFor } = require('./verify');

const QUERY_ONLY_PREAMBLE = 'Search and ANSWER ONLY. Do NOT send any Slack message or email, do NOT take any action or trigger any workflow - only read and report what you find. The app handles all sending.';
const INTERNAL_QA_SOURCE = 'internal_qa';

function buildInternalQaPrompt(question) {
  return QUERY_ONLY_PREAMBLE + '\n\nInternal question from Z (the fleet manager using this app):\n' + String(question || '').trim();
}

/**
 * askInternalQuick(question, opts, deps) -> { ok, answer?, error? }
 * opts: { source, signal, requestId, isolated, redactLog }
 * deps: { relay } (DI for tests; defaults to ./relay)
 * Never throws, except when opts.signal is aborted (rethrown for the caller).
 */
async function askInternalQuick(question, opts = {}, deps = {}) {
  opts = opts || {};
  deps = deps || {};
  const q = String(question || '').trim();
  if (!q) return { ok: false, error: 'empty question' };
  const relay = deps.relay || require('./relay');
  logger.info('[internal-qa] question -> Quick: ' + (opts.redactLog ? '(' + q.length + ' chars)' : q.slice(0, 120)));
  const verifyOut = {};
  try {
    const text = await relay.ask(buildInternalQaPrompt(q), {
      source: opts.source || 'internal_qa',
      preferQuick: true,
      requestId: opts.requestId ? opts.requestId + ':iq' : undefined,
      signal: opts.signal,
      ...(opts.isolated ? { isolated: true } : {}),
      ...verifyOptsFor(relay, 'internal-qa', verifyOut),
    });
    if (typeof text === 'string' && text.trim()) {
      logger.info('[internal-qa] answer received (' + text.trim().length + ' chars)');
      return verifyOut.verify ? { ok: true, answer: text.trim(), verify: verifyOut.verify } : { ok: true, answer: text.trim() };
    }
    logger.warn('[internal-qa] empty answer');
    return { ok: false, error: 'empty answer' };
  } catch (e) {
    if (opts.signal && opts.signal.aborted) throw e;
    const err = String((e && (e.code || e.message)) || e).slice(0, 200);
    logger.warn('[internal-qa] ask failed: ' + err);
    return { ok: false, error: err };
  }
}

module.exports = { QUERY_ONLY_PREAMBLE, INTERNAL_QA_SOURCE, buildInternalQaPrompt, askInternalQuick };
