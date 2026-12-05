'use strict';
// Builds small .xlsx fixtures (stored zip) for the SharePoint edit tests. No real data.
const zlib = require('zlib');

function zipStored(files) {
  const parts = []; const central = []; let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameB = Buffer.from(name); const data = Buffer.from(text, 'utf8');
    const crc = zlib.crc32(data) >>> 0;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameB.length, 26);
    parts.push(lh, nameB, data);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(nameB.length, 28); cd.writeUInt32LE(off, 42);
    central.push(cd, nameB);
    off += 30 + nameB.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

const LABELS = ['CARRIER', 'UNIT NUMBER', 'BODY TYPE', 'MAKE', 'LIFECYCLE STATE', 'REPAIR STATUS', 'PRIMARY COMPONENT',
  'RELAY GARAGE', 'OFFSITE SHOP EVENT', 'SALESFORCE CASE', 'REPAIR UPDATES', 'ASSIGNED VENDOR', 'DATE DOWNED', '# DAYS UNAVAILABLE'];
const COLS = 'ABCDEFGHIJKLMN'.split('');
const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const istr = (ref, v, s) => '<c r="' + ref + '"' + (s ? ' s="' + s + '"' : '') + ' t="inlineStr"><is><t>' + esc(v) + '</t></is></c>';

function headerRowXml(r) { return '<row r="' + r + '" spans="1:14">' + LABELS.map((l, i) => istr(COLS[i] + r, l)).join('') + '</row>'; }
/** top section rows 1..hr-1: counts block, vendor list in L, formulas in N. Hand-maintained, must never change. */
function topRowsXml(hr, merged) {
  let x = '';
  for (let r = 1; r < hr; r++) {
    if (r === 1 && merged) { x += '<row r="1"><c r="A1" t="inlineStr"><is><t>CARRIER UNIT TRACKER</t></is></c></row>'; continue; }
    x += '<row r="' + r + '">' + istr('A' + r, 'TOP ' + r) + istr('L' + r, 'VENDOR ' + r) + '<c r="N' + r + '"><f>COUNTIF(L2:L15,L' + r + ')</f><v>3</v></c></row>';
  }
  return x;
}
/** rows: [{r, id, cells?:{E:'ACTIVE'}, style?:'3'}] */
function dataRowXml(r, id, extra, style) {
  const e = extra || {};
  let x = '<row r="' + r + '" spans="1:14">';
  if (id != null) x += istr('A' + r, 'CARR', style) + istr('B' + r, id, style);
  for (const [c, v] of Object.entries(e)) x += istr(c + r, v, style);
  return x + '</row>';
}

function sheetXml(o) {
  const hr = o.headerRow || 16;
  const hdr = o.noHeader ? '' : headerRowXml(hr);
  const body = (o.noHeader ? '' : topRowsXml(hr, o.merged)) + hdr + (o.rows || '');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<dimension ref="A1:N' + (hr + 5) + '"/><sheetData>' + body + '</sheetData>' + (o.after || '') + '</worksheet>';
}

const STYLES = '<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2">'
  + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0"><alignment horizontal="left"/></xf></cellXfs></styleSheet>';

function makeXlsx(o) {
  const files = {
    '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets/></workbook>',
  };
  if (!o.noStyles) files['xl/styles.xml'] = STYLES;
  for (const [n, s] of Object.entries(o.sheets)) files['xl/worksheets/' + n + '.xml'] = s;
  if (o.rels) for (const [n, s] of Object.entries(o.rels)) files['xl/worksheets/_rels/' + n + '.xml.rels'] = s;
  files['docProps/pad.txt'] = 'x'.repeat(o.pad || 900);   // keep the zip over the 1000-byte sanity floor
  return zipStored(files);
}

/** a unit payload exactly like sharepoint_push.buildRowValues produces: {values:[14], urls} */
function unit(id, over) {
  const o = over || {};
  const active = o.active === true;
  const v = ['CARR', id, 'BOX', 'VOLVO', active ? 'ACTIVE' : 'UNAVAILABLE', active ? '' : 'WAITING', active ? '' : 'ENGINE',
    '', '', '', o.k != null ? o.k : (active ? '' : 'LATEST 11/19 - waiting on parts'), active ? '' : 'ACME', active ? '' : '11/1/2026', active ? '' : '18'];
  return { values: v, urls: active ? {} : (o.urls || {}) };
}

module.exports = { zipStored, makeXlsx, sheetXml, dataRowXml, headerRowXml, unit, istr, STYLES };
