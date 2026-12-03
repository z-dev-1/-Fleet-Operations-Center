'use strict';
// src/ai/fleet-chat-route.js — Fleet Chat (ai:chat) routing.
// In a Quick mode with Quick enabled and connected (relay.quickRoutable()),
// Fleet Chat goes through the relay (askOrcha -> relay.ask) so Quick can answer.
// Every other case keeps today's persistent Orcha chat session, with askOrcha
// as the fallback. Returns { ok, text, path } where path is 'relay', 'chat' or
// 'fallback'.

const { verifyOptsFor } = require('../orcha/verify');
async function fleetChatAsk(prompt, { relay, sendOrchaChat, askOrcha, logger }) {
  if (relay.quickRoutable()) {        // Quick mode && Quick enabled && template stored
    // Quick verify: the helper returns {} when verify is off or the relay has no verifyOpts, so the options stay as before.
    const verifyOut = {};
    const result = await askOrcha(prompt, { source: 'fleet_chat', retries: 1, ...verifyOptsFor(relay, 'fleet-chat', verifyOut) });
    const meta = verifyOut.verify ? { verify: verifyOut.verify } : {};
    return typeof result === 'string' ? { ok: true, text: result, path: 'relay', ...meta } : { ...result, path: 'relay', ...meta };
  }
  try {
    const text = await sendOrchaChat(prompt);
    return { ok: true, text, path: 'chat' };
  } catch (e) {
    logger.warn('Fleet Chat fallback to askOrcha:', e.message);
    const result = await askOrcha(prompt);
    // askOrcha may return a string or an object — normalise
    if (typeof result === 'string') return { ok: true, text: result, path: 'fallback' };
    return { ...result, path: 'fallback' };
  }
}

module.exports = { fleetChatAsk };
