// Slice 13: photos and Slack phones stay inside the app (DESIGN 12.6 containment, AC-18).
// Static guards over the source tree, a behavioral check of the AI context for a contact that has a photo
// and phones, and the renderer avatar builders. No network.
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(os.tmpdir(), 'avatar-contain-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const store = require('../src/store');
const locMod = require('../src/dealers/locator');
const { buildFleetContext } = require('../src/orcha/ai-context');

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

describe('static containment', () => {
  const AI_DIRS = ['src/orcha', 'src/ai', 'src/autopilot', 'src/dbr', 'src/justme-context'];
  it('no AI, orcha, autopilot or prompt-builder file requires the avatar modules or mentions photo/phone fields', () => {
    const offenders = [];
    let scanned = 0;
    for (const d of AI_DIRS) {
      for (const f of walk(path.join(ROOT, d), [])) {
        const src = fs.readFileSync(f, 'utf8');
        scanned++;
        if (/slack\/avatars|ipc\/avatars|require\(['"][^'"]*\bavatars['"]\)/.test(src) ||
            /photoUrls|\bimageUrl\b|slackPhone|image_72|image_192/.test(src)) offenders.push(rel(f));
      }
    }
    expect(scanned).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  }, 30000);

  it('only the Slack enrichment code, the avatar IPC and the index wire the avatar modules', () => {
    const allowed = new Set(['src/slack/avatars.js', 'src/ipc/avatars.js', 'src/ipc/index.js', 'src/slack/contact-backfill.js', 'src/slack/contact-recheck.js']);
    const users = [];
    for (const f of walk(path.join(ROOT, 'src'), [])) {
      const src = fs.readFileSync(f, 'utf8');
      if (/require\([^)]*avatars['"]\)/.test(src)) users.push(rel(f));
    }
    for (const u of users) expect(allowed.has(u), u).toBe(true);
    expect(users).toContain('src/ipc/avatars.js');
  });

  it('the photo fetcher is the only module that opens a connection for a photo', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/slack/avatars.js'), 'utf8');
    expect(src).not.toMatch(/logger\.\w+\([^)]*\b(url|raw|location)\b/);   // log lines never interpolate a URL
    for (const f of ['src/scrapers/slack_send.js', 'src/ipc/people.js', 'src/slack/contact-sync.js']) {
      expect(fs.readFileSync(path.join(ROOT, f), 'utf8'), f).not.toMatch(/avatars/);
    }
  });

  it('the preload exposes only avatars.getMany and the renderer never builds a photo request', () => {
    const pre = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
    const block = pre.slice(pre.indexOf("expose('avatars'"), pre.indexOf("expose('vendorAssignments'"));
    expect(block).toMatch(/getMany/);
    expect(block.match(/ipcRenderer\.invoke/g)).toHaveLength(1);
    const comp = fs.readFileSync(path.join(ROOT, 'renderer/src/js/components/avatar.js'), 'utf8');
    expect(comp).not.toMatch(/fetch\(|XMLHttpRequest|new Image\(|photoUrls|imageUrl/);
  });
});

describe('AI context never carries photo URLs or phone numbers of a person contact', () => {
  const realGet = locMod.getLocator;
  beforeEach(() => {
    locMod.getLocator = () => ({ peek: () => ({ dealerByName: () => ({ dealer: null, ambiguous: [] }) }), toLegacy: () => null, legacyVendors: () => [], ensureFresh: async () => ({ ok: true }) });
    store.save('contacts', [{
      id: 'p1', type: 'slack', slackId: 'U1', name: 'Pat Carrier', email: 'pat@carrier.example',
      imageUrl: 'https://avatars.slack-edge.com/T1-U1/192.png', photoUrls: { p72: 'https://avatars.slack-edge.com/T1-U1/72.png', p192: 'https://avatars.slack-edge.com/T1-U1/192.png' },
      phone: '484-555-0111', slackPhone: '484-555-0222',
    }]);
    store.save('fleetData', { syncedAt: new Date().toISOString(), rows: [{ equipmentId: '320160', operator: 'TUZR', domicileSite: 'ABE40', lifecycleState: 'Active' }] });
  });
  afterEach(() => { locMod.getLocator = realGet; });
  afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) { /* temp dir */ } });

  it('buildFleetContext names the contact but omits the URL and both phones', () => {
    for (const allowRoster of [true, false]) {
      const out = buildFleetContext('contact info and phone for Pat Carrier', { allowRoster });
      expect(out).toContain('Pat Carrier');
      expect(out).not.toMatch(/slack-edge|avatars|T1-U1|https:\/\/avatars/);
      expect(out).not.toMatch(/555-0111|555-0222|4845550111|4845550222/);
    }
  });
});

describe('renderer avatar builders', () => {
  let M;
  beforeEach(async () => { M = await import('../renderer/src/js/components/avatar.js'); });
  const PNG_URL = 'data:image/png;base64,iVBORw0KGgo=';

  it('renders a photo only for an inline image data URL and initials otherwise', () => {
    expect(M.avatarHtml({ id: 'U1', name: 'Pat Carrier', dataUrl: PNG_URL })).toMatch(/^<img class="cb-avatar cb-avatar-photo"[^>]*src="data:image\/png;base64,/);
    for (const bad of [null, '', 'https://avatars.slack-edge.com/a.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,AAAA', PNG_URL + '"onerror="x']) {
      const h = M.avatarHtml({ id: 'U1', name: 'Pat Carrier', dataUrl: bad });
      expect(h, String(bad)).toMatch(/^<span class="cb-avatar cb-avatar-initials"/);
      expect(h).not.toMatch(/<img|src=/);
      expect(h).toContain('>PC<');
    }
  });

  it('escapes names and ids, and derives stable initials and colours', () => {
    const h = M.avatarHtml({ id: 'U"><script>', name: '<img src=x onerror=1> Smith' });
    expect(h).not.toMatch(/<script>|<img/);
    expect(M.initialsOf('Pat Carrier')).toBe('PC');
    expect(M.initialsOf('  madonna ')).toBe('M');
    expect(M.initialsOf('Ana María de la Cruz')).toBe('AC');
    expect(M.initialsOf('')).toBe('?');
    expect(M.initialsOf(null)).toBe('?');
    expect(M.bgFor('U1')).toBe(M.bgFor('U1'));
    expect(M.bgFor('U1')).not.toBe(M.bgFor('U2'));
  });

  it('the cache keeps what it holds, sends have-hashes, and treats null as initials', async () => {
    const calls = [];
    const api = { getMany: async (o) => { calls.push(o); return calls.length === 1 ? { ok: true, avatars: { U1: { hash: 'abcdef0123456789', dataUrl: PNG_URL }, U2: null } } : { ok: true, avatars: { U2: null } }; } };
    const cache = M.createAvatarCache(api);
    await cache.load(['U1', 'U2', 'U1'], 72);
    expect(calls[0]).toEqual({ ids: ['U1', 'U2'], size: 72, have: {} });
    expect(cache.get('U1')).toEqual({ hash: 'abcdef0123456789', dataUrl: PNG_URL });
    expect(cache.get('U2').dataUrl).toBeNull();
    await cache.load(['U1', 'U2'], 72);
    expect(calls[1].have).toEqual({ U1: 'abcdef0123456789' });
    expect(cache.get('U1').dataUrl).toBe(PNG_URL);
    // a hostile or malformed reply never yields a photo
    const evil = M.createAvatarCache({ getMany: async () => ({ ok: true, avatars: { U9: { hash: 'x', dataUrl: 'https://evil.example/a.png' } } }) });
    await evil.load(['U9'], 72);
    expect(evil.get('U9').dataUrl).toBeNull();
    const down = M.createAvatarCache({ getMany: async () => { throw new Error('x'); } });
    await expect(down.load(['U1'], 72)).resolves.toBeTruthy();
  });
});
