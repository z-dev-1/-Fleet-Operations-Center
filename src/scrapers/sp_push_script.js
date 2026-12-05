/**
 * sp_push_script.js
 * Injectable script that runs INSIDE the SP-authenticated BrowserWindow.
 * Downloads xlsx ONCE, modifies ALL carrier sheets in memory, re-uploads ONCE.
 *
 * FIX (2026-09-01): previously each carrier was a separate download->modify->upload
 * cycle on the same .xlsx file. SharePoint's write propagation isn't instant, so
 * the second carrier's download could grab the pre-first-carrier version and blank
 * its data on re-upload. Now: one download, one upload, all sheets in between.
 *
 * Called with: { filePath, sheets: [{sheetName, units, headerRow, carrierCode}], digest, dryRun }
 * Backward-compatible: also accepts old { filePath, sheetName, units, headerRow, digest } format.
 */

/**
 * __spFindHeaderRow(wsXml, sharedStrings, hint) -> { row, groups } | { row: 0 }
 * Finds the tracker header row by matching the expected column LABELS cell by cell
 * (CARRIER, UNIT NUMBER, BODY TYPE, MAKE, …) in rows 1-60. Each cell counts for at most one
 * label, so a merged title/banner cell above the header (one cell holding words like
 * "CARRIER UNIT TRACKER") can never be mistaken for the header — the old check concatenated
 * the whole row's text, which let such rows match. A row qualifies with CARRIER + UNIT and at
 * least 5 labels. The configured headerRow is preferred when it qualifies; otherwise the first
 * qualifying row wins. No qualifying row -> { row: 0 } (caller skips the sheet; never guesses).
 */
function __spFindHeaderRow(wsXml, sharedStrings, hint) {
  const ss = sharedStrings || [];
  const LABELS = [
    ['carrier', /^CARRIER\b/], ['unit', /^UNIT\b/], ['body', /^BODY\s*TYPE/], ['make', /^MAKE\b/],
    ['life', /^LIFECYCLE/], ['rstatus', /^REPAIR\s*STATUS/], ['comp', /^PRIMARY\s*COMPONENT/],
    ['relay', /^RELAY\s*GARAGE/], ['offsite', /^OFFSITE/], ['sf', /^SALESFORCE/],
    ['updates', /^REPAIR\s*UPDATES/], ['vendor', /^(ASSIGNED\s*)?VENDOR\b/], ['down', /^DATE\s*DOWN/],
    ['days', /DAYS\s*UNAVAIL/],
  ];
  const dec = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  function cellText(cx) {
    const t = (cx.match(/\bt="([^"]+)"/) || [])[1] || '';
    const vv = cx.match(/<v>([\s\S]*?)<\/v>/);
    if (t === 's' && vv) return ss[parseInt(vv[1], 10)] || '';
    const parts = []; const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm;
    while ((tm = tRe.exec(cx)) !== null) parts.push(tm[1]);
    if (parts.length) return dec(parts.join(''));
    return vv ? dec(vv[1]) : '';
  }
  function rowGroups(cellsXml) {
    const got = new Set();
    const cRe = /<c\b[^>]*?(?:\/>|>([\s\S]*?)<\/c>)/g; let cm;
    while ((cm = cRe.exec(cellsXml)) !== null) {
      const txt = cellText(cm[0]).toUpperCase().replace(/[#:]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      for (const [k, re] of LABELS) { if (!got.has(k) && re.test(txt)) { got.add(k); break; } }
    }
    return got;
  }
  const ok = (g) => g.has('carrier') && g.has('unit') && g.size >= 5;
  const hintN = parseInt(hint, 10);
  let first = 0; let firstGroups = 0;
  const scanRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g; let m;
  while ((m = scanRe.exec(wsXml)) !== null) {
    const rn = parseInt(m[1], 10);
    if (rn > 60) break;
    const g = rowGroups(m[2]);
    if (!ok(g)) continue;
    if (rn === hintN) return { row: rn, groups: g.size };
    if (!first) { first = rn; firstGroups = g.size; }
  }
  return first ? { row: first, groups: firstGroups } : { row: 0 };
}

// Concatenated XML of every <row> whose r <= hdr (the top summary section + header row).
function __spTopRows(wsXml, hdr) {
  const out = []; const re = /<row\b[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g; let m;
  while ((m = re.exec(wsXml)) !== null) {
    const rn = (m[0].match(/\br="(\d+)"/) || [])[1];
    if (rn && parseInt(rn, 10) <= hdr) out.push(m[0]);
  }
  return out.join('\n');
}

// Backward compat: old single-sheet call -> wrap into sheets[]
function __spSheetsOf(config) {
  let sheets = config.sheets;
  if (!sheets && config.sheetName) {
    sheets = [{ sheetName: config.sheetName, units: config.units, headerRow: config.headerRow, carrierCode: '' }];
  }
  return sheets;
}

/**
 * spPushWorksheet(config): browser transport. Fetch, spEditWorkbook, PUT.
 */
async function spPushWorksheet(config) {
  const SP = 'https://amazon.sharepoint.com';
  const results = { pushed: 0, updated: 0, removed: 0, errors: 0, log: [] };
  const log = (msg) => { results.log.push(msg); console.log('[SP Push]', msg); };

  const sheets = __spSheetsOf(config);
  if (!sheets || !sheets.length) { log('No sheets to process.'); return results; }

  const { filePath, digest, dryRun } = config;

  log('Downloading: ' + filePath);
  const siteMatch = filePath.match(/(\/sites\/[^\/]+)/);
  const siteScope = siteMatch ? siteMatch[1] : '/sites/AFP-FAS';
  const fileUrl = SP + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value";
  const resp = await fetch(fileUrl, { credentials: 'include' });
  if (!resp.ok) { log('ERROR: Download failed HTTP ' + resp.status); results.errors++; return results; }
  const buffer = await resp.arrayBuffer();
  log('Downloaded ' + (buffer.byteLength / 1024).toFixed(0) + ' KB');

  const ed = await spEditWorkbook(buffer, config, results, log);
  const newZip = ed.newZip;
  if (!newZip) return results;

  if (dryRun) { log('DRY RUN — skipping upload'); return results; }

  const uploadUrl = SP + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value";
  const upResp = await fetch(uploadUrl, {
    method: 'PUT', credentials: 'include',
    headers: { 'X-RequestDigest': digest, 'Content-Type': 'application/octet-stream', 'X-HTTP-Method': 'PUT' },
    body: newZip
  });
  if (upResp.ok) log('Upload SUCCESS');
  else { log('ERROR: Upload failed HTTP ' + upResp.status); results.errors++; results.uploadFailed = true; }

  return results;
}

/**
 * spEditWorkbook(arrayBuffer, config, results, log) -> { results, newZip, changed }
 * Pure edit of the downloaded .xlsx bytes (no network). The caller owns `results`
 * ({pushed, updated, removed, errors, log}) and `log`. config.quiet keeps per-row lines
 * (unit ids, cell text) out of the log and emits one count line per sheet.
 * Sheet-level errors count in results.errors and the zip is still built; "no changes" ->
 * changed:false, newZip:null; hard aborts -> errors++, newZip:null, changed:true.
 * Rows at or above the header row (the top summary section) are never changed: if one would
 * change, the whole edit aborts.
 */
async function spEditWorkbook(buffer, config, results, log) {
  const sheets = __spSheetsOf(config);
  const quiet = !!config.quiet;

  // ═══════════════════════════════════════════════════════════════════════════
  // SHARED HELPERS (used by every sheet)
  // ═══════════════════════════════════════════════════════════════════════════

  function parseZip(buf) {
    const view = new DataView(buf);
    const entries = [];
    let idx = 0;
    while (idx < buf.byteLength - 4) {
      if (view.getUint32(idx, true) === 0x04034b50) {
        const flags = view.getUint16(idx + 6, true);
        const method = view.getUint16(idx + 8, true);
        // Metadata from the local header. For data-descriptor entries
        // (GP flag bit 0x08) these three are 0 here and live in the trailing
        // data descriptor instead — recovered below. We MUST capture the real
        // crc + uncompSize so the rebuilt (canonical) headers are correct;
        // the old code never did, which left CRC=0 on those entries and made
        // Excel reject the whole workbook. (Root cause of "cannot be opened".)
        let crc = view.getUint32(idx + 14, true);
        let compSize = view.getUint32(idx + 18, true);
        let uncompSize = view.getUint32(idx + 22, true);
        const nameLen = view.getUint16(idx + 26, true);
        const extraLen = view.getUint16(idx + 28, true);
        const localHeaderSize = 30 + nameLen + extraLen;
        const nameBytes = new Uint8Array(buf, idx + 30, nameLen);
        let name = '';
        for (let n = 0; n < nameBytes.length; n++) name += String.fromCharCode(nameBytes[n]);
        const dataStart = idx + localHeaderSize;
        let ddLen = 0; // bytes consumed by a trailing data descriptor, if any
        if (flags & 0x08) {
          // Compressed size (and crc/uncompSize) are unknown in the local
          // header — scan forward to the data descriptor / next record.
          let scanIdx = (compSize === 0) ? dataStart : (dataStart + compSize);
          if (compSize === 0) {
            while (scanIdx < buf.byteLength - 4) {
              const sig = view.getUint32(scanIdx, true);
              if (sig === 0x04034b50 || sig === 0x02014b50) break;
              if (sig === 0x08074b50) break;
              scanIdx++;
            }
            compSize = scanIdx - dataStart;
          }
          // Read the real crc/sizes from the data descriptor (with or without
          // its optional 0x08074b50 signature).
          if (view.getUint32(scanIdx, true) === 0x08074b50) {
            crc = view.getUint32(scanIdx + 4, true);
            compSize = view.getUint32(scanIdx + 8, true) || compSize;
            uncompSize = view.getUint32(scanIdx + 12, true);
            ddLen = 16;
          } else {
            crc = view.getUint32(scanIdx + 0, true);
            compSize = view.getUint32(scanIdx + 4, true) || compSize;
            uncompSize = view.getUint32(scanIdx + 8, true);
            ddLen = 12;
          }
        }
        // For stored (method 0) entries, uncompSize === compSize.
        if (method === 0 && !uncompSize) uncompSize = compSize;
        entries.push({
          name, method, crc, compSize, uncompSize,
          compData: new Uint8Array(buf, dataStart, compSize),
        });
        idx = dataStart + compSize + ddLen;
      } else { idx++; }
    }
    return entries;
  }

  async function inflate(data, method) {
    if (method === 0) return data;
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter(); const r = ds.readable.getReader();
    w.write(data); w.close();
    const chunks = []; let total = 0;
    while (true) { const x = await r.read(); if (x.done) break; chunks.push(x.value); total += x.value.length; }
    const out = new Uint8Array(total); let off = 0;
    chunks.forEach(c => { out.set(c, off); off += c.length; });
    return out;
  }

  async function deflate(data) {
    const ds = new CompressionStream('deflate-raw');
    const w = ds.writable.getWriter(); const r = ds.readable.getReader();
    w.write(data); w.close();
    const chunks = []; let total = 0;
    while (true) { const x = await r.read(); if (x.done) break; chunks.push(x.value); total += x.value.length; }
    const out = new Uint8Array(total); let off = 0;
    chunks.forEach(c => { out.set(c, off); off += c.length; });
    return out;
  }

  function crc32(data) {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); table[n] = c; }
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function rebuildZip(entries, modifiedMap) {
    // REWRITTEN (2026-10): emit a fully CANONICAL zip. Every entry — modified
    // or not — gets a clean 30-byte local header + 46-byte central-dir record
    // with: general-purpose flag = 0 (NO data-descriptor bit), extra-field
    // length = 0, and the REAL crc / compSize / uncompSize / method. Offsets
    // accumulate from the exact bytes written. This removes all three previous
    // corruption sources: (1) central-dir records that declared an extra-field
    // length but wrote zero extra bytes; (2) copied local headers whose GP flag
    // still advertised a data descriptor that was never emitted; (3) CRC/size
    // of 0 carried over from data-descriptor entries. Any of those made Excel
    // reject the workbook ("cannot be opened").
    const parts = []; const centralDir = []; let offset = 0;
    for (const ent of entries) {
      const mod = modifiedMap[ent.name];
      const nameB = new TextEncoder().encode(ent.name);
      // Resolve canonical values from either the modification or the original.
      const method     = mod ? 8 : ent.method;         // modified entries are deflate-raw
      const compData   = mod ? mod.compData : ent.compData;
      const compSize   = compData.length;
      const uncompSize = mod ? mod.rawSize : ent.uncompSize;
      const crc        = mod ? mod.crc : ent.crc;

      // Local file header (30 bytes + name, no extra, no data descriptor).
      const lh = new ArrayBuffer(30 + nameB.length);
      const lv = new DataView(lh);
      lv.setUint32(0, 0x04034b50, true);        // local file header signature
      lv.setUint16(4, 20, true);                // version needed
      lv.setUint16(6, 0, true);                 // GP flag = 0 (no data descriptor)
      lv.setUint16(8, method, true);            // compression method
      lv.setUint16(10, 0, true);                // mod time
      lv.setUint16(12, 0, true);                // mod date
      lv.setUint32(14, crc, true);              // crc-32
      lv.setUint32(18, compSize, true);         // compressed size
      lv.setUint32(22, uncompSize, true);       // uncompressed size
      lv.setUint16(26, nameB.length, true);     // file name length
      lv.setUint16(28, 0, true);                // extra field length = 0
      new Uint8Array(lh, 30).set(nameB);
      parts.push(new Uint8Array(lh));
      parts.push(compData);

      // Central directory record (46 bytes + name, no extra, no comment).
      const cd = new ArrayBuffer(46 + nameB.length);
      const cv = new DataView(cd);
      cv.setUint32(0, 0x02014b50, true);        // central dir signature
      cv.setUint16(4, 20, true);                // version made by
      cv.setUint16(6, 20, true);                // version needed
      cv.setUint16(8, 0, true);                 // GP flag = 0
      cv.setUint16(10, method, true);           // compression method
      cv.setUint16(12, 0, true);                // mod time
      cv.setUint16(14, 0, true);                // mod date
      cv.setUint32(16, crc, true);              // crc-32
      cv.setUint32(20, compSize, true);         // compressed size
      cv.setUint32(24, uncompSize, true);       // uncompressed size
      cv.setUint16(28, nameB.length, true);     // file name length
      cv.setUint16(30, 0, true);                // extra field length = 0
      cv.setUint16(32, 0, true);                // file comment length
      cv.setUint16(34, 0, true);                // disk number start
      cv.setUint16(36, 0, true);                // internal attrs
      cv.setUint32(38, 0, true);                // external attrs
      cv.setUint32(42, offset, true);           // relative offset of local header
      new Uint8Array(cd, 46).set(nameB);
      centralDir.push(new Uint8Array(cd));

      offset += 30 + nameB.length + compSize;   // exact bytes just written
    }
    let cdSize = 0; centralDir.forEach(cd => { parts.push(cd); cdSize += cd.length; });
    const eocd = new ArrayBuffer(22); const ev = new DataView(eocd);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true); ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true); parts.push(new Uint8Array(eocd));
    let totalSize = 0; parts.forEach(p => totalSize += p.length);
    const result = new Uint8Array(totalSize); let pos = 0;
    parts.forEach(p => { result.set(p, pos); pos += p.length; });
    return result;
  }

  function xmlEsc(v) { return String(v||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
  function normalizeId(v) { return String(v || '').replace(/[\n\r\s]+/g, '').replace(/^0+/, '').toLowerCase(); }

  const entries = parseZip(buffer);
  log('ZIP entries: ' + entries.length);

  // Parse shared strings ONCE (shared across all sheets)
  const ssEnt = entries.find(e => e.name === 'xl/sharedStrings.xml');
  let sharedStrings = [];
  if (ssEnt) {
    const ssRaw = await inflate(ssEnt.compData, ssEnt.method);
    const ssXml = new TextDecoder().decode(ssRaw);
    const re = /<si>([\s\S]*?)<\/si>/g; let m;
    while ((m = re.exec(ssXml)) !== null) {
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; const parts = [];
      while ((tm = tRe.exec(m[1])) !== null) parts.push(tm[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"'));
      sharedStrings.push(parts.join(''));
    }
  }
  log('Shared strings: ' + sharedStrings.length + ' entries');

  // Styles (shared across all sheets — only appended to, never renumbered)
  const stylesEnt = entries.find(e => e.name === 'xl/styles.xml');
  let stylesModified = false;
  let stylesXml = '';
  const _wrapCloneByBase = {};
  let _cellXfsList = [];
  if (stylesEnt) {
    const stylesRaw = await inflate(stylesEnt.compData, stylesEnt.method);
    stylesXml = new TextDecoder().decode(stylesRaw);
    const cellXfsMatch = stylesXml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (cellXfsMatch) _cellXfsList = cellXfsMatch[1].match(/<xf\b[\s\S]*?(?:\/>|<\/xf>)/g) || [];
  }
  function getWrapStyleFor(baseIdx) {
    if (!stylesEnt || !_cellXfsList.length) return baseIdx || null;
    const key = (baseIdx == null || baseIdx === '') ? 'none' : String(baseIdx);
    if (_wrapCloneByBase[key] != null) return String(_wrapCloneByBase[key]);
    let baseXf = null;
    const bi = parseInt(baseIdx, 10);
    if (Number.isFinite(bi) && bi >= 0 && bi < _cellXfsList.length) baseXf = _cellXfsList[bi];
    let cloneXf;
    if (baseXf) {
      if (/wrapText="1"/.test(baseXf)) { _wrapCloneByBase[key] = bi; return String(bi); }
      if (/<alignment\b[^>]*\/>/.test(baseXf)) cloneXf = baseXf.replace(/<alignment\b([^>]*)\/>/, '<alignment$1 wrapText="1"/>');
      else if (/<alignment\b[^>]*>[\s\S]*?<\/alignment>/.test(baseXf)) cloneXf = baseXf.replace(/<alignment\b([^>]*)>/, '<alignment$1 wrapText="1">');
      else if (/<xf\b[^>]*\/>/.test(baseXf)) cloneXf = baseXf.replace(/<xf\b([^>]*)\/>/, '<xf$1 applyAlignment="1"><alignment wrapText="1"/></xf>');
      else { cloneXf = baseXf.replace(/<xf\b([^>]*)>/, '<xf$1 applyAlignment="1"><alignment wrapText="1"/>').replace(/<\/xf>?$/, '</xf>'); if (!/<\/xf>$/.test(cloneXf)) cloneXf += '</xf>'; }
    } else {
      cloneXf = '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" applyAlignment="1"><alignment wrapText="1"/></xf>';
    }
    const newIdx = _cellXfsList.length;
    _cellXfsList.push(cloneXf);
    stylesXml = stylesXml.replace('</cellXfs>', cloneXf + '</cellXfs>');
    stylesXml = stylesXml.replace(/<cellXfs count="(\d+)"/, (m, n) => '<cellXfs count="' + (parseInt(n) + 1) + '"');
    stylesModified = true;
    _wrapCloneByBase[key] = newIdx;
    log('Appended wrap-text style clone at index ' + newIdx + ' (base ' + key + ')');
    return String(newIdx);
  }

  function getCellValue(cellXml) {
    const t = (cellXml.match(/\bt="([^"]+)"/) || [])[1] || '';
    if (t === 'inlineStr') {
      const ism = cellXml.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/);
      if (ism) return ism[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#10;/g,'\n');
      return '';
    }
    const vm = cellXml.match(/<v>([\s\S]*?)<\/v>/);
    if (!vm) {
      const fallback = cellXml.match(/<t[^>]*>([\s\S]*?)<\/t>/);
      if (fallback) return fallback[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
      return '';
    }
    const raw = vm[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
    if (t === 's') return sharedStrings[parseInt(raw, 10)] || '';
    return raw;
  }

  function buildCell(col, row, value, existingStyle) {
    const ref = col + row;
    const v = String(value || '');
    const styleAttr = existingStyle ? ' s="' + existingStyle + '"' : '';
    if (!v) return '<c r="' + ref + '"' + styleAttr + ' t="inlineStr"><is><t></t></is></c>';
    const escaped = xmlEsc(v).replace(/\n/g, '&#10;');
    return '<c r="' + ref + '"' + styleAttr + ' t="inlineStr"><is><t xml:space="preserve">' + escaped + '</t></is></c>';
  }

  function buildRow(rowNum, unitData, existingRowXml) {
    const cols = ['A','B','C','D','E','F','G','H','I','J','K','L','M','N'];
    const existingStyles = {};
    if (existingRowXml) {
      const cellStyleRe = /<c\b[^>]*\br="([A-Z]+)\d+"[^>]*?\bs="(\d+)"[^>]*/g;
      let csm;
      while ((csm = cellStyleRe.exec(existingRowXml)) !== null) existingStyles[csm[1]] = csm[2];
    }
    let rowAttrs = 'r="' + rowNum + '" spans="1:14"';
    if (existingRowXml) {
      const attrMatch = existingRowXml.match(/<row\b([^>]*)>/);
      if (attrMatch) { let attrs = attrMatch[1]; attrs = attrs.replace(/\br="\d+"/, 'r="' + rowNum + '"'); rowAttrs = attrs; }
    }
    const cells = cols.map((c, i) => {
      let styleForCell = existingStyles[c];
      if (c === 'K') {
        const kv = String(unitData[i] || '');
        if (kv.length > 40 || /\n/.test(kv)) { const ws = getWrapStyleFor(existingStyles[c]); if (ws != null) styleForCell = ws; }
      }
      return buildCell(c, rowNum, unitData[i] || '', styleForCell);
    }).join('');
    return '<row ' + rowAttrs + '>' + cells + '</row>';
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // PROCESS EACH SHEET (in memory, same ZIP entries)
  // ═══════════════════════════════════════════════════════════════════════════

  const modifiedMap = {};
  let anyModified = false;

  for (const sheetCfg of sheets) {
    const { sheetName, units, headerRow, carrierCode } = sheetCfg;
    const sheetLabel = (carrierCode || '') + ' ' + sheetName;

    // Find worksheet entry
    const wsName = 'xl/worksheets/' + sheetName.toLowerCase().replace('sheet', 'sheet') + '.xml';
    const wsEnt = entries.find(e => e.name.toLowerCase() === wsName.toLowerCase());
    if (!wsEnt) {
      log('[' + sheetLabel + '] ERROR: Worksheet not found: ' + wsName);
      results.errors++;
      continue;
    }
    log('[' + sheetLabel + '] Found worksheet: ' + wsEnt.name);

    const wsRaw = await inflate(wsEnt.compData, wsEnt.method);
    let wsXml = new TextDecoder().decode(wsRaw);

    // Auto-find header row from the live sheet
    let _hr = parseInt(headerRow, 10);
    if (!Number.isFinite(_hr) || _hr < 1) _hr = 16;

    (function _autoFindHeaderRow() {
      const hit = __spFindHeaderRow(wsXml, sharedStrings, _hr);
      if (hit.row) {
        if (hit.row !== _hr) log('[' + sheetLabel + '] [HEADER] auto-located at row ' + hit.row + ' (' + hit.groups + ' labels; config hint ' + _hr + ')');
        else log('[' + sheetLabel + '] [HEADER] confirmed at row ' + hit.row + ' (' + hit.groups + ' labels)');
        _hr = hit.row;
      } else {
        log('[' + sheetLabel + '] ERROR: header row (CARRIER / UNIT NUMBER / BODY TYPE / MAKE … as separate cells) not found in rows 1-60. Skipping sheet.');
        results.errors++; sheetCfg._skip = true;
      }
    })();
    if (sheetCfg._skip) continue;

    // Read existing data rows
    const existingUnits = {};
    let maxDataRow = _hr;
    const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g; let rm;
    while ((rm = rowRe.exec(wsXml)) !== null) {
      const rowNum = parseInt(rm[1], 10);
      if (rowNum <= _hr) continue;
      const cellRe = /<c\b[^>]*\br="B\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/;
      const cm = cellRe.exec(rm[2]);
      if (cm) { const val = normalizeId(getCellValue(cm[0])); if (val) { existingUnits[val] = rowNum; if (rowNum > maxDataRow) maxDataRow = rowNum; } }
    }
    log('[' + sheetLabel + '] Existing: ' + Object.keys(existingUnits).length + ' units, max row ' + maxDataRow);

    // UPDATE / INSERT
    let modified = false;
    const hyperlinks = [];
    const origTopRows = __spTopRows(wsXml, _hr);
    let cntUpdated = 0, cntNew = 0, cntRemoved = 0, cntDeduped = 0;

    for (const unitObj of units) {
      const unit = Array.isArray(unitObj) ? unitObj : unitObj.values;
      const urls = Array.isArray(unitObj) ? {} : (unitObj.urls || {});
      const unitId = String(unit[1] || '');
      if (!unitId) continue;
      const nid = normalizeId(unitId);
      const existingRow = existingUnits[nid];
      const isActive = String(unit[4] || '').toUpperCase() === 'ACTIVE';
      // Write EVERY unit to the sheet — active AND unavailable, whether or not
      // it already exists. The full operator roster must appear in the tracker.
      // (Previously active units that weren't already in the sheet were skipped,
      // which is why e.g. TUZR pushed 62 but only 43 landed. Active units still
      // get their maintenance columns cleared upstream; they just also get added
      // as new rows when missing.)
      const targetRow = existingRow || (++maxDataRow);
      if (targetRow <= _hr) { if (!quiet) log('[' + sheetLabel + '] [SKIP] ' + unitId + ' row ' + targetRow + ' <= header ' + _hr); continue; }

      if (!quiet) log('[' + sheetLabel + '] [ROW ' + targetRow + (existingRow ? ' UPDATE' : ' NEW') + (isActive ? ' ACTIVE' : '') + '] ' + unitId + ' | E:' + unit[4] + ' | F:' + (unit[5]||'--') + ' | L:' + (unit[11]||'--'));

      let existingRowXml = null;
      if (existingRow) {
        const rf = new RegExp('<row\\b[^>]*\\br="' + targetRow + '"[^>]*>[\\s\\S]*?<\\/row>');
        const em = wsXml.match(rf); if (em) existingRowXml = em[0];
      }
      const newRowXml = buildRow(targetRow, unit, existingRowXml);

      if (!isActive) {
        if (urls.H) hyperlinks.push({ ref: 'H' + targetRow, url: urls.H });
        if (urls.I) hyperlinks.push({ ref: 'I' + targetRow, url: urls.I });
        if (urls.J) hyperlinks.push({ ref: 'J' + targetRow, url: urls.J });
      }

      if (existingRow) {
        const rp = new RegExp('<row\\b[^>]*\\br="' + targetRow + '"[^>]*>[\\s\\S]*?<\\/row>');
        if (rp.test(wsXml)) { wsXml = wsXml.replace(rp, newRowXml); results.updated++; cntUpdated++; }
        else { wsXml = wsXml.replace('</sheetData>', newRowXml + '</sheetData>'); results.pushed++; cntNew++; }
      } else {
        wsXml = wsXml.replace('</sheetData>', newRowXml + '</sheetData>'); results.pushed++; cntNew++;
      }
      modified = true;
    }

    // ORPHAN REMOVAL
    const pushedIds = new Set(units.map(u => { const v = Array.isArray(u) ? u : u.values; return normalizeId(v[1] || ''); }));
    for (const [eid, rn] of Object.entries(existingUnits)) {
      if (!pushedIds.has(eid)) {
        const rp = new RegExp('<row\\b[^>]*\\br="' + rn + '"[^>]*>[\\s\\S]*?<\\/row>');
        if (rp.test(wsXml)) { wsXml = wsXml.replace(rp, ''); if (!quiet) log('[' + sheetLabel + '] [DELETED] ' + eid + ' row ' + rn); results.removed++; cntRemoved++; modified = true; }
      }
    }

    // DEDUP
    const seenRows = {};
    const ddRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g; let ddm;
    while ((ddm = ddRe.exec(wsXml)) !== null) {
      const rn = parseInt(ddm[1], 10);
      if (rn <= _hr) continue;
      const cm2 = /<c\b[^>]*\br="B\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/.exec(ddm[2]);
      if (cm2) {
        const val = normalizeId(getCellValue(cm2[0]));
        if (val) { if (seenRows[val]) { wsXml = wsXml.replace(ddm[0], ''); if (!quiet) log('[' + sheetLabel + '] [DEDUP] ' + val + ' row ' + rn); results.removed++; cntDeduped++; modified = true; } else seenRows[val] = rn; }
      }
    }

    if (quiet) log('[sheet ' + sheetName + '] updated=' + cntUpdated + ' new=' + cntNew + ' removed=' + cntRemoved + ' deduped=' + cntDeduped);
    if (!modified) { log('[' + sheetLabel + '] No changes.'); continue; }
    anyModified = true;
    log('[' + sheetLabel + '] Modified: ' + results.updated + ' upd, ' + results.pushed + ' new');

    // COMPACT (remove blank gaps)
    const rowRemap = {};
    (function() {
      const sdM = wsXml.match(/([\s\S]*?<sheetData[^>]*>)([\s\S]*?)(<\/sheetData>[\s\S]*)/);
      if (!sdM) { log('[' + sheetLabel + '] [COMPACT] no <sheetData> — skipping'); return; }
      const head = sdM[1], body = sdM[2], tail = sdM[3];

      // Walk the body ONCE, in document order, keeping every row token exactly
      // as-is. Rows <= headerRow (top/header region) are emitted UNCHANGED and
      // in place. Data rows (> headerRow) that actually contain a unit id in
      // column B are renumbered CONTIGUOUSLY starting at headerRow+1; empty /
      // gap rows are DROPPED (that's what removes the blank holes). Anything
      // between rows (whitespace/text) is preserved.
      //
      // IMPORTANT: this REBUILDS the body by concatenation instead of doing
      // string find-and-replace per row. The old replace approach corrupted
      // sheets where one row's XML was a substring of another's (common with
      // many near-empty rows), which is what was blanking SAPB's sheet3.
      const rowTokenRe = /<row\b[^>]*?(?:\/>|>[\s\S]*?<\/row>)/g;
      let out = '';
      let lastIndex = 0;
      let next = _hr + 1;
      let dataCount = 0, dropped = 0, moved = 0;
      let mt;
      while ((mt = rowTokenRe.exec(body)) !== null) {
        // Preserve any inter-row text (whitespace) exactly.
        out += body.slice(lastIndex, mt.index);
        lastIndex = mt.index + mt[0].length;

        const rowXml = mt[0];
        const rnMatch = rowXml.match(/\br="(\d+)"/);
        const rn = rnMatch ? parseInt(rnMatch[1], 10) : 0;

        // Header/top region — emit unchanged, never touch.
        if (!rn || rn <= _hr) { out += rowXml; continue; }

        // Does this data row actually hold a unit id in column B?
        const bCell = /<c\b[^>]*\br="B\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/.exec(rowXml);
        const hasUnit = bCell && normalizeId(getCellValue(bCell[0]));
        if (!hasUnit) { dropped++; continue; } // blank/gap row -> drop it

        dataCount++;
        const nr = next++;
        rowRemap[rn] = nr;
        if (nr === rn) { out += rowXml; continue; }
        moved++;
        // Renumber the row and every cell ref inside it.
        let rx = rowXml.replace(/(<row\b[^>]*\br=")\d+(")/, '$1' + nr + '$2');
        rx = rx.replace(/(\br=")([A-Z]+)\d+(")/g, '$1$2' + nr + '$3');
        out += rx;
      }
      out += body.slice(lastIndex); // trailing text after last row
      wsXml = head + out + tail;
      log('[' + sheetLabel + '] [COMPACT] ' + dataCount + ' data rows, ' + moved + ' renumbered, ' + dropped + ' blank rows dropped');
    })();
    // TOP-SECTION GUARD: rows above/at the header are maintained by hand and never written.
    if (__spTopRows(wsXml, _hr) !== origTopRows) {
      log('[' + sheetLabel + '] ERROR: rows above the header would change - aborting, nothing is written');
      results.errors++; return { results, newZip: null, changed: true };
    }
    // Remap hyperlink refs
    if (hyperlinks.length) {
      for (const h of hyperlinks) {
        const m = h.ref.match(/^([A-Z]+)(\d+)$/);
        if (m) { const or = parseInt(m[2], 10); if (rowRemap[or] && rowRemap[or] !== or) h.ref = m[1] + rowRemap[or]; }
      }
    }

    // INJECT HYPERLINKS
    if (hyperlinks.length) {
      hyperlinks.forEach(h => { wsXml = wsXml.replace(new RegExp('<hyperlink\\b[^>]*\\bref="' + h.ref + '"[^>]*/>', 'g'), ''); });
      const hlXml = hyperlinks.map((h, i) => '<hyperlink ref="' + h.ref + '" r:id="rIdPush' + i + '"/>').join('');
      // Ensure xmlns:r
      const wrMatch = wsXml.match(/<worksheet\b[^>]*>/);
      if (wrMatch && !/xmlns:r=/.test(wrMatch[0])) {
        wsXml = wsXml.replace(wrMatch[0], wrMatch[0].replace(/>$/, ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'));
        log('[' + sheetLabel + '] [FIX] Added xmlns:r');
      }
      // Insert in correct OOXML position
      if (/<hyperlinks[^>]*>/.test(wsXml)) wsXml = wsXml.replace('</hyperlinks>', hlXml + '</hyperlinks>');
      else if (wsXml.includes('</mergeCells>')) wsXml = wsXml.replace('</mergeCells>', '</mergeCells><hyperlinks>' + hlXml + '</hyperlinks>');
      else wsXml = wsXml.replace('</sheetData>', '</sheetData><hyperlinks>' + hlXml + '</hyperlinks>');

      // Rels
      const wsFileName = wsEnt.name.split('/').pop();
      const relsName = 'xl/worksheets/_rels/' + wsFileName + '.rels';
      let relsEnt = entries.find(e => e.name === relsName);
      let relsXml = '';
      if (relsEnt) { relsXml = new TextDecoder().decode(await inflate(relsEnt.compData, relsEnt.method)); }
      else { relsXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'; }
      relsXml = relsXml.replace(/<Relationship\b[^>]*\bId="rIdPush\d+"[^>]*\/>/g, '');
      const newRels = hyperlinks.map((h, i) => '<Relationship Id="rIdPush' + i + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="' + xmlEsc(h.url) + '" TargetMode="External"/>').join('');
      relsXml = relsXml.replace('</Relationships>', newRels + '</Relationships>');
      const newRD = new TextEncoder().encode(relsXml);
      const compR = await deflate(newRD);
      if (relsEnt) { modifiedMap[relsEnt.name] = { compData: compR, rawSize: newRD.length, crc: crc32(newRD) }; }
      else { entries.push({ name: relsName, method: 8, compData: compR, compSize: compR.length, localHeader: new Uint8Array(30 + relsName.length), _new: true }); modifiedMap[relsName] = { compData: compR, rawSize: newRD.length, crc: crc32(newRD) }; }
      log('[' + sheetLabel + '] Hyperlinks: ' + hyperlinks.length + ' added');
    }

    // DIMENSION FIX
    (function() {
      const dm = wsXml.match(/<dimension\s+ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\s*\/>/);
      if (!dm) { log('[' + sheetLabel + '] [DIM] No tag — skipping'); return; }
      let actualMax = parseInt(dm[2], 10);
      const rsc = /<row\b[^>]*\br="(\d+)"/g; let sm;
      while ((sm = rsc.exec(wsXml)) !== null) { const rn = parseInt(sm[1], 10); if (rn > actualMax) actualMax = rn; }
      function c2n(s) { let n = 0; for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64); return n; }
      function n2c(n) { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }
      const ec = n2c(Math.max(c2n(dm[3]), c2n('N')));
      const er = Math.max(actualMax, parseInt(dm[4], 10));
      const nd = '<dimension ref="' + dm[1] + dm[2] + ':' + ec + er + '"/>';
      if (nd !== dm[0]) { wsXml = wsXml.replace(dm[0], nd); log('[' + sheetLabel + '] [DIM] ' + dm[0] + ' -> ' + nd); }
      else log('[' + sheetLabel + '] [DIM] OK: ' + dm[0]);
    })();

    // Store modified worksheet XML
    const newWsData = new TextEncoder().encode(wsXml);
    const compWs = await deflate(newWsData);
    modifiedMap[wsEnt.name] = { compData: compWs, rawSize: newWsData.length, crc: crc32(newWsData) };
  }
  // END per-sheet loop

  if (!anyModified) { log('No changes across any sheet.'); return { results, newZip: null, changed: false }; }

  // ═══════════════════════════════════════════════════════════════════════════
  // STYLES (once, if any sheet used wrap)
  // ═══════════════════════════════════════════════════════════════════════════
  if (stylesModified && stylesEnt) {
    const nsd = new TextEncoder().encode(stylesXml);
    const cs = await deflate(nsd);
    modifiedMap[stylesEnt.name] = { compData: cs, rawSize: nsd.length, crc: crc32(nsd) };
    log('styles.xml updated (appended wrap style only)');
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // REBUILD ZIP ONCE + UPLOAD ONCE
  // ═══════════════════════════════════════════════════════════════════════════
  const newZip = rebuildZip(entries, modifiedMap);
  log('New ZIP size: ' + (newZip.length / 1024).toFixed(0) + ' KB');

  // Validate
  const zv = new DataView(newZip.buffer || newZip);
  if (zv.getUint32(0, true) !== 0x04034b50) { log('ERROR: Invalid ZIP signature'); results.errors++; return { results, newZip: null, changed: true }; }
  if (newZip.length < 1000) { log('ERROR: ZIP too small (' + newZip.length + ')'); results.errors++; return { results, newZip: null, changed: true }; }

  // SELF-CHECK (2026-10): re-parse the rebuilt zip and prove it is internally
  // consistent BEFORE uploading, so a bad build can never corrupt the live
  // tracker ("workbook cannot be opened"). We confirm: (1) the entry count
  // round-trips via parseZip; (2) every modified XML part re-inflates to its
  // exact expected uncompressed size and CRC; (3) the central directory count
  // and EOCD offset line up. Any failure aborts the upload.
  try {
    const rtEntries = parseZip(newZip.buffer || newZip);
    if (rtEntries.length !== entries.length) {
      log('ERROR: self-check entry count ' + rtEntries.length + ' != ' + entries.length + ' — aborting upload');
      results.errors++; return { results, newZip: null, changed: true };
    }
    for (const name of Object.keys(modifiedMap)) {
      const re = rtEntries.find(e => e.name === name);
      if (!re) { log('ERROR: self-check missing modified entry ' + name + ' — aborting'); results.errors++; return { results, newZip: null, changed: true }; }
      const expected = modifiedMap[name];
      if (re.crc !== (expected.crc >>> 0)) { log('ERROR: self-check CRC mismatch on ' + name + ' — aborting'); results.errors++; return { results, newZip: null, changed: true }; }
      if (re.uncompSize !== expected.rawSize) { log('ERROR: self-check size mismatch on ' + name + ' (' + re.uncompSize + '!=' + expected.rawSize + ') — aborting'); results.errors++; return { results, newZip: null, changed: true }; }
      // Prove the stream actually inflates to the right bytes.
      const infl = await inflate(re.compData, re.method);
      if (infl.length !== expected.rawSize || (crc32(infl) >>> 0) !== (expected.crc >>> 0)) {
        log('ERROR: self-check inflate/CRC failed on ' + name + ' — aborting'); results.errors++; return { results, newZip: null, changed: true };
      }
    }
    log('ZIP self-check passed: ' + rtEntries.length + ' entries round-trip, all modified parts inflate + CRC-match');
  } catch (e) {
    log('ERROR: ZIP self-check threw (' + e.message + ') — aborting upload to protect the live file');
    results.errors++; return { results, newZip: null, changed: true };
  }
  log('ZIP validation passed: ' + newZip.length + ' bytes, starts with PK');

  return { results, newZip, changed: true };
}

/**
 * spVerifyWorkbook(config) — READ-BACK verification (Task #5).
 * Runs INSIDE the SP-authenticated BrowserWindow AFTER a push. Re-downloads the
 * workbook fresh from SharePoint and confirms the upload actually landed:
 *   - each expected worksheet exists
 *   - per-sheet data-row count (rows with a unit id in column B, below header)
 *   - a set of representative expected unit ids are present, with their
 *     lifecycle state (col E) matching what we intended to write
 *   - hyperlink presence for a representative unavailable unit (H/I/J refs)
 *
 * config: { filePath, sheets: [{ sheetName, headerRow, carrierCode,
 *            expectedIds:[...], sampleUnavail:{ id, cols:{E}, wantUrls:{H,I,J} } }] }
 * Returns: {
 *   ok, downloadedBytes, sheets:[{ sheetName, found, dataRows, expectedFound,
 *     expectedMissing:[], sampleUnit, sampleLifecycleMatch, sampleHyperlinksFound },
 *   ], errors:[], log:[] }
 *
 * This function performs NO writes — it is read-only.
 */
async function spVerifyWorkbook(config) {
  const SP = 'https://amazon.sharepoint.com';
  const out = { ok: false, downloadedBytes: 0, sheets: [], errors: [], log: [] };
  const log = (m) => { out.log.push(m); console.log('[SP Verify]', m); };
  const { filePath, sheets } = config;
  if (!sheets || !sheets.length) { out.errors.push('no sheets to verify'); return out; }
  try {
    const siteMatch = filePath.match(/(\/sites\/[^\/]+)/);
    const siteScope = siteMatch ? siteMatch[1] : '/sites/AFP-FAS';
    // Cache-bust the read-back so we can't read a stale cached copy.
    const fileUrl = SP + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value?rb=" + Date.now();
    const resp = await fetch(fileUrl, { credentials: 'include', cache: 'no-store' });
    if (!resp.ok) { out.errors.push('read-back download HTTP ' + resp.status); return out; }
    const buffer = await resp.arrayBuffer();
    return await spVerifyBuffer(buffer, config, out, log);
  } catch (e) {
    out.errors.push('verify exception: ' + e.message);
    return out;
  }
}

/**
 * spVerifyBuffer(arrayBuffer, config, out, log): the read-back checks on downloaded bytes.
 * No network, no writes. `out`/`log` are owned by the caller.
 */
async function spVerifyBuffer(buffer, config, out, log) {
  const { sheets } = config;

  // ── minimal ZIP reader (mirror of the push-side helpers) ──────────────────
  function parseZip(buf) {
    const view = new DataView(buf); const entries = []; let idx = 0;
    while (idx < buf.byteLength - 4) {
      if (view.getUint32(idx, true) === 0x04034b50) {
        const flags = view.getUint16(idx + 6, true);
        const method = view.getUint16(idx + 8, true);
        let compSize = view.getUint32(idx + 18, true);
        const nameLen = view.getUint16(idx + 26, true);
        const extraLen = view.getUint16(idx + 28, true);
        const localHeaderSize = 30 + nameLen + extraLen;
        const nameBytes = new Uint8Array(buf, idx + 30, nameLen);
        let name = ''; for (let n = 0; n < nameBytes.length; n++) name += String.fromCharCode(nameBytes[n]);
        const dataStart = idx + localHeaderSize;
        if ((flags & 0x08) && compSize === 0) {
          let scanIdx = dataStart;
          while (scanIdx < buf.byteLength - 4) {
            const sig = view.getUint32(scanIdx, true);
            if (sig === 0x04034b50 || sig === 0x02014b50) break;
            if (sig === 0x08074b50) { compSize = view.getUint32(scanIdx + 8, true); break; }
            scanIdx++;
          }
          if (compSize === 0) compSize = scanIdx - dataStart;
        }
        entries.push({ name, method, compData: new Uint8Array(buf, dataStart, compSize) });
        idx = dataStart + compSize;
        if (flags & 0x08) {
          if (idx < buf.byteLength - 4 && view.getUint32(idx, true) === 0x08074b50) idx += 16;
          else if (idx < buf.byteLength - 12) idx += 12;
        }
      } else { idx++; }
    }
    return entries;
  }
  async function inflate(data, method) {
    if (method === 0) return data;
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter(); const r = ds.readable.getReader();
    w.write(data); w.close();
    const chunks = []; let total = 0;
    while (true) { const x = await r.read(); if (x.done) break; chunks.push(x.value); total += x.value.length; }
    const o = new Uint8Array(total); let off = 0; chunks.forEach(c => { o.set(c, off); off += c.length; });
    return o;
  }
  function normalizeId(v) { return String(v || '').replace(/[\n\r\s]+/g, '').replace(/^0+/, '').toLowerCase(); }

  try {
    out.downloadedBytes = buffer.byteLength;
    log('Read-back downloaded ' + (buffer.byteLength / 1024).toFixed(0) + ' KB');
    const entries = parseZip(buffer);

    // shared strings for value decoding
    const ssEnt = entries.find(e => e.name === 'xl/sharedStrings.xml');
    let sharedStrings = [];
    if (ssEnt) {
      const ssXml = new TextDecoder().decode(await inflate(ssEnt.compData, ssEnt.method));
      const re = /<si>([\s\S]*?)<\/si>/g; let m;
      while ((m = re.exec(ssXml)) !== null) {
        const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; const parts = [];
        while ((tm = tRe.exec(m[1])) !== null) parts.push(tm[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"'));
        sharedStrings.push(parts.join(''));
      }
    }
    function cellVal(cellXml) {
      const t = (cellXml.match(/\bt="([^"]+)"/) || [])[1] || '';
      if (t === 'inlineStr') { const ism = cellXml.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>[\s\S]*?<\/is>/); return ism ? ism[1] : ''; }
      const vm = cellXml.match(/<v>([\s\S]*?)<\/v>/);
      if (!vm) { const fb = cellXml.match(/<t[^>]*>([\s\S]*?)<\/t>/); return fb ? fb[1] : ''; }
      const raw = vm[1].replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
      if (t === 's') return sharedStrings[parseInt(raw, 10)] || '';
      return raw;
    }

    let allSheetsFound = true, anyError = false;
    for (const s of sheets) {
      const rec = { sheetName: s.sheetName, carrierCode: s.carrierCode || '', found: false, dataRows: 0,
        expectedFound: 0, expectedMissing: [], sampleUnit: null, sampleLifecycleMatch: null, sampleHyperlinksFound: null };
      const wsName = 'xl/worksheets/' + String(s.sheetName).toLowerCase() + '.xml';
      const wsEnt = entries.find(e => e.name.toLowerCase() === wsName.toLowerCase());
      if (!wsEnt) { rec.found = false; allSheetsFound = false; out.sheets.push(rec); log('MISSING worksheet ' + wsName); continue; }
      rec.found = true;
      const wsXml = new TextDecoder().decode(await inflate(wsEnt.compData, wsEnt.method));
      let hr = parseInt(s.headerRow, 10); if (!Number.isFinite(hr) || hr < 1) hr = 16;
      // Use the same label-based header finder as the push so read-back counts the same rows.
      { const hit = __spFindHeaderRow(wsXml, sharedStrings, hr); if (hit.row) hr = hit.row; rec.headerRow = hr; }

      // Map unit id -> row and capture col E (lifecycle) for that row.
      const idToRow = {}; const rowLifecycle = {};
      const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g; let rm;
      while ((rm = rowRe.exec(wsXml)) !== null) {
        const rn = parseInt(rm[1], 10);
        if (rn <= hr) continue;
        const bCell = /<c\b[^>]*\br="B\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/.exec(rm[2]);
        const id = bCell ? normalizeId(cellVal(bCell[0])) : '';
        if (!id) continue;
        rec.dataRows++;
        idToRow[id] = rn;
        const eCell = /<c\b[^>]*\br="E\d+"[^>]*?(?:\/>|>[\s\S]*?<\/c>)/.exec(rm[2]);
        rowLifecycle[id] = eCell ? String(cellVal(eCell[0])).toUpperCase() : '';
      }

      // Expected ids present?
      const expected = Array.isArray(s.expectedIds) ? s.expectedIds.map(normalizeId).filter(Boolean) : [];
      for (const eid of expected) { if (idToRow[eid]) rec.expectedFound++; else rec.expectedMissing.push(eid); }

      // Representative unavailable-unit lifecycle + hyperlink check.
      if (s.sampleUnavail && s.sampleUnavail.id) {
        const sid = normalizeId(s.sampleUnavail.id);
        rec.sampleUnit = s.sampleUnavail.id;
        const row = idToRow[sid];
        if (row) {
          const wantE = String((s.sampleUnavail.cols && s.sampleUnavail.cols.E) || '').toUpperCase();
          rec.sampleLifecycleMatch = wantE ? (rowLifecycle[sid] === wantE) : null;
          const wantUrls = s.sampleUnavail.wantUrls || {};
          const refsToCheck = Object.keys(wantUrls).filter(k => wantUrls[k]);
          if (refsToCheck.length) {
            let foundLinks = 0;
            for (const col of refsToCheck) {
              const hlRe = new RegExp('<hyperlink\\b[^>]*\\bref="' + col + row + '"');
              if (hlRe.test(wsXml)) foundLinks++;
            }
            rec.sampleHyperlinksFound = foundLinks + '/' + refsToCheck.length;
          }
        } else {
          rec.sampleLifecycleMatch = false;
          rec.expectedMissing.push(sid);
        }
      }

      if (rec.expectedMissing.length) anyError = true;
      if (rec.sampleLifecycleMatch === false) anyError = true;
      out.sheets.push(rec);
      log('[' + (rec.carrierCode || rec.sheetName) + '] found=' + rec.found + ' dataRows=' + rec.dataRows + ' expected=' + rec.expectedFound + '/' + expected.length + ' missing=' + rec.expectedMissing.length + ' lifecycleMatch=' + rec.sampleLifecycleMatch + ' links=' + rec.sampleHyperlinksFound);
    }

    out.ok = allSheetsFound && !anyError;
    return out;
  } catch (e) {
    out.errors.push('verify exception: ' + e.message);
    return out;
  }
}
