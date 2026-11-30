// tests/fleet-chat-route.test.js — AC21: Fleet Chat goes through the relay only
// when relay.quickRoutable(); otherwise today's sendOrchaChat -> askOrcha path.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { fleetChatAsk } = require('../src/ai/fleet-chat-route');

const logger = { warn: vi.fn(), info: vi.fn() };

describe('fleetChatAsk', () => {
  it('quickRoutable() true: askOrcha once with {source:fleet_chat, retries:1}, no sendOrchaChat, path relay', async () => {
    const relay = { quickRoutable: () => true };
    const sendOrchaChat = vi.fn(async () => 'chat');
    const askOrcha = vi.fn(async () => 'quick answer');
    const r = await fleetChatAsk('p', { relay, sendOrchaChat, askOrcha, logger });
    expect(r).toEqual({ ok: true, text: 'quick answer', path: 'relay' });
    expect(askOrcha).toHaveBeenCalledTimes(1);
    expect(askOrcha).toHaveBeenCalledWith('p', { source: 'fleet_chat', retries: 1 });
    expect(sendOrchaChat).not.toHaveBeenCalled();
  });

  it('quickRoutable() true and askOrcha {ok:false} -> {ok:false, error, path:relay}, no throw', async () => {
    const relay = { quickRoutable: () => true };
    const sendOrchaChat = vi.fn();
    const askOrcha = vi.fn(async () => ({ ok: false, error: 'x' }));
    const r = await fleetChatAsk('p', { relay, sendOrchaChat, askOrcha, logger });
    expect(r).toEqual({ ok: false, error: 'x', path: 'relay' });
    expect(sendOrchaChat).not.toHaveBeenCalled();
  });

  it('quickRoutable() false: sendOrchaChat first (path chat); on throw askOrcha(prompt) (path fallback)', async () => {
    const relay = { quickRoutable: () => false };
    const askOrcha = vi.fn(async () => 'fb');
    const ok = vi.fn(async () => 'chat text');
    expect(await fleetChatAsk('p', { relay, sendOrchaChat: ok, askOrcha, logger })).toEqual({ ok: true, text: 'chat text', path: 'chat' });
    expect(ok).toHaveBeenCalledWith('p');
    expect(askOrcha).not.toHaveBeenCalled();

    const bad = vi.fn(async () => { throw new Error('ws down'); });
    const r = await fleetChatAsk('p', { relay, sendOrchaChat: bad, askOrcha, logger });
    expect(r).toEqual({ ok: true, text: 'fb', path: 'fallback' });
    expect(bad).toHaveBeenCalledTimes(1);
    expect(askOrcha).toHaveBeenCalledTimes(1);
    expect(askOrcha.mock.calls[0]).toEqual(['p']);

    askOrcha.mockResolvedValueOnce({ ok: false, error: 'y' });
    expect(await fleetChatAsk('p', { relay, sendOrchaChat: bad, askOrcha, logger })).toEqual({ ok: false, error: 'y', path: 'fallback' });
  });
});
