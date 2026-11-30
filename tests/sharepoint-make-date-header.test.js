// tests/sharepoint-make-date-header.test.js
//
// SharePoint push fixes (2026-11-30):
//  - MAKE (col D) is the manufacturer (VOLVO), not the model (VNL64T300).
//  - DATE DOWNED (col M) / # DAYS UNAVAILABLE (col N) parse API-mode ISO `created`.
//  - The header row is found by matching column LABELS cell by cell, so a title/banner
//    cell above the header is never taken for the header.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const sp = require('../src/scrapers/sharepoint_push');
const here = path.dirname(fileURLToPath(import.meta.url));
const scriptSrc = fs.readFileSync(path.join(here, '..', 'src', 'scrapers', 'sp_push_script.js'), 'utf8');
// The injected script is plain browser JS; pull out the pure header finder.
const findHeader = new Function(scriptSrc + '\n;return __spFindHeaderRow;')();

const D = 3, M = 12, N = 13;

describe('MAKE column (D)', () => {
  it('uses make/manufacturer, not the model', () => {
    const v = sp.buildRowValues({ equipmentId: '320170', model: 'VNL64T300', make: 'VOLVO', manufacturer: 'VOLVO', lifecycleState: 'Unavailable' }).values;
    expect(v[D]).toBe('VOLVO');
  });
  it('falls back to manufacturer, then model', () => {
    expect(sp.buildRowValues({ manufacturer: 'Freightliner', model: 'Cascadia' }).values[D]).toBe('FREIGHTLINER');
    expect(sp.buildRowValues({ model: 'Kenworth T680' }).values[D]).toBe('KENWORTH T680');
  });
  it('still strips an appended body type', () => {
    expect(sp.buildRowValues({ make: 'Volvo Day Cab' }).values[D]).toBe('VOLVO');
  });
});

describe('DATE DOWNED (M) and # DAYS UNAVAILABLE (N)', () => {
  it('ISO created -> M/D/YYYY in New York time + whole days', () => {
    const created = new Date(Date.now() - 3 * 86400000 - 3600000).toISOString();
    const v = sp.buildRowValues({ created }).values;
    expect(v[M]).toMatch(/^\d{1,2}\/\d{1,2}\/\d{4}$/);
    expect(v[N]).toBe('3');
  });
  it('uses the New York date (late-evening UTC still counts as the prior ET day)', () => {
    const v = sp.buildRowValues({ created: '2026-11-27T03:30:00.000Z' }).values; // 11/26 10:30 PM ET
    expect(v[M]).toBe('11/26/2026');
  });
  it('legacy text format still parses', () => {
    const v = sp.buildRowValues({ created: 'Jun 11, 2026 09:05AM -04:00 (11 days ago)' }).values;
    expect(v[M]).toBe('6/11/2026');
    expect(v[N]).toMatch(/^\d+$/);
  });
  it('no created -> blank M and N', () => {
    const v = sp.buildRowValues({}).values;
    expect(v[M]).toBe('');
    expect(v[N]).toBe('');
  });
});

// ── header finder fixtures ──
const SS = ['CARRIER UNIT TRACKER - ABE40 / SAPB', 'CARRIER', 'UNIT NUMBER', 'BODY TYPE', 'MAKE', 'LIFECYCLE STATE',
  'REPAIR STATUS', 'PRIMARY COMPONENT', 'RELAY GARAGE', 'OFFSITE SHOP EVENT', 'SALESFORCE CASE', 'REPAIR UPDATES',
  'ASSIGNED VENDOR', 'DATE DOWNED', '# DAYS UNAVAILABLE', 'SAPB', '320170'];
const sCell = (ref, i) => '<c r="' + ref + '" t="s"><v>' + i + '</v></c>';
const headerCells = (r) => 'ABCDEFGHIJKLMN'.split('').map((col, i) => sCell(col + r, i + 1)).join('');
function sheet(rows) { return '<worksheet><sheetData>' + rows.join('') + '</sheetData></worksheet>'; }
const row = (r, cells) => '<row r="' + r + '">' + cells + '</row>';

describe('header row finder (__spFindHeaderRow)', () => {
  it('a merged title cell with header words is NOT the header', () => {
    const xml = sheet([row(1, sCell('A1', 0)), row(3, headerCells(3)), row(4, sCell('A4', 15) + sCell('B4', 16))]);
    expect(findHeader(xml, SS, 1).row).toBe(3);
  });
  it('finds the header when the configured hint is off', () => {
    const xml = sheet([row(1, sCell('A1', 0)), row(16, headerCells(16))]);
    const hit = findHeader(xml, SS, 12);
    expect(hit.row).toBe(16);
    expect(hit.groups).toBeGreaterThanOrEqual(10);
  });
  it('prefers the hint row when it qualifies', () => {
    const xml = sheet([row(5, headerCells(5)), row(16, headerCells(16))]);
    expect(findHeader(xml, SS, 16).row).toBe(16);
  });
  it('inline strings work too', () => {
    const labels = ['CARRIER', 'UNIT NUMBER', 'BODY TYPE', 'MAKE', 'LIFECYCLE STATE'];
    const cells = labels.map((t, i) => '<c r="' + 'ABCDE'[i] + '2" t="inlineStr"><is><t>' + t + '</t></is></c>').join('');
    expect(findHeader(sheet([row(2, cells)]), [], 16).row).toBe(2);
  });
  it('no qualifying row -> row 0 (caller skips the sheet)', () => {
    const xml = sheet([row(1, sCell('A1', 0)), row(2, sCell('A2', 1) + sCell('B2', 2))]);
    expect(findHeader(xml, SS, 16).row).toBe(0);
  });
});
