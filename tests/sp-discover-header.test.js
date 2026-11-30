// tests/sp-discover-header.test.js
//
// "Load sheets" (SharePoint Workbooks) misread the header for some tabs (AUVTE, UNNE):
//  - it read xl/worksheets/sheet<sheetId>.xml, but sheetId and the worksheet file number drift
//    apart once tabs are added/deleted/reordered, so it scored ANOTHER tab's rows;
//  - the <sheet>/<Relationship> regexes depended on attribute order;
//  - rows whose r="" was not the first attribute (<row spans="1:14" r="16">) were skipped.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
vi.mock('electron', () => ({}));
const JSZip = require('jszip');
const D = require('../src/scrapers/sp_discover');

const LABELS = ['CARRIER', 'UNIT NUMBER', 'BODY TYPE', 'MAKE', 'LIFECYCLE STATE', 'REPAIR STATUS', 'PRIMARY COMPONENT',
  'RELAY GARAGE', 'OFFSITE SHOP EVENT', 'SALESFORCE CASE', 'REPAIR UPDATES', 'ASSIGNED VENDOR', 'DATE DOWNED', '# DAYS UNAVAILABLE'];
const inl = (ref, t) => '<c r="' + ref + '" t="inlineStr"><is><t>' + t + '</t></is></c>';
const headerRow = (r, attrsFirst) => '<row ' + (attrsFirst ? 'spans="1:14" ht="30" r="' + r + '"' : 'r="' + r + '"') + '>' +
  LABELS.map((t, i) => inl('ABCDEFGHIJKLMN'[i] + r, t)).join('') + '</row>';
const titleRow = (r) => '<row r="' + r + '">' + inl('A' + r, 'CARRIER SUMMARY') + inl('B' + r, 'In Service') + '</row>';
const ws = (rows) => '<?xml version="1.0"?><worksheet><sheetData>' + rows.join('') + '</sheetData></worksheet>';

async function workbook() {
  const z = new JSZip();
  // Tabs in order: AZNG (sheetId 1 -> sheet1), AUVTE (sheetId 2 -> sheet3!), UNNE (sheetId 7 -> sheet2).
  // Attributes deliberately NOT in name/sheetId/r:id order.
  z.file('xl/workbook.xml', '<workbook><sheets>' +
    '<sheet name="AZNG" sheetId="1" r:id="rId1"/>' +
    '<sheet r:id="rId3" name="AUVTE" sheetId="2"/>' +
    '<sheet sheetId="7" r:id="rId2" name="UNNE"/>' +
    '</sheets></workbook>');
  z.file('xl/_rels/workbook.xml.rels', '<Relationships>' +
    '<Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Target="worksheets/sheet2.xml" Id="rId2" Type="ws"/>' +
    '<Relationship Type="ws" Target="worksheets/sheet3.xml" Id="rId3"/>' +
    '</Relationships>');
  z.file('xl/worksheets/sheet1.xml', ws([titleRow(1), headerRow(16, false)]));      // AZNG header row 16
  z.file('xl/worksheets/sheet2.xml', ws([titleRow(1), headerRow(14, true)]));       // UNNE header row 14, spans before r
  z.file('xl/worksheets/sheet3.xml', ws([titleRow(1), titleRow(5), headerRow(12, false)])); // AUVTE header row 12
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

describe('Load sheets header detection', () => {
  it('maps each tab to its real worksheet file regardless of attribute order', async () => {
    const buf = await workbook();
    const sheets = D._parseXlsxSheets(buf).map((s) => [s.name, s.xmlFile]);
    expect(sheets).toEqual([['AZNG', 'sheet1'], ['AUVTE', 'sheet3'], ['UNNE', 'sheet2']]);
  });
  it('reads each tab\'s OWN header row (not the file numbered by sheetId)', async () => {
    const buf = await workbook();
    const got = {};
    for (const s of D._parseXlsxSheets(buf)) got[s.name] = D._detectHeaderRow(buf, s.xmlFile);
    expect(got).toEqual({ AZNG: 16, AUVTE: 12, UNNE: 14 });
  });
  it('finds a header row whose r="" is not the first attribute', async () => {
    const buf = await workbook();
    expect(D._detectHeaderRow(buf, 'sheet2')).toBe(14);
  });
  it('old numeric callers still work', async () => {
    const buf = await workbook();
    expect(D._detectHeaderRow(buf, '1')).toBe(16);
  });
});
