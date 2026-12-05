// GRASP client: fake child (no real process), framing, serialization, timeouts, crash/restart, classification.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createRequire } from 'module';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
const require = createRequire(import.meta.url);
const { createGraspClient, classifyGraspError, isFallbackEligible, GRASP_CODES } = require('../src/grasp/client');

afterEach(() => { vi.useRealTimers(); });

/** Fake child. `handler(msg, child)` answers requests; default answers initialize + tools/call echo. */
function makeEnv(handler) {
  const env = { children: [], spawnArgs: [], written: [] };
  env.spawn = (bin, args, opts) => {
    env.spawnArgs.push({ bin, args, opts });
    const c = new EventEmitter();
    c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    c.killed = false;
    c.kill = () => { if (c.killed) return; c.killed = true; setImmediate(() => c.emit('exit', 1)); };
    c.reply = (obj) => c.stdout.write(JSON.stringify(obj) + '\n');
    c.stdin.on('data', (d) => {
      for (const line of d.toString().split('\n').filter(Boolean)) {
        const msg = JSON.parse(line); env.written.push(msg);
        (handler || defaultHandler)(msg, c, env);
      }
    });
    env.children.push(c);
    return c;
  };
  return env;
}
function defaultHandler(msg, c) {
  if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } });
  else if (msg.method === 'tools/call') c.reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ tool: msg.params.name }) }] } });
}
const mk = (env, extra) => createGraspClient(Object.assign({ binPath: 'C:/fake/grasp-mcp.exe', spawn: env.spawn, fsExists: () => true, logger: { info() {}, warn() {}, error() {} }, downloadDir: null }, extra));

describe('handshake and framing', () => {
  it('spawns with windowsHide, sends initialize then notifications/initialized, then the call', async () => {
    const env = makeEnv(); const cl = mk(env, { downloadDir: null });
    const r = await cl.call('get_profile', { appContext: 'file' });
    expect(r).toEqual({ tool: 'get_profile' });
    expect(env.spawnArgs[0].opts.windowsHide).toBe(true);
    expect(env.spawnArgs[0].args.slice(0, 2)).toEqual(['serve', '--quiet']);
    await new Promise((r2) => setImmediate(r2));
    expect(env.written.map((m) => m.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    expect(env.written[0].params.protocolVersion).toBe('2024-11-05');
    expect(env.written[2].params).toEqual({ name: 'get_profile', arguments: { appContext: 'file' } });
  });
  it('passes --download-dir when configured', async () => {
    const env = makeEnv(); const cl = mk(env, { downloadDir: require('os').tmpdir() });
    await cl.call('x', {});
    expect(env.spawnArgs[0].args).toContain('--download-dir');
  });
  it('returns raw text when the reply is not JSON and tolerates split chunks', async () => {
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call') {
        const line = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'plain words' }] } }) + '\n';
        c.stdout.write(line.slice(0, 10)); setImmediate(() => c.stdout.write(line.slice(10)));
      }
    });
    expect(await mk(env).call('t', {})).toBe('plain words');
  });
  it('reuses one child for many calls', async () => {
    const env = makeEnv(); const cl = mk(env);
    await cl.call('a', {}); await cl.call('b', {});
    expect(env.children.length).toBe(1);
  });
});

describe('serialization', () => {
  it('sends the second call only after the first reply', async () => {
    const held = [];
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call') held.push(() => c.reply({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '"' + msg.params.name + '"' }] } }));
    });
    const cl = mk(env);
    const p1 = cl.call('one', {}); const p2 = cl.call('two', {});
    await new Promise((r) => setTimeout(r, 30));
    expect(held.length).toBe(1);
    held[0]();
    expect(await p1).toBe('one');
    await new Promise((r) => setTimeout(r, 30));
    expect(held.length).toBe(2);
    held[1]();
    expect(await p2).toBe('two');
  });
});

describe('timeouts, crashes, restart', () => {
  it('a call timeout kills the child, rejects GRASP_TIMEOUT, and the next call restarts it', async () => {
    let hang = true;
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call' && !hang) defaultHandler(msg, c);
    });
    const cl = mk(env);
    await expect(cl.call('slow', {}, { timeoutMs: 40 })).rejects.toMatchObject({ code: 'GRASP_TIMEOUT' });
    expect(env.children[0].killed).toBe(true);
    hang = false;
    expect(await cl.call('ok', {})).toEqual({ tool: 'ok' });
    expect(env.children.length).toBe(2);
  });
  it('a child exit with a call pending rejects GRASP_CRASH, next call restarts', async () => {
    let crash = true;
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call') { if (crash) { crash = false; c.emit('exit', 3); } else defaultHandler(msg, c); }
    });
    const cl = mk(env);
    await expect(cl.call('x', {})).rejects.toMatchObject({ code: 'GRASP_CRASH' });
    expect(await cl.call('y', {})).toEqual({ tool: 'y' });
    expect(env.children.length).toBe(2);
  });
  it('initialize timeout is GRASP_INIT_FAILED', async () => {
    const env = makeEnv(() => {});
    await expect(mk(env, { timeouts: { init: 30 } }).call('x', {})).rejects.toMatchObject({ code: 'GRASP_INIT_FAILED' });
  });
  it('exit before initialize with auth text on stderr is GRASP_AUTH, otherwise GRASP_SPAWN_FAILED', async () => {
    const envA = makeEnv((msg, c) => { c.stderr.write('please sign in again (401)'); setImmediate(() => c.emit('exit', 1)); });
    await expect(mk(envA).call('x', {})).rejects.toMatchObject({ code: 'GRASP_AUTH' });
    const envB = makeEnv((msg, c) => { c.stderr.write('boom'); setImmediate(() => c.emit('exit', 1)); });
    await expect(mk(envB).call('x', {})).rejects.toMatchObject({ code: 'GRASP_SPAWN_FAILED' });
  });
  it('circuit: after 3 failed starts in 60 s further calls fail fast without spawning', async () => {
    const env = makeEnv((msg, c) => { setImmediate(() => c.emit('exit', 1)); });
    let t = 1000; const cl = mk(env, { now: () => t });
    for (let i = 0; i < 3; i++) await expect(cl.call('x', {})).rejects.toBeTruthy();
    const spawned = env.children.length;
    await expect(cl.call('x', {})).rejects.toMatchObject({ code: 'GRASP_SPAWN_FAILED' });
    expect(env.children.length).toBe(spawned);
    t += 61000;   // window passed: it may try again
    await expect(cl.call('x', {})).rejects.toBeTruthy();
    expect(env.children.length).toBe(spawned + 1);
  });
  it('binary missing is GRASP_BINARY_MISSING and nothing is spawned', async () => {
    const env = makeEnv();
    await expect(mk(env, { fsExists: () => false }).call('x', {})).rejects.toMatchObject({ code: 'GRASP_BINARY_MISSING' });
    expect(env.children.length).toBe(0);
  });
  it('a malformed stdout line fails the pending call with GRASP_PROTOCOL', async () => {
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call') c.stdout.write('this is not json\n');
    });
    await expect(mk(env).call('x', {})).rejects.toMatchObject({ code: 'GRASP_PROTOCOL' });
  });
  it('shutdown kills the child', async () => {
    const env = makeEnv(); const cl = mk(env);
    await cl.call('x', {});
    expect(cl.isRunning()).toBe(true);
    cl.shutdown();
    expect(env.children[0].killed).toBe(true);
    expect(cl.isRunning()).toBe(false);
  });
});

describe('error classification and logging', () => {
  it('tool errors (isError) and JSON-RPC errors are classified, messages stay generic', async () => {
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method !== 'tools/call') { /* notification */ }
      else if (msg.params.name === 'auth') c.reply({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'HTTP 401 Unauthorized for C:\\secret\\Book1.xlsx' }] } });
      else if (msg.params.name === 'rpc') c.reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad args for /sites/AFP-FAS/secret.xlsx' } });
      else c.reply({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'nope Secret.xlsx' }] } });
    });
    const cl = mk(env);
    const e1 = await cl.call('auth', {}).catch((e) => e);
    expect(e1.code).toBe('GRASP_AUTH');
    expect(e1.message).not.toMatch(/secret|xlsx|401/i);
    expect((await cl.call('rpc', {}).catch((e) => e)).code).toBe('GRASP_TOOL_ERROR');
    const e3 = await cl.call('other', {}).catch((e) => e);
    expect(e3.code).toBe('GRASP_TOOL_ERROR');
    expect(e3.message).not.toMatch(/Secret/);
  });
  it('stderr is never logged and only its byte count is kept; logs carry op names and codes only', async () => {
    const lines = [];
    const lg = { info: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
    const env = makeEnv((msg, c) => {
      if (msg.method === 'initialize') c.reply({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'tools/call') { c.stderr.write('STDERRSECRET token=abc'); setImmediate(() => c.reply({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'ERRTEXT Book.xlsx' }] } })); }
    });
    const cl = mk(env, { logger: lg });
    await cl.call('get_drive_item', { driveId: 'DRIVE-SECRET', itemId: 'ITEM-SECRET' }).catch(() => {});
    const all = lines.join('\n');
    expect(all).toMatch(/get_drive_item/);
    expect(all).toMatch(/GRASP_TOOL_ERROR/);
    expect(all).not.toMatch(/STDERRSECRET|ERRTEXT|SECRET|xlsx/);
    expect(cl._stderrBytes()).toBeGreaterThan(0);
  });
});

describe('classifyGraspError', () => {
  it.each([
    ['HTTP 401', 'GRASP_AUTH'], ['403 Forbidden', 'GRASP_AUTH'], ['Unauthorized', 'GRASP_AUTH'], ['please sign in', 'GRASP_AUTH'],
    ['token expired', 'GRASP_AUTH'], ['Midway sign-in required', 'GRASP_AUTH'], ['midway session expired', 'GRASP_AUTH'],
    ['midway-hq is the folder name', 'GRASP_TOOL_ERROR'], ['429 Too Many Requests', 'GRASP_RATE_LIMIT'], ['rate limit hit', 'GRASP_RATE_LIMIT'],
    ['item not found', 'GRASP_TOOL_ERROR'], ['', 'GRASP_TOOL_ERROR'],
  ])('%s -> %s', (text, code) => { expect(classifyGraspError(text)).toBe(code); });
  it('uses a numeric status and passes through an existing GRASP code', () => {
    expect(classifyGraspError({ status: 429 })).toBe('GRASP_RATE_LIMIT');
    expect(classifyGraspError({ status: 401 })).toBe('GRASP_AUTH');
    expect(classifyGraspError({ code: 'GRASP_TIMEOUT' })).toBe('GRASP_TIMEOUT');
  });
});

describe('isFallbackEligible', () => {
  it('transport and auth codes fall back before an upload, nothing falls back after', () => {
    for (const c of ['GRASP_BINARY_MISSING', 'GRASP_SPAWN_FAILED', 'GRASP_INIT_FAILED', 'GRASP_TIMEOUT', 'GRASP_CRASH', 'GRASP_AUTH']) {
      expect(isFallbackEligible(c, false)).toBe(true);
      expect(isFallbackEligible(c, true)).toBe(false);
    }
    for (const c of ['GRASP_RATE_LIMIT', 'GRASP_TOOL_ERROR', 'GRASP_PROTOCOL', 'SP_FILE_NOT_FOUND', 'SP_AMBIGUOUS', 'SP_WORKBOOK_CHANGED', 'SP_EDIT_FAILED', 'SP_BACKUP_FAILED', 'SP_SIZE_LIMIT', 'SP_UPLOAD_FAILED', 'SP_UPLOAD_UNKNOWN', 'SP_NOT_APPROVED']) {
      expect(isFallbackEligible(c, false)).toBe(false);
    }
    expect(GRASP_CODES.AUTH).toBe('GRASP_AUTH');
  });
});
