'use strict';
/**
 * src/grasp/xlsx_edit.js - runs the SAME edit code as the browser path, in Node.
 *
 * src/scrapers/sp_push_script.js is injected as text into a BrowserWindow, so it cannot be
 * required. We load its source with new Function() and call spEditWorkbook / spVerifyBuffer.
 * One copy of the edit logic means header detection, wrap style, hyperlinks and the
 * top-section guard cannot drift between transports.
 */
const fs = require('fs');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, '..', 'scrapers', 'sp_push_script.js');
let _fns = null;

function _load() {
  if (_fns) return _fns;
  if (typeof DecompressionStream === 'undefined' || typeof CompressionStream === 'undefined') {
    const e = new Error('GRASP_INIT_FAILED: DecompressionStream/CompressionStream not available');
    e.code = 'GRASP_INIT_FAILED';
    throw e;
  }
  const src = fs.readFileSync(SCRIPT_PATH, 'utf8');
  _fns = new Function(src + '\n;return { spEditWorkbook, spVerifyBuffer, __spSheetsOf };')();
  return _fns;
}

// A Node Buffer may be a view into a shared pool (nonzero byteOffset). parseZip uses new DataView(ab).
function toArrayBuffer(buf) {
  if (buf instanceof ArrayBuffer) return buf;
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

/**
 * editWorkbook(buf, {sheets, quiet?, ...}) -> { results, newZip, changed }
 * Never throws for edit problems: an exception becomes errors++ with newZip null (SP_EDIT_FAILED,
 * generic log line, no exception text).
 */
async function editWorkbook(buf, config) {
  const fns = _load();
  const results = { pushed: 0, updated: 0, removed: 0, errors: 0, log: [] };
  const log = (m) => { results.log.push(m); };
  const cfg = Object.assign({ quiet: true }, config);
  const sheets = fns.__spSheetsOf(cfg);
  if (!sheets || !sheets.length) { log('No sheets to process.'); return { results, newZip: null, changed: false }; }
  try {
    return await fns.spEditWorkbook(toArrayBuffer(buf), cfg, results, log);
  } catch (_) {
    results.errors++;
    log('ERROR: SP_EDIT_FAILED (edit threw)');
    return { results, newZip: null, changed: true };
  }
}

/** verifyBuffer(buf, {sheets}) -> same object spVerifyWorkbook returns. */
async function verifyBuffer(buf, config) {
  const fns = _load();
  const out = { ok: false, downloadedBytes: 0, sheets: [], errors: [], log: [] };
  const log = (m) => { out.log.push(m); };
  if (!config || !config.sheets || !config.sheets.length) { out.errors.push('no sheets to verify'); return out; }
  try {
    return await fns.spVerifyBuffer(toArrayBuffer(buf), config, out, log);
  } catch (_) {
    out.errors.push('verify exception');
    return out;
  }
}

module.exports = { editWorkbook, verifyBuffer, toArrayBuffer };
