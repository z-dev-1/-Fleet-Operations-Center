'use strict';
// src/ai/fleet-chat-route.js — Fleet Chat (ai:chat) routing.
// In a Quick mode with Quick enabled and connected (relay.quickRoutable()),
// Fleet Chat goes through the relay (askOrcha -> relay.ask) so Quick can answer.
// Every other case keeps today's persistent Orcha chat session, with askOrcha
// as the fallback. Returns { ok, text, path } where path is 'relay', 'chat' or
// 'fallback'.

async function fleetChatAsk(prompt, { relay, sendOrchaChat, askOrcha, logger }) {
  if (relay.quickRoutable()) {        // Quick mode && Quick enabled && template stored
    const result = await askOrcha(prompt, { source: 'fleet_chat', retries: 1 });
    return typeof result === 'string' ? { ok: true, text: result, path: 'relay' } : { ...result, path: 'relay' };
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
