// tests/sharepoint-hjk-columns.test.js — SharePoint row columns H / J / K
// (src/scrapers/sharepoint_push.js buildRowValues):
//   H RELAY GARAGE: best available id (alt id, relayCache alt id of the same
//     WR, AAP WR id), linked to the AAP work request; blank when no id.
//   J SALESFORCE CASE: saved case, else the extracted case; linked with the
//     saved/extracted URL or the app's Salesforce deep link; blank when none.
//   K REPAIR UPDATES: the same per-unit TIMELINE text the scheduled SOS/EOS
//     email renders (scheduler/pipeline.js _buildScopeEmail), redacted for
//     sharing, no "[no update logged]" filler.
//   In-sheet: H/I/J become <hyperlink> cells via sp_push_script.js (mocked
//     fetch, no SharePoint), and the read-back verify finds them.
//   Email parity: buildEmail output is byte-identical to the baseline builder.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = '94ce7de';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-hjk-'));
require('../src/config/paths').setDataDir(tmpDir);
const store = require('../src/store');
const sp = require('../src/scrapers/sharepoint_push');
const pipeline = require('../src/scheduler/pipeline');
const { buildEmail } = require('../src/scrapers/emailBuilder');
const { buildSalesforceUrl } = require('../src/utils/salesforce-url');
const { redactForSharing } = require('../src/orcha/redact_sharing');
const fx = require('./fixtures/eos-report-fixtures');

const H = 7, J = 9, K = 10;
const WR = '2face927-fdc4-41e0-8150-929d0d2255eb';
const WR_URL = 'https://aap-na.corp.amazon.com/v2/service/' + WR;
const down = (over) => ({ equipmentId: 'U1', operator: 'TUZR', domicileSite: 'PNK1', lifecycleState: 'Unavailable', ...over });

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(2026, 10, 19, 17, 0)); });
afterAll(() => { vi.useRealTimers(); try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('H RELAY GARAGE value + url', () => {
  it('API-mode row with empty alternativeId uses the relayCache alt id of the same WR, linked to serviceUrl', () => {
    const u = down({ alternativeId: '', workRequestId: WR, _serviceId: WR, serviceUrl: WR_URL });
    const r = sp.buildRowValues(u, { relayCache: { U1: { alternativeId: 'amz-esfhdbaak33ha3', _serviceUUID: WR } } });
    expect(r.values[H]).toBe('amz-esfhdbaak33ha3');
    expect(r.urls.H).toBe(WR_URL);
  });
  it('relayCache from a different WR is ignored; falls back to the AAP WR id', () => {
    const u = down({ alternativeId: '', workRequestId: WR, serviceUrl: WR_URL });
    const r = sp.buildRowValues(u, { relayCache: { U1: { alternativeId: 'amz-old', _serviceUUID: 'other-wr' } } });
    expect(r.values[H]).toBe(WR);
    expect(r.urls.H).toBe(WR_URL);
  });
  it('row alt id wins ("—" ignored); missing serviceUrl is built from the WR id', () => {
    expect(sp.buildRowValues(down({ altId: 'AMZ-1', workRequestId: WR })).urls.H).toBe(WR_URL);
    const r = sp.buildRowValues(down({ altId: '\u2014', alternativeId: 'amz-2', workRequestId: WR, serviceUrl: WR_URL }));
    expect(r.values[H]).toBe('amz-2');
  });
  it('no id anywhere: blank value and no link (never a placeholder)', () => {
    const r = sp.buildRowValues(down({ altId: '\u2014', alternativeId: '', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' }), { relayCache: { U1: { alternativeId: 'amz-x' } } });
    expect(r.values[H]).toBe('');
    expect(r.urls.H).toBe('');
  });
});

describe('J SALESFORCE CASE value + url', () => {
  it('saved case keeps its saved URL', () => {
    const r = sp.buildRowValues(down({ savedSalesforceCase: '00011111', savedSalesforceCaseUrl: 'https://sf/x', salesforceCase: '00022222' }));
    expect(r.values[J]).toBe('00011111');
    expect(r.urls.J).toBe('https://sf/x');
  });
  it('saved case without URL gets the app Salesforce deep link', () => {
    const r = sp.buildRowValues(down({ savedSalesforceCase: '00011111' }));
    expect(r.urls.J).toBe(buildSalesforceUrl('00011111'));
  });
  it('empty saved case uses the extracted row case (wo-facts / _extractFills) and its URL', () => {
    const r = sp.buildRowValues(down({ savedSalesforceCase: '', salesforceCase: '00036725', salesforceCaseUrl: buildSalesforceUrl('00036725') }));
    expect(r.values[J]).toBe('00036725');
    expect(r.urls.J).toBe(buildSalesforceUrl('00036725'));
    expect(r.urls.J.startsWith('https://amazonfreightpartner.lightning.force.com/one/one.app#')).toBe(true);
  });
  it('extracted case without URL, then relayCache of the same WR', () => {
    expect(sp.buildRowValues(down({ salesforceCase: '00036725' })).urls.J).toBe(buildSalesforceUrl('00036725'));
    const r = sp.buildRowValues(down({ workRequestId: WR }), { relayCache: { U1: { salesforceCase: '00036999', _serviceUUID: WR } } });
    expect(r.values[J]).toBe('00036999');
    expect(r.urls.J).toBe(buildSalesforceUrl('00036999'));
  });
  it('no case: blank value and no link', () => {
    const r = sp.buildRowValues(down({ savedSalesforceCaseUrl: 'https://sf/orphan' }), { relayCache: { U1: { salesforceCase: '0003', _serviceUUID: 'other' } } });
    expect(r.values[J]).toBe('');
    expect(r.urls.J).toBe('');
  });
});

// ── K vs the scheduled SOS/EOS email ─────────────────────────────────────────
const decode = (s) => s.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
function emailTimelineLines(html, id) {
  const i = html.indexOf('<b>' + id + '</b>');
  const s = html.indexOf('TIMELINE', i);
  const cell = html.slice(s, html.indexOf('\n</td>\n</tr></table>', s));
  const out = [];
  const lm = /class="eos-tl-latest"[\s\S]*?<b>LATEST ([^<]*)<\/b>[\s\S]*?<br><font[^>]*><b>([\s\S]*?)<\/b><\/font>/.exec(cell);
  if (lm) out.push('LATEST ' + decode(lm[1]) + ' - ' + decode(lm[2]));
  const re = /<td class="eos-tl-date"[^>]*>([\s\S]*?)<\/td><td valign="top" style="padding:1px 0;">([\s\S]*?)<\/td><\/tr>/g;
  let m;
  while ((m = re.exec(cell))) out.push(decode(m[1]) + ' - ' + decode(m[2]));
  if (!out.length) { const fb = decode(cell).replace(/^TIMELINE\s*/, ''); return fb === '\u2014' ? [] : [fb]; }
  return out;
}
const FILLER_TL = ['09/23 - Work order created with Volvo (ASIST) for unit 39582. Harness lead time is 6-8 weeks. Awaiting parts.',
  '09/24 - Christy Adriaansen - M&K Truck Centers - Dunmore (Service Advisor) confirmed the harness is on order.',
  '09/26-09/27 - [no update logged]',
  '09/28 - Dealer ordered harness, quoted $1,284.50. Repairs cannot proceed until the part arrives.',
  '09/29-10/01 - [no update logged]',
  '10/02 - Harness ships 10/11 (per Z Santiago email 10/02).'].join('\n');
const ROWS = [
  down({ equipmentId: '322283', lifecycleReason: 'Offsite Shop Repair', vendor: 'Volvo', geofence: 'PNK1', workDuration: '64d 3h 0m',
    repairTimeline: 'stale row copy', dealerName: 'Row Dealer Name' }),
  down({ equipmentId: '39582', lifecycleReason: 'Offsite Shop Repair', vendor: 'Volvo', geofence: 'AVP1' }),
  down({ equipmentId: '39583', lifecycleReason: 'Damaged-Minor', vendor: 'COX' }),
];
const RELAY = { '322283': { dealerName: "Bergey's Truck Centers - Pennsauken" } };
const NOTES = { '322283': { timeline: fx.U322283_TIMELINE }, '39582': { timeline: FILLER_TL } };

describe('K REPAIR UPDATES = the SOS/EOS per-unit TIMELINE', () => {
  let html;
  beforeEach(() => {
    store.save('emailLastSnapshot', {});
    store.save('fleetData', { rows: ROWS });
    store.save('relayCache', RELAY);
    store.save('notesStore', NOTES);
    html = pipeline._buildScopeEmail({}, { operator: 'TUZR', domicile: 'PNK1' }, 'PM', {}).html;
  });
  const k = (id) => sp.buildRowValues(ROWS.find((r) => r.equipmentId === id), { relayCache: RELAY, notesStore: NOTES, now: new Date() }).values[K];

  for (const id of ['322283', '39582', '39583']) {
    it(id + ': K lines equal the scheduled email TIMELINE lines (sharing-redacted)', () => {
      const want = emailTimelineLines(html, id).map((l) => redactForSharing(l).trim()).filter(Boolean);
      expect(k(id).split('\n').filter(Boolean)).toEqual(want);
    });
  }
  it('322283: LATEST first, then the dated trail; much shorter than the raw timeline', () => {
    const lines = k('322283').split('\n');
    expect(lines[0]).toMatch(/^LATEST 11\/18 - /);
    expect(lines[1]).toMatch(/^09\/16 - /);
    expect(lines.length).toBeLessThan(fx.U322283_TIMELINE.split('\n').length);
  });
  it('no "[no update logged]" filler; no unit timeline -> blank', () => {
    expect(k('39582')).not.toMatch(/no update logged/i);
    expect(k('39582').split('\n')).toHaveLength(4);
    expect(k('39583')).toBe('');
  });
  it('redaction kept: no personal names or $ amounts; companies kept; stored text untouched', () => {
    for (const id of ['322283', '39582']) {
      for (const n of ['Christy Adriaansen', 'Santiago', '$']) expect(k(id)).not.toContain(n);
    }
    expect(k('39582')).toContain('Volvo');
    expect(NOTES['39582'].timeline).toBe(FILLER_TL);
  });
  it('without a notes-store timeline the row timeline is used', () => {
    const r = sp.buildRowValues(down({ repairTimeline: '11/01 - Dealer confirmed repair complete.' }));
    expect(r.values[K]).toBe('LATEST 11/01 - Dealer confirmed repair complete.');
  });
});

// ── In-sheet hyperlinks (sp_push_script.js with a mocked fetch) ──────────────
function zipStored(files) {
  const parts = [];
  for (const [name, data] of files) {
    const nb = Buffer.from(name, 'latin1');
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(0, 8);
    h.writeUInt32LE(zlib.crc32(data) >>> 0, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(nb.length, 26); h.writeUInt16LE(0, 28);
    parts.push(h, nb, data);
  }
  return Buffer.concat(parts);
}
function unzip(buf) {
  const out = {}; let i = 0;
  while (i < buf.length - 4 && buf.readUInt32LE(i) === 0x04034b50) {
    const method = buf.readUInt16LE(i + 8); const size = buf.readUInt32LE(i + 18);
    const nl = buf.readUInt16LE(i + 26); const el = buf.readUInt16LE(i + 28);
    const name = buf.slice(i + 30, i + 30 + nl).toString('latin1');
    const data = buf.slice(i + 30 + nl + el, i + 30 + nl + el + size);
    out[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString('utf8');
    i += 30 + nl + el + size;
  }
  return out;
}
const SHEET = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:N1"/><sheetData>' +
  // Full A–N tracker header (the push finds the header by per-cell labels and needs a real header row).
  '<row r="1">' + ['CARRIER', 'UNIT NUMBER', 'BODY TYPE', 'MAKE', 'LIFECYCLE STATE', 'REPAIR STATUS', 'PRIMARY COMPONENT',
    'RELAY GARAGE', 'OFFSITE SHOP EVENT', 'SALESFORCE CASE', 'REPAIR UPDATES', 'ASSIGNED VENDOR', 'DATE DOWNED', '# DAYS UNAVAILABLE']
    .map((t, i) => '<c r="' + 'ABCDEFGHIJKLMN'[i] + '1" t="inlineStr"><is><t>' + t + '</t></is></c>').join('') + '</row>' +
  '</sheetData></worksheet>';

describe('H / I / J land as clickable hyperlinks in the sheet', () => {
  it('push writes <hyperlink> refs + rels targets for H, I, J; the read-back verify finds 3/3', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/scrapers/sp_push_script.js'), 'utf8');
    let current = zipStored([['[Content_Types].xml', Buffer.from('<Types/>')], ['xl/worksheets/sheet1.xml', Buffer.from(SHEET)],
      ['xl/media/pad.bin', require('crypto').randomBytes(4096)]]);
    const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    const fetchMock = async (url, opts) => {
      if (opts && opts.method === 'PUT') { current = Buffer.from(opts.body); return { ok: true, status: 200 }; }
      return { ok: true, status: 200, arrayBuffer: async () => ab(current) };
    };
    const quiet = { log() {} };
    const S = new Function('fetch', 'console', src + '\n;return { spPushWorksheet, spVerifyWorkbook };')(fetchMock, quiet);
    const sfUrl = buildSalesforceUrl('00036725');
    const row = sp.buildRowValues(down({ equipmentId: '320170', alternativeId: '', workRequestId: WR, serviceUrl: WR_URL,
      salesforceCase: '00036725', offsiteShopEventUrl: 'https://volvopg.asist.decisiv.net/service_requests/1011425', savedOffsiteEvent: 'ASIST 1011425' }),
    { relayCache: { '320170': { alternativeId: 'amz-esfhdbaak33ha3', _serviceUUID: WR } } });
    const blank = sp.buildRowValues(down({ equipmentId: '320171' }));
    expect([blank.urls.H, blank.urls.J]).toEqual(['', '']);
    const res = await S.spPushWorksheet({ filePath: '/sites/AFP-FAS/Shared Documents/t.xlsx', digest: 'd', dryRun: false,
      sheets: [{ sheetName: 'sheet1', headerRow: 1, carrierCode: 'TUZR', units: [row, blank] }] });
    expect(res.errors).toBe(0);
    const z = unzip(current);
    const ws = z['xl/worksheets/sheet1.xml'];
    const rels = z['xl/worksheets/_rels/sheet1.xml.rels'];
    const target = (ref) => { const id = (new RegExp('<hyperlink ref="' + ref + '" r:id="([^"]+)"').exec(ws) || [])[1]; return id && (new RegExp('Id="' + id + '"[^>]*Target="([^"]+)"').exec(rels) || [])[1]; };
    const unesc = (s) => String(s).replace(/&amp;/g, '&');
    expect(ws).toContain('<c r="H2" t="inlineStr"><is><t xml:space="preserve">amz-esfhdbaak33ha3</t></is></c>');
    expect(ws).toContain('<c r="J2" t="inlineStr"><is><t xml:space="preserve">00036725</t></is></c>');
    expect(unesc(target('H2'))).toBe(WR_URL);
    expect(unesc(target('I2'))).toBe('https://volvopg.asist.decisiv.net/service_requests/1011425');
    expect(unesc(target('J2'))).toBe(sfUrl);
    expect(ws).not.toMatch(/<hyperlink ref="[HIJ]3"/);
    const v = await S.spVerifyWorkbook({ filePath: '/sites/AFP-FAS/Shared Documents/t.xlsx', sheets: [{ sheetName: 'sheet1', headerRow: 1, carrierCode: 'TUZR',
      expectedIds: ['320170', '320171'], sampleUnavail: { id: '320170', cols: { E: 'UNAVAILABLE' }, wantUrls: { H: row.urls.H, I: row.urls.I, J: row.urls.J } } }] });
    expect(v.ok).toBe(true);
    expect(v.sheets[0].sampleHyperlinksFound).toBe('3/3');
  });
});

// ── SOS/EOS email output unchanged (byte-for-byte vs the baseline builder) ───
function git(...args) {
  try { return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 }); } catch (_) { return null; }
}
function loadBaselineBuilder() {
  const src = git('show', BASE + ':src/scrapers/emailBuilder.js');
  if (src == null) return null;
  const Module = require('module');
  const file = path.join(ROOT, 'src/scrapers/emailBuilder.js');
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(src, file);
  return m.exports;
}

describe('SOS/EOS email parity', () => {
  it('email builder, template, summary and scheduler files are unchanged vs ' + BASE, () => {
    if (git('cat-file', '-e', BASE + '^{commit}') === null) return;
    const files = ['src/scrapers/emailBuilder.js', 'src/scrapers/email_template.html', 'src/scrapers/email-summary.js', 'src/scrapers/owa-mailer.js', 'src/scheduler'];
    expect(git('diff', '--name-only', BASE, '--', ...files).trim()).toBe('');
  });
  it('buildEmail output is byte-identical to the baseline builder for every fixture', () => {
    const base = loadBaselineBuilder();
    if (!base) return;
    for (const f of [fx.u322283, fx.fld, fx.mixed, fx.auvte]) {
      const opts = { operator: f.operator, domicile: f.domicile, slot: f.slot, units: f.units, testMode: false, relayCache: f.relayCache, notesStore: f.notesStore, emailNote: '' };
      store.save('emailLastSnapshot', {});
      store.save('fleetData', { rows: f.fleetRows ? f.fleetRows() : [] });
      const before = base.buildEmail(opts);
      store.save('emailLastSnapshot', {});
      const after = buildEmail(opts);
      expect(after.length).toBeGreaterThan(1000);
      expect(after).toBe(before);
    }
  });
  it('the scheduled-path email for the K fixture is byte-identical too', () => {
    const base = loadBaselineBuilder();
    if (!base) return;
    store.save('fleetData', { rows: ROWS }); store.save('relayCache', RELAY); store.save('notesStore', NOTES);
    const opts = { operator: 'TUZR', domicile: 'PNK1', slot: 'PM', testMode: false, relayCache: RELAY, notesStore: NOTES, emailNote: '',
      units: pipeline._buildScopeEmail({}, { operator: 'TUZR', domicile: 'PNK1' }, 'PM', {}).unitsForSnapshot };
    store.save('emailLastSnapshot', {});
    const before = base.buildEmail(opts);
    store.save('emailLastSnapshot', {});
    expect(buildEmail(opts)).toBe(before);
  });
});
