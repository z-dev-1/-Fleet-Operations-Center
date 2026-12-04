// Slice 13: main-process Slack profile photos (DESIGN 12.6, AC-18). Injected fakes only: httpGet, fs, store, clock.
// No network, no disk outside memory, no Electron.
import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'crypto';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const A = require('../src/slack/avatars');
const { registerAvatarsHandlers } = require('../src/ipc/avatars');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('png-body-1')]);
const PNG2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('png-body-2')]);
const JPG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('jpeg-body')]);
const GIF = Buffer.from('GIF89a-gif-body');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBPVP8 body')]);
const h16 = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);

const OK = (body, type) => ({ status: 200, headers: { 'content-type': type === undefined ? 'image/png' : type }, body });
const U = 'https://avatars.slack-edge.com/T1-U1/72.png';

function memFs() {
  const files = new Map();
  const fsx = {
    files, failWrites: false,
    mkdirSync() {},
    writeFileSync(p, b) { if (fsx.failWrites) throw new Error('EACCES'); files.set(p, Buffer.from(b)); },
    renameSync(a, b) { files.set(b, files.get(a)); files.delete(a); },
    unlinkSync(p) { files.delete(p); },
    existsSync(p) { return files.has(p); },
    readFileSync(p) { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
  };
  return fsx;
}

let t; let fsx; let data; let gets; let routes; let urls; let logs;
function make(extra) {
  const store = { load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
  return A.createAvatars(Object.assign({
    fs: fsx, store, now: () => t, dir: '/av',
    logger: { warn: (m) => logs.push(m), info: (m) => logs.push(m) },
    getPhotoUrl: (id, size) => urls[id.toUpperCase() + ':' + size] || '',
    httpGet: async (url) => { gets.push(url); const r = routes[url]; if (!r) return { status: 404, headers: {}, body: Buffer.alloc(0) }; return typeof r === 'function' ? r() : r; },
  }, extra || {}));
}
beforeEach(() => { t = 1000000; fsx = memFs(); data = {}; gets = []; routes = {}; urls = {}; logs = []; });

describe('URL and host rules', () => {
  it('accepts only https Slack image hosts', () => {
    for (const ok of ['https://avatars.slack-edge.com/a.png', 'https://a.b.slack-files.com/a.png', 'https://team.slack.com/a.png', 'https://secure.gravatar.com/avatar/x']) {
      expect(A.checkUrl(ok), ok).not.toBeNull();
    }
    for (const bad of ['http://avatars.slack-edge.com/a.png', 'https://evil.com/a.png', 'https://slack.com.evil.com/a.png', 'https://slack-edge.com.evil.com/a.png',
      'https://user:pw@avatars.slack-edge.com/a.png', 'https://avatars.slack-edge.com:8443/a.png', 'https://slack-edge.com/a.png', 'https://127.0.0.1/a.png',
      'https://evilslack.com/a.png', 'https://gravatar.com/a.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '', 'https://avatars.slack-edge.com/' + 'a'.repeat(500)]) {
      expect(A.checkUrl(bad), bad).toBeNull();
    }
    expect(A.checkUrl(null)).toBeNull();
  });
  it('recognises the four image types by magic bytes and nothing else', () => {
    expect([PNG, JPG, GIF, WEBP].map(A.sniffMime)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
    expect(A.sniffMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(A.sniffMime(Buffer.from('RIFF....WAVEdata'))).toBeNull();
  });
});

describe('ensureAvatar', () => {
  it('fetches once, names the file <ID>-<size>-<hash16>.<ext>, and serves a data URL (AC-18)', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    const svc = make();
    const e = await svc.ensureAvatar('u1', 72);
    expect(e.file).toBe('U1-72-' + h16(PNG) + '.png');
    expect(fsx.files.has('/av/' + e.file) || [...fsx.files.keys()].some(k => k.endsWith(e.file))).toBe(true);
    const r = svc.dataUrlFor(e);
    expect(r.hash).toBe(h16(PNG));
    expect(r.dataUrl).toBe('data:image/png;base64,' + PNG.toString('base64'));
    expect(data.slackAvatarIndex.byId.U1['72']).toMatchObject({ url: U, hash: h16(PNG), bytes: PNG.length });
  });

  it('does not refetch an unchanged URL; a changed URL refetches and removes the old file', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    const svc = make();
    const first = await svc.ensureAvatar('U1', 72);
    await svc.ensureAvatar('U1', 72);
    t += 90 * 24 * 3600 * 1000;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(1);
    const U2 = 'https://avatars.slack-edge.com/T1-U1/72b.png';
    urls['U1:72'] = U2; routes[U2] = OK(PNG2);
    const second = await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(2);
    expect(second.file).not.toBe(first.file);
    expect([...fsx.files.keys()].filter(k => k.endsWith(first.file))).toHaveLength(0);
    expect([...fsx.files.keys()].filter(k => k.endsWith(second.file))).toHaveLength(1);
  });

  it('refetches when the cached file is gone', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    const svc = make();
    const e = await svc.ensureAvatar('U1', 72);
    fsx.files.clear();
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(2);
    expect(e).toBeTruthy();
  });

  it('keeps 72 and 192 apart and supports jpeg, gif and webp', async () => {
    urls['U1:72'] = 'https://a.slack-edge.com/1.jpg'; routes['https://a.slack-edge.com/1.jpg'] = OK(JPG, 'image/jpeg');
    urls['U1:192'] = 'https://a.slack-edge.com/2.gif'; routes['https://a.slack-edge.com/2.gif'] = OK(GIF, 'image/gif');
    urls['U2:72'] = 'https://a.slack-edge.com/3.webp'; routes['https://a.slack-edge.com/3.webp'] = OK(WEBP, 'IMAGE/WEBP; charset=binary');
    const svc = make();
    expect((await svc.ensureAvatar('U1', 72)).file).toMatch(/^U1-72-[0-9a-f]{16}\.jpg$/);
    expect((await svc.ensureAvatar('U1', 192)).file).toMatch(/^U1-192-[0-9a-f]{16}\.gif$/);
    expect((await svc.ensureAvatar('U2', 72)).file).toMatch(/^U2-72-[0-9a-f]{16}\.webp$/);
    expect(await svc.ensureAvatar('U1', 128)).toBeNull();
    expect(await svc.ensureAvatar('../x', 72)).toBeNull();
  });

  it('rejects a disallowed host without any request and records only the host', async () => {
    urls['U1:72'] = 'https://evil.example.com/secret/path.png?token=abc';
    const svc = make();
    expect(await svc.ensureAvatar('U1', 72)).toBeNull();
    expect(gets).toHaveLength(0);
    expect(data.slackAvatarIndex.byId.U1['72'].rejectedHost).toBe('evil.example.com');
    expect(logs.join('\n')).toContain('evil.example.com');
    expect(logs.join('\n')).not.toMatch(/token|secret|https?:\/\//);
  });

  it('follows up to two redirects, re-checking every hop against the allow-list', async () => {
    urls['U1:72'] = U;
    routes[U] = { status: 302, headers: { location: 'https://b.slack-edge.com/x.png' }, body: Buffer.alloc(0) };
    routes['https://b.slack-edge.com/x.png'] = { status: 301, headers: { location: '/y.png' }, body: Buffer.alloc(0) };
    routes['https://b.slack-edge.com/y.png'] = OK(PNG);
    expect(await make().ensureAvatar('U1', 72)).toBeTruthy();
    expect(gets).toHaveLength(3);

    // a redirect to another host is rejected and never requested
    gets = []; data = {}; fsx = memFs();
    routes[U] = { status: 302, headers: { location: 'https://evil.example.com/x.png' }, body: Buffer.alloc(0) };
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    expect(gets).toEqual([U]);
    expect(data.slackAvatarIndex.byId.U1['72'].rejectedHost).toBe('evil.example.com');

    // a redirect to http is rejected too
    gets = []; data = {};
    routes[U] = { status: 302, headers: { location: 'http://b.slack-edge.com/x.png' }, body: Buffer.alloc(0) };
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    expect(gets).toEqual([U]);

    // three hops are too many
    gets = []; data = {};
    routes[U] = { status: 302, headers: { location: 'https://b.slack-edge.com/1' }, body: Buffer.alloc(0) };
    routes['https://b.slack-edge.com/1'] = { status: 302, headers: { location: 'https://b.slack-edge.com/2' }, body: Buffer.alloc(0) };
    routes['https://b.slack-edge.com/2'] = { status: 302, headers: { location: 'https://b.slack-edge.com/3' }, body: Buffer.alloc(0) };
    routes['https://b.slack-edge.com/3'] = OK(PNG);
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    expect(gets).toHaveLength(3);
  });

  it('enforces the 256 KB cap', async () => {
    urls['U1:72'] = U;
    routes[U] = { status: 200, headers: { 'content-type': 'image/png' }, body: Buffer.alloc(0), tooLarge: true };
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    data = {};
    routes[U] = OK(Buffer.concat([PNG, Buffer.alloc(256 * 1024)]));
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    data = {};
    routes[U] = OK(Buffer.concat([PNG, Buffer.alloc(256 * 1024 - PNG.length)]));
    expect(await make().ensureAvatar('U1', 72)).toBeTruthy();   // exactly 256 KB is allowed
    expect(A.MAX_BYTES).toBe(256 * 1024);
  });

  it('rejects non-image types, svg, an unlisted type and a magic-byte mismatch', async () => {
    urls['U1:72'] = U;
    const cases = [
      OK(PNG, 'text/html'), OK(PNG, ''), OK(Buffer.from('<svg/>'), 'image/svg+xml'), OK(PNG, 'image/x-icon'),
      OK(JPG, 'image/png'),                                    // declared png, bytes are jpeg
      OK(Buffer.from('<html>not an image</html>'), 'image/png'),
      OK(Buffer.alloc(0), 'image/png'), { status: 500, headers: { 'content-type': 'image/png' }, body: PNG },
    ];
    for (const c of cases) {
      data = {}; t += 100 * 3600 * 1000; routes[U] = c;
      expect(await make().ensureAvatar('U1', 72)).toBeNull();
    }
    expect([...fsx.files.keys()]).toHaveLength(0);
  });

  it('backs off 1 h, 4 h, 24 h for the same URL and resets on a new URL', async () => {
    urls['U1:72'] = U; routes[U] = { status: 500, headers: {}, body: Buffer.alloc(0) };
    const svc = make();
    expect(await svc.ensureAvatar('U1', 72)).toBeNull();
    expect(gets).toHaveLength(1);
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(1);                         // inside the 1 h window
    t += 3600 * 1000 + 1;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(2);                         // failCount 2 -> 4 h
    t += 3600 * 1000 + 1;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(2);
    t += 3 * 3600 * 1000;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(3);                         // failCount 3 -> 24 h
    t += 23 * 3600 * 1000;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(3);
    t += 2 * 3600 * 1000;
    await svc.ensureAvatar('U1', 72);
    expect(gets).toHaveLength(4);
    const U2 = 'https://avatars.slack-edge.com/new.png';   // a new URL is tried at once
    urls['U1:72'] = U2; routes[U2] = OK(PNG);
    expect(await svc.ensureAvatar('U1', 72)).toBeTruthy();
    expect(gets).toHaveLength(5);
  });

  it('a transport error counts as a failure and never throws', async () => {
    urls['U1:72'] = U; routes[U] = () => { throw new Error('ECONNRESET'); };
    expect(await make().ensureAvatar('U1', 72)).toBeNull();
    expect(data.slackAvatarIndex.byId.U1['72']).toMatchObject({ failCount: 1 });
  });

  it('a disk write failure is not fatal: the bytes serve this call and no index entry is kept', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    fsx.failWrites = true;
    const svc = make();
    const e = await svc.ensureAvatar('U1', 72);
    expect(e).toBeTruthy();
    expect(svc.dataUrlFor(e).dataUrl).toBe('data:image/png;base64,' + PNG.toString('base64'));
    expect(data.slackAvatarIndex).toBeUndefined();
    expect(logs.join('\n')).toMatch(/disk write failed/);
  });

  it('coalesces concurrent requests for the same photo', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    const svc = make();
    await Promise.all([svc.ensureAvatar('U1', 72), svc.ensureAvatar('U1', 72), svc.ensureAvatar('u1', 72)]);
    expect(gets).toHaveLength(1);
  });

  it('never logs a photo URL', async () => {
    urls['U1:72'] = U; routes[U] = { status: 500, headers: {}, body: Buffer.alloc(0) };
    urls['U2:72'] = 'https://evil.example.com/p.png';
    const svc = make();
    await svc.ensureAvatar('U1', 72); await svc.ensureAvatar('U2', 72);
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(l).not.toMatch(/https?:|\.png|\/T1-U1/);
  });
});

describe('dataUrlFor', () => {
  it('re-checks size, magic bytes and hash when it rebuilds from disk', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    const svc = make();
    const e = await svc.ensureAvatar('U1', 72);
    const key = [...fsx.files.keys()].find(k => k.endsWith(e.file));
    fsx.files.set(key, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect(svc.dataUrlFor(e)).toBeNull();                          // not an image any more
    fsx.files.set(key, JPG);
    expect(svc.dataUrlFor(e)).toBeNull();                          // a real image, but not the hashed one
    fsx.files.set(key, Buffer.concat([PNG, Buffer.alloc(300 * 1024)]));
    expect(svc.dataUrlFor(e)).toBeNull();                          // over the cap
    fsx.files.delete(key);
    expect(svc.dataUrlFor(e)).toBeNull();                          // missing
    expect(svc.dataUrlFor(null)).toBeNull();
  });
  it('derives the mime from the bytes, not from the index', async () => {
    urls['U1:72'] = U; routes[U] = OK(JPG, 'image/jpeg');
    const svc = make();
    const e = await svc.ensureAvatar('U1', 72);
    expect(svc.dataUrlFor(Object.assign({}, e, { mime: 'image/svg+xml' })).dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
  });
});

describe('getMany', () => {
  it('returns data URLs, skips ids whose have-hash is current, and returns null for initials', async () => {
    urls['U1:72'] = U; routes[U] = OK(PNG);
    urls['U2:72'] = 'https://evil.example.com/x.png';          // rejected host
    urls['U3:72'] = 'https://avatars.slack-edge.com/3.png';    // 404
    // U4 has no photo URL at all (bot, user_not_found, missing)
    const svc = make();
    const first = await svc.getMany({ ids: ['U1', 'U2', 'U3', 'U4'], size: 72, have: {} });
    expect(Object.keys(first).sort()).toEqual(['U1', 'U2', 'U3', 'U4']);
    expect(first.U1).toEqual({ hash: h16(PNG), dataUrl: 'data:image/png;base64,' + PNG.toString('base64') });
    expect(first.U2).toBeNull(); expect(first.U3).toBeNull(); expect(first.U4).toBeNull();
    const second = await svc.getMany({ ids: ['U1', 'U4'], size: 72, have: { U1: h16(PNG) } });
    expect(second).toEqual({ U4: null });
    const third = await svc.getMany({ ids: ['U1'], size: 72, have: { U1: '0000000000000000' } });
    expect(third.U1.hash).toBe(h16(PNG));
  });

  it('caps the id list at 200 and drops malformed ids', async () => {
    const svc = make();
    const ids = Array.from({ length: 250 }, (_, i) => 'U' + i);
    ids.push('bad id', '../x', 5);
    const out = await svc.getMany({ ids, size: 72 });
    expect(Object.keys(out)).toHaveLength(200);
    expect(out).not.toHaveProperty('bad id');
  });
});

describe('avatars:get-many IPC', () => {
  function reg(svc) {
    const h = {};
    registerAvatarsHandlers({}, { handle: (ch, fn) => { h[ch] = fn; }, avatars: svc });
    return (arg) => h['avatars:get-many']({}, arg);
  }
  it('validates input and passes clean input to the service', async () => {
    const seen = [];
    const call = reg({ getMany: async (o) => { seen.push(o); return { U1: null }; } });
    expect(await call({ ids: ['U1'], size: 72, have: { U1: 'abcdef0123456789' } })).toEqual({ ok: true, avatars: { U1: null } });
    expect(seen[0]).toEqual({ ids: ['U1'], size: 72, have: { U1: 'abcdef0123456789' } });
    for (const bad of [null, [], 'x', {}, { ids: 'U1', size: 72 }, { ids: ['U1'], size: 100 }, { ids: ['U1'], size: 72, extra: 1 },
      { ids: ['U 1'], size: 72 }, { ids: Array.from({ length: 201 }, (_, i) => 'U' + i), size: 72 },
      { ids: ['U1'], size: 72, have: { U1: 'nothex' } }, { ids: ['U1'], size: 72, have: [] }, { ids: ['U1'], size: 72, have: { '../x': 'abcdef0123456789' } }]) {
      const r = await call(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      expect(r.code).toBe('INVALID_INPUT');
    }
    expect(seen).toHaveLength(1);
  });
});
