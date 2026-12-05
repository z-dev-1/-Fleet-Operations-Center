// Edit equivalence: the baseline (HEAD before the refactor) spPushWorksheet and the new
// editWorkbook (Node, shared sp_push_script.js) must produce byte-identical workbooks.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
const require = createRequire(import.meta.url);
const fx = require('./fixtures/sp/build');
const { editWorkbook, verifyBuffer } = require('../src/grasp/xlsx_edit');

const BASELINE_SRC = fs.readFileSync(path.join(__dirname, 'fixtures', 'sp_push_script.baseline.js'), 'utf8');
const baselinePush = new Function('fetch', 'console', BASELINE_SRC + '\n;return spPushWorksheet;');

async function runBaseline(buf, sheets) {
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  let put = null;
  const fakeFetch = async (url, opts) => {
    if (opts && opts.method === 'PUT') { put = opts.body; return { ok: true, status: 200 }; }
    return { ok: true, status: 200, arrayBuffer: async () => ab };
  };
  const fn = baselinePush(fakeFetch, { log() {} });
  const res = await fn({ filePath: '/sites/X/Docs/a.xlsx', sheets, digest: 'd' });
  return { res, put: put ? Buffer.from(put) : null };
}

// remove lines that differ by design (download/upload/dry run transport lines)
const cleanLog = (l) => l.filter((x) => !/^Downloading:|^Downloaded |^DRY RUN|^Upload/.test(x));

function entriesOf(zipBuf) {
  const out = {}; let i = 0;
  while (i < zipBuf.length - 4) {
    if (zipBuf.readUInt32LE(i) === 0x04034b50) {
      const method = zipBuf.readUInt16LE(i + 8); const cs = zipBuf.readUInt32LE(i + 18);
      const nl = zipBuf.readUInt16LE(i + 26); const el = zipBuf.readUInt16LE(i + 28);
      const name = zipBuf.slice(i + 30, i + 30 + nl).toString(); const st = i + 30 + nl + el;
      const data = zipBuf.slice(st, st + cs);
      out[name] = method === 8 ? zlib.inflateRawSync(data) : data;
      i = st + cs;
    } else i++;
  }
  return out;
}

const hdr = (n) => ({ headerRow: n });
const rows = (arr) => arr.map(([r, id, e, s]) => fx.dataRowXml(r, id, e, s)).join('');
const gap = (r) => '<row r="' + r + '" spans="1:14"/>';

const HL_AFTER = '<mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells><hyperlinks><hyperlink ref="H17" r:id="rId1"/></hyperlinks>';
const RELS = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://old/x" TargetMode="External"/></Relationships>';

const longK = 'LATEST 11/19 - ' + 'waiting on a long vendor reply '.repeat(3);
const links = { H: 'https://aap/wr1', I: 'https://offsite/1', J: 'https://sf/1' };

const CASES = {
  'header row 16, update/new/orphan/dup/gap': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ headerRow: 16, rows: rows([[17, 'U1'], [18, 'U2'], [19, 'ORPHAN'], [20, 'U1'], [22, 'U3']]) + gap(21) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('U1'), fx.unit('U2', { active: true }), fx.unit('U4')] }],
    upload: true,
  },
  'header at row 14 (config hint 16)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ headerRow: 14, rows: rows([[15, 'A1'], [16, 'A2']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('A1'), fx.unit('A3')] }],
    upload: true,
  },
  'merged banner above the header': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ headerRow: 16, merged: true, rows: rows([[17, 'M1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('M1')] }],
    upload: true,
  },
  'K over 40 chars with existing and missing styles': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'S1', {}, '1'], [18, 'S2']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('S1', { k: longK }), fx.unit('S2', { k: 'multi\nline' }), fx.unit('S3', { k: longK })] }],
    upload: true,
  },
  'K over 40 chars, no styles.xml': {
    xlsx: () => fx.makeXlsx({ noStyles: true, sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'N1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('N1', { k: longK })] }],
    upload: true,
  },
  'H/I/J links with existing hyperlinks and rels': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'L1'], [18, 'L2']]), after: HL_AFTER }) }, rels: { sheet1: RELS } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('L1', { urls: links }), fx.unit('L2', { urls: { H: 'https://aap/wr2' } }), fx.unit('L3', { urls: links })] }],
    upload: true,
  },
  'links, no rels file, no mergeCells': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'L1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'T', units: [fx.unit('L1', { urls: links })] }],
    upload: true,
  },
  'two sheets, one missing worksheet (sheet error, still uploads)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'P1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('P1'), fx.unit('P2')] }, { sheetName: 'sheet9', headerRow: 16, carrierCode: 'B', units: [fx.unit('Q1')] }],
    upload: true,
  },
  'missing header on one sheet (sheet error, still uploads)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'P1']]) }), sheet2: fx.sheetXml({ noHeader: true, rows: rows([[3, 'Z']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('P1x')] }, { sheetName: 'sheet2', headerRow: 16, carrierCode: 'B', units: [fx.unit('Q1')] }],
    upload: true,
  },
  'every sheet missing (no upload)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'P1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet8', headerRow: 16, carrierCode: 'A', units: [fx.unit('P1')] }, { sheetName: 'sheet9', headerRow: 16, carrierCode: 'B', units: [fx.unit('Q1')] }],
    upload: false,
  },
  'every sheet missing its header (no upload)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ noHeader: true, rows: rows([[3, 'P1']]) }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('P1')] }],
    upload: false,
  },
  'no change (no upload)': {
    xlsx: () => fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: '' }) } }),
    sheets: () => [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [] }],
    upload: false,
  },
};

describe('baseline vs new edit: byte equivalence on fixtures', () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(name, async () => {
      const buf = c.xlsx();
      const base = await runBaseline(buf, c.sheets());
      const neu = await editWorkbook(buf, { sheets: c.sheets(), quiet: false });
      expect(!!base.put).toBe(c.upload);
      expect(!!neu.newZip).toBe(c.upload);
      expect(neu.results.pushed).toBe(base.res.pushed);
      expect(neu.results.updated).toBe(base.res.updated);
      expect(neu.results.removed).toBe(base.res.removed);
      expect(neu.results.errors).toBe(base.res.errors);
      expect(cleanLog(neu.results.log)).toEqual(cleanLog(base.res.log));
      if (c.upload) {
        const nz = Buffer.from(neu.newZip);
        expect(nz.equals(base.put)).toBe(true);                       // whole zip bytes
        const eb = entriesOf(base.put); const en = entriesOf(nz);
        expect(Object.keys(en)).toEqual(Object.keys(eb));
        for (const k of Object.keys(eb)) expect(en[k].equals(eb[k])).toBe(true);   // every inflated entry
      }
    });
  }

  it('top section rows (above and at the header) are byte-identical after the edit', async () => {
    const buf = fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'U1'], [18, 'GONE']]) }) } });
    const before = entriesOf(buf)['xl/worksheets/sheet1.xml'].toString();
    const neu = await editWorkbook(buf, { sheets: [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('U1'), fx.unit('U9')] }] });
    const after = entriesOf(Buffer.from(neu.newZip))['xl/worksheets/sheet1.xml'].toString();
    const top = (x) => (x.match(/<row\b[^>]*\br="(\d+)"[\s\S]*?<\/row>/g) || []).filter((r) => +r.match(/\br="(\d+)"/)[1] <= 16).join('');
    expect(top(after)).toBe(top(before));
    expect(top(after)).toContain('COUNTIF(L2:L15,L2)');
  });
});

describe('quiet mode keeps cell text and unit ids out of the log', () => {
  it('emits count lines only', async () => {
    const buf = fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'SECRETUNIT1'], [18, 'OLDUNIT']]) }) } });
    const neu = await editWorkbook(buf, { sheets: [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('SECRETUNIT1'), fx.unit('SECRETUNIT2')] }] });
    const text = neu.results.log.join('\n');
    expect(text).not.toMatch(/SECRETUNIT|OLDUNIT|ACME|WAITING|\/sites\//);
    expect(text).toMatch(/\[sheet sheet1\] updated=1 new=1 removed=1 deduped=0/);
    expect(text).toMatch(/Existing: 2 units/);
  });
  it('an exception inside the edit becomes errors++ with no exception text', async () => {
    const r = await editWorkbook(Buffer.from('not a zip at all, long enough? no'), { sheets: [{ sheetName: 'sheet1', headerRow: 16, units: [fx.unit('U1')] }] });
    expect(r.newZip).toBeNull();
    expect(r.results.errors).toBeGreaterThan(0);
  });
});

describe('pooled buffers', () => {
  it('a Buffer view with a nonzero byteOffset edits the same as a fresh one', async () => {
    const buf = fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'U1']]) }) } });
    const big = Buffer.alloc(buf.length + 37); buf.copy(big, 37);
    const view = big.subarray(37);
    expect(view.byteOffset).toBeGreaterThan(0);
    const cfg = () => ({ sheets: [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('U1'), fx.unit('U2')] }] });
    const a = await editWorkbook(view, cfg());
    const b = await editWorkbook(buf, cfg());
    expect(Buffer.from(a.newZip).equals(Buffer.from(b.newZip))).toBe(true);
  });
});

describe('verifyBuffer', () => {
  it('finds expected ids in an edited workbook', async () => {
    const buf = fx.makeXlsx({ sheets: { sheet1: fx.sheetXml({ rows: rows([[17, 'U1']]) }) } });
    const neu = await editWorkbook(buf, { sheets: [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', units: [fx.unit('U1'), fx.unit('U2')] }] });
    const v = await verifyBuffer(Buffer.from(neu.newZip), { sheets: [{ sheetName: 'sheet1', headerRow: 16, carrierCode: 'A', expectedIds: ['U1', 'U2'] }] });
    expect(v.ok).toBe(true);
    expect(v.sheets[0].dataRows).toBe(2);
  });
});
