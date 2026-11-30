'use strict';
/**
 * sp_discover.js — Discover sheets + auto-detect header row from SharePoint Excel files
 * 
 * 1. Takes a SharePoint Excel URL or path
 * 2. Downloads the .xlsx
 * 3. Parses zip → reads xl/workbook.xml for sheet names
 * 4. Scans each sheet for header row (looks for known column patterns)
 */

const { BrowserWindow, session } = require('electron');
const logger = require('../utils/logger').createLogger('sp-discover');

const SP_ORIGIN = 'https://amazon.sharepoint.com';

// The REAL data-table header signature — the exact column titles of the
// tracker's data grid. Detection scores a row by how many of these it matches,
// so the fixed dashboard/summary block at the top of the sheet (which only has
// generic words like "CARRIER" / "In Service") can never outscore the true
// header band. "Distinctive" titles are ones that only appear in the real
// header (never in the summary block) — matching several of these is a strong,
// unambiguous signal we've found the right row.
const HEADER_TITLES = [
  'carrier', 'unit number', 'body type', 'make', 'lifecycle state',
  'repair status', 'primary component', 'relay garage', 'offsite shop event',
  'salesforce case', 'repair updates', 'assigned vendor', 'date downed',
  'days unavailable',
];
// Titles that do NOT appear in the top summary/dashboard block — matching these
// is the clincher that this is the data-table header, not a summary header.
const DISTINCTIVE_TITLES = [
  'unit number', 'body type', 'lifecycle state', 'repair status',
  'primary component', 'relay garage', 'offsite shop event', 'salesforce case',
  'repair updates', 'date downed', 'days unavailable',
];

/**
 * Extract server-relative file path from various SharePoint URL formats
 */
function extractFilePath(url) {
  // Format: https://amazon.sharepoint.com/:x:/r/sites/AFP-FAS/_layouts/15/Doc.aspx?sourcedoc=...&file=Name.xlsx
  const fileMatch = url.match(/[&?]file=([^&]+)/i);
  const siteMatch = url.match(/\/sites\/([^/]+)/);
  
  if (fileMatch && siteMatch) {
    const fileName = decodeURIComponent(fileMatch[1]);
    const site = siteMatch[1];
    // Try to extract folder from URL
    const folderMatch = url.match(/sourcedoc=%7B[^}]+%7D/i);
    // We need the actual path — try common locations
    return { site: '/sites/' + site, fileName, needsSearch: true };
  }

  // Format: /sites/AFP-FAS/Shared Documents/folder/file.xlsx
  if (url.includes('/sites/') && url.endsWith('.xlsx')) {
    const sitePart = url.match(/(\/sites\/[^/]+)/);
    return { site: sitePart ? sitePart[1] : '/sites/AFP-FAS', filePath: url, fileName: url.split('/').pop() };
  }

  // Format: full URL with path
  const pathMatch = url.match(/sharepoint\.com(\/sites\/[^?#]+\.xlsx)/i);
  if (pathMatch) {
    const fullPath = decodeURIComponent(pathMatch[1]);
    const sitePart = fullPath.match(/(\/sites\/[^/]+)/);
    return { site: sitePart ? sitePart[1] : '/sites/AFP-FAS', filePath: fullPath, fileName: fullPath.split('/').pop() };
  }

  return { error: 'Could not parse SharePoint URL. Paste a direct link to an .xlsx file.' };
}

/**
 * Search for a file by name on the SharePoint site
 */
async function findFileOnSite(win, site, fileName) {
  const searchUrl = SP_ORIGIN + site + "/_api/web/GetFolderByServerRelativeUrl('" + site + "/Shared Documents')/Files?$filter=Name eq '" + fileName.replace(/'/g, "''") + "'&$select=ServerRelativeUrl,Name";
  
  let result = await win.webContents.executeJavaScript(`
    fetch("${searchUrl}", { credentials: 'include', headers: { 'Accept': 'application/json;odata=verbose' } })
      .then(r => r.json())
      .then(d => d.d && d.d.results ? d.d.results.map(f => f.ServerRelativeUrl) : [])
      .catch(e => ({ error: e.message }))
  `);

  if (result && result.length) return result[0];

  // Try recursive search
  const searchUrl2 = SP_ORIGIN + site + "/_api/search/query?querytext='" + encodeURIComponent(fileName) + "'&selectproperties='Path,Title'&rowlimit=5";
  result = await win.webContents.executeJavaScript(`
    fetch("${searchUrl2}", { credentials: 'include', headers: { 'Accept': 'application/json;odata=verbose' } })
      .then(r => r.json())
      .then(d => {
        const rows = d.d && d.d.query && d.d.query.PrimaryQueryResult && d.d.query.PrimaryQueryResult.RelevantResults && d.d.query.PrimaryQueryResult.RelevantResults.Table && d.d.query.PrimaryQueryResult.RelevantResults.Table.Rows && d.d.query.PrimaryQueryResult.RelevantResults.Table.Rows.results;
        if (!rows) return [];
        return rows.map(r => {
          const cells = r.Cells && r.Cells.results;
          const pathCell = cells && cells.find(c => c.Key === 'Path');
          return pathCell ? pathCell.Value : null;
        }).filter(Boolean);
      })
      .catch(e => ({ error: e.message }))
  `);

  if (result && result.length) {
    const match = result.find(p => p.includes('.xlsx'));
    if (match) {
      const relative = match.replace(SP_ORIGIN, '');
      return relative;
    }
  }

  return null;
}

/**
 * Download xlsx and extract sheet names
 */
async function discoverSheets(win, filePath) {
  // Extract site from filePath (e.g. /sites/AFP-FAS/...) for proper API scope
  const siteMatch = filePath.match(/(\/sites\/[^/]+)/);
  const siteScope = siteMatch ? siteMatch[1] : '';
  const fileUrl = SP_ORIGIN + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value";
  
  // Download as base64
  const b64 = await win.webContents.executeJavaScript(`
    fetch("${fileUrl}", { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(buf => {
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
      })
      .catch(e => ({ error: e.message }))
  `);

  if (b64 && b64.error) return { error: b64.error };
  if (!b64 || typeof b64 !== 'string') return { error: 'Download returned empty' };

  // Parse xlsx (zip) to find sheet names from xl/workbook.xml
  const buf = Buffer.from(b64, 'base64');
  const sheets = parseXlsxSheets(buf);
  
  if (!sheets.length) return { error: 'No sheets found in workbook' };

  // For each sheet, try to detect header row
  const sheetDetails = [];
  for (const sheet of sheets) {
    // Read the tab's REAL worksheet file (from workbook.xml.rels), not "sheet<sheetId>.xml":
    // sheetId and the file number drift apart once tabs are added/deleted/reordered, which made
    // Load sheets read another tab's header (AUVTE / UNNE).
    const headerRow = detectHeaderRow(buf, sheet.xmlFile || ('sheet' + sheet.sheetId));
    sheetDetails.push({ name: sheet.name, sheetId: sheet.sheetId, xmlFile: sheet.xmlFile, headerRow });
  }

  return { ok: true, sheets: sheetDetails, filePath };
}

/**
 * Parse xlsx zip → extract sheet names from xl/workbook.xml
 */
function parseXlsxSheets(buf) {
  const entries = unzipEntries(buf);
  const wbEntry = entries.find(e => e.name === 'xl/workbook.xml');
  if (!wbEntry) return [];

  const xml = wbEntry.data.toString('utf8');
  const sheets = [];
  
  // Parse sheet elements. Attributes are read independently of their ORDER: files saved by
  // Excel for the web / SharePoint don't always write name → sheetId → r:id in that order, and
  // the old order-dependent regex then silently fell back to tab POSITION for the file mapping.
  const attr = (tag, name) => { const mm = tag.match(new RegExp('\\b' + name + '="([^"]*)"')); return mm ? mm[1] : ''; };
  const unesc = (s) => String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  let m;
  const sheetTagRe = /<sheet\b[^>]*\/?>/g;
  let pos = 0;
  while ((m = sheetTagRe.exec(xml)) !== null) {
    const tag = m[0];
    pos++;
    const name = attr(tag, 'name');
    if (!name) continue;
    sheets.push({ name: unesc(name), sheetId: attr(tag, 'sheetId') || String(pos), rId: attr(tag, 'r:id') || ('rId' + pos) });
  }

  // Parse relationships to map rId → actual XML filename (attribute order independent).
  const relsEntry = entries.find(e => e.name === 'xl/_rels/workbook.xml.rels');
  const relsMap = {};
  if (relsEntry) {
    const relsXml = relsEntry.data.toString('utf8');
    const relTagRe = /<Relationship\b[^>]*\/?>/g;
    while ((m = relTagRe.exec(relsXml)) !== null) {
      const id = attr(m[0], 'Id'); const target = attr(m[0], 'Target');
      if (id && target) relsMap[id] = target; // e.g. rId1 → worksheets/sheet1.xml
    }
  }

  // Map each sheet to its XML file
  sheets.forEach((s, i) => {
    const target = relsMap[s.rId];
    if (target && target.includes('worksheets/')) {
      // Extract "sheet1", "sheet2" etc from "worksheets/sheet1.xml"
      const match = target.match(/worksheets\/(sheet\d+)\.xml/i);
      s.xmlFile = match ? match[1] : 'sheet' + (i + 1);
    } else {
      s.xmlFile = 'sheet' + (i + 1);
    }
  });

  return sheets;
}


/**
 * Detect header row by scanning shared strings for known keywords
 */
function detectHeaderRow(buf, sheetRef) {
  // sheetRef: the worksheet file stem ("sheet3") — or a bare number for old callers.
  const sheetId = /^\d+$/.test(String(sheetRef)) ? String(sheetRef) : String(sheetRef || '').replace(/^sheet/i, '');
  try {
    const entries = unzipEntries(buf);

    // Shared strings (index -> lowercased text).
    const strings = [];
    const ssEntry = entries.find(e => e.name === 'xl/sharedStrings.xml');
    if (ssEntry) {
      const ssXml = ssEntry.data.toString('utf8');
      // Each <si> may hold a single <t> or multiple <r><t> runs — join runs.
      const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
      let sm;
      while ((sm = siRegex.exec(ssXml)) !== null) {
        const parts = [];
        const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm;
        while ((tm = tRe.exec(sm[1])) !== null) parts.push(tm[1]);
        strings.push(parts.join('')
          .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .toLowerCase().replace(/\s+/g, ' ').trim());
      }
    }

    const sheetFile = 'xl/worksheets/sheet' + sheetId + '.xml';
    const sheetEntry = entries.find(e => e.name === sheetFile);
    if (!sheetEntry) return 16;
    const sheetXml = sheetEntry.data.toString('utf8');

    // Resolve every cell's text in a row, whether it's a shared string
    // (t="s" -> <v>index</v>) or an inline string (<is><t>..</t></is>). The
    // OLD detector only read shared strings, so inline-string header rows (like
    // this tracker's real header band) scored 0 and the summary row won.
    function rowTexts(cellsXml) {
      const out = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      while ((cm = cellRe.exec(cellsXml)) !== null) {
        const attrs = cm[1] || '';
        const inner = cm[2] || '';
        const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
        if (t === 's') {
          const vm = inner.match(/<v>(\d+)<\/v>/);
          if (vm) out.push(strings[parseInt(vm[1], 10)] || '');
        } else {
          // inline string or plain: gather any <t> text
          const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; const parts = [];
          while ((tm = tRe.exec(inner)) !== null) parts.push(tm[1]);
          if (parts.length) {
            out.push(parts.join('')
              .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
              .toLowerCase().replace(/\s+/g, ' ').trim());
          }
        }
      }
      return out;
    }

    // r="" may not be the first attribute (e.g. <row spans="1:14" r="16" …>); the old
    // `<row\s+r=` pattern skipped such rows entirely.
    const rowRegex = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let bestRow = -1, bestScore = 0, bestDistinct = 0;
    let m;
    while ((m = rowRegex.exec(sheetXml)) !== null) {
      const rowNum = parseInt(m[1], 10);
      if (rowNum > 40) break; // headers are always near the top
      const cellText = rowTexts(m[2]);

      // Score: count matched column titles. A title matches if any cell text
      // equals it or contains it (handles "# DAYS UNAVAILABLE" vs "days unavailable").
      let score = 0, distinct = 0;
      for (const title of HEADER_TITLES) {
        if (cellText.some(v => v === title || v.includes(title))) score++;
      }
      for (const title of DISTINCTIVE_TITLES) {
        if (cellText.some(v => v === title || v.includes(title))) distinct++;
      }

      // Prefer the row with the most DISTINCTIVE matches (tie-break on total).
      // Distinctive titles never appear in the top summary block, so this is
      // what separates the true data-table header from the dashboard header.
      if (distinct > bestDistinct || (distinct === bestDistinct && score > bestScore)) {
        bestDistinct = distinct;
        bestScore = score;
        bestRow = rowNum;
      }
    }

    // Only trust the detection if we matched several distinctive titles — that
    // confirms it's the real header band. Otherwise fall back to the common
    // default (16) rather than risk picking a summary row.
    if (bestRow > 0 && bestDistinct >= 3) {
      logger.info('[sp-discover] header row for sheet' + sheetId + ' = ' + bestRow + ' (matched ' + bestScore + '/' + HEADER_TITLES.length + ' titles, ' + bestDistinct + ' distinctive)');
      return bestRow;
    }
    logger.warn('[sp-discover] no confident header match for sheet' + sheetId + ' (best distinctive=' + bestDistinct + ') — defaulting to 16');
    return 16;
  } catch (e) {
    return 16; // safe default
  }
}

/**
 * ONE-OFF INSPECTION HELPER (added 2026-08-14, DBR DATA Copy-All alignment
 * work): downloads the workbook and dumps every row's cell text + column
 * letter for ONE sheet, so we can see the REAL row/column layout of a
 * manually-templated tracker (headers, section titles, data start rows)
 * instead of guessing. Not wired to any permanent UI — used via a temporary
 * IPC handler, inspected once, then safe to remove.
 */
async function dumpSheetGrid(win, filePath, sheetNameOrIndex, maxRow) {
  const siteMatch = filePath.match(/(\/sites\/[^/]+)/);
  const siteScope = siteMatch ? siteMatch[1] : '';
  const fileUrl = SP_ORIGIN + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value";

  const b64 = await win.webContents.executeJavaScript(`
    fetch("${fileUrl}", { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(buf => {
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
      })
      .catch(e => ({ error: e.message }))
  `);
  if (b64 && b64.error) return { error: b64.error };
  if (!b64 || typeof b64 !== 'string') return { error: 'Download returned empty' };

  const buf = Buffer.from(b64, 'base64');
  const sheets = parseXlsxSheets(buf);
  if (!sheets.length) return { error: 'No sheets found in workbook' };

  let sheet;
  if (typeof sheetNameOrIndex === 'number') {
    sheet = sheets[sheetNameOrIndex];
  } else if (sheetNameOrIndex) {
    sheet = sheets.find(s => s.name.toLowerCase() === String(sheetNameOrIndex).toLowerCase());
  }
  if (!sheet) sheet = sheets[0];
  if (!sheet) return { error: 'Sheet not found', availableSheets: sheets.map(s => s.name) };

  const entries = unzipEntries(buf);

  const strings = [];
  const ssEntry = entries.find(e => e.name === 'xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = ssEntry.data.toString('utf8');
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let sm;
    while ((sm = siRegex.exec(ssXml)) !== null) {
      const parts = [];
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm;
      while ((tm = tRe.exec(sm[1])) !== null) parts.push(tm[1]);
      strings.push(parts.join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    }
  }

  const sheetFile = 'xl/worksheets/' + (sheet.xmlFile || 'sheet1') + '.xml';
  const sheetEntry = entries.find(e => e.name === sheetFile);
  if (!sheetEntry) return { error: 'Sheet XML not found: ' + sheetFile, availableSheets: sheets.map(s => s.name) };
  const sheetXml = sheetEntry.data.toString('utf8');

  // Resolve one cell: returns { col: 'A', text: '...' } or null if empty.
  function resolveCell(ref, attrs, inner) {
    const colMatch = ref.match(/^([A-Z]+)/);
    const col = colMatch ? colMatch[1] : '?';
    const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
    if (t === 's') {
      const vm = inner.match(/<v>(\d+)<\/v>/);
      if (vm) return { col, text: strings[parseInt(vm[1], 10)] || '' };
      return null;
    }
    if (t === 'inlineStr') {
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; const parts = [];
      while ((tm = tRe.exec(inner)) !== null) parts.push(tm[1]);
      if (parts.length) return { col, text: parts.join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') };
      return null;
    }
    // Plain numeric/formula value
    const vm = inner.match(/<v>([\s\S]*?)<\/v>/);
    if (vm && vm[1].trim()) return { col, text: vm[1].trim() };
    return null;
  }

  const limit = maxRow || 60;
  const rows = [];
  const rowRegex = /<row\s+r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
  let m;
  while ((m = rowRegex.exec(sheetXml)) !== null) {
    const rowNum = parseInt(m[1], 10);
    if (rowNum > limit) break;
    const cellsXml = m[2];
    const cellRe = /<c\s+r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    const cells = [];
    while ((cm = cellRe.exec(cellsXml)) !== null) {
      const resolved = resolveCell(cm[1], cm[2] || '', cm[3] || '');
      if (resolved && resolved.text !== '') cells.push(resolved);
    }
    if (cells.length) rows.push({ row: rowNum, cells });
  }

  return { ok: true, sheetName: sheet.name, availableSheets: sheets.map(s => s.name), rows, filePath };
}

/**
 * Simple zip parser for xlsx (stored + deflate entries)
 */
function unzipEntries(buf) {
  const entries = [];
  let offset = 0;
  const zlib = require('zlib');

  while (offset < buf.length - 4) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const uncompSize = buf.readUInt32LE(offset + 22);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const name = buf.slice(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const rawData = buf.slice(dataStart, dataStart + compSize);

    let data;
    if (method === 0) {
      data = rawData; // stored
    } else if (method === 8) {
      try { data = zlib.inflateRawSync(rawData); } catch (e) { data = Buffer.alloc(0); }
    } else {
      data = Buffer.alloc(0);
    }

    entries.push({ name, data });
    offset = dataStart + compSize;
  }

  return entries;
}

/**
 * readXlsxGrid(win, filePath, opts) — download a SharePoint .xlsx and return
 * its first (or named) sheet as HEADER-KEYED row objects, suitable for data
 * tables like the FAS roster.
 *
 * Unlike dumpSheetGrid (which returns raw {row, cells:[{col,text}]} for
 * inspection), this maps each data row onto the header row by COLUMN LETTER
 * (so empty gap-cells don't shift values), and returns
 *   { ok, sheetName, headers:[...], rows:[ {header: value, ...}, ... ] }.
 *
 * @param win       an authenticated BrowserWindow (session carries Midway cookies)
 * @param filePath  server-relative path to the .xlsx (/sites/.../file.xlsx)
 * @param opts.sheet  optional sheet name or index (default: first sheet)
 * @param opts.headerRow optional 1-based header row number (default: first non-empty row)
 */
async function readXlsxGrid(win, filePath, opts = {}) {
  const siteMatch = filePath.match(/(\/sites\/[^/]+)/);
  const siteScope = siteMatch ? siteMatch[1] : '';
  const fileUrl = SP_ORIGIN + siteScope + "/_api/web/getfilebyserverrelativeurl('" + encodeURI(filePath).replace(/'/g, "''") + "')/$value";

  const b64 = await win.webContents.executeJavaScript(`
    fetch("${fileUrl}", { credentials: 'include' })
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(buf => {
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
      })
      .catch(e => ({ error: e.message }))
  `);
  if (b64 && b64.error) return { error: b64.error };
  if (!b64 || typeof b64 !== 'string') return { error: 'Download returned empty' };

  const buf = Buffer.from(b64, 'base64');
  const sheets = parseXlsxSheets(buf);
  if (!sheets.length) return { error: 'No sheets found in workbook' };

  let sheet;
  if (typeof opts.sheet === 'number') sheet = sheets[opts.sheet];
  else if (opts.sheet) sheet = sheets.find(s => s.name.toLowerCase() === String(opts.sheet).toLowerCase());
  if (!sheet) sheet = sheets[0];
  if (!sheet) return { error: 'Sheet not found', availableSheets: sheets.map(s => s.name) };

  const entries = unzipEntries(buf);

  // Shared strings table.
  const strings = [];
  const ssEntry = entries.find(e => e.name === 'xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = ssEntry.data.toString('utf8');
    const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g; let sm;
    while ((sm = siRegex.exec(ssXml)) !== null) {
      const parts = []; const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm;
      while ((tm = tRe.exec(sm[1])) !== null) parts.push(tm[1]);
      strings.push(parts.join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    }
  }

  const sheetFile = 'xl/worksheets/' + (sheet.xmlFile || 'sheet1') + '.xml';
  const sheetEntry = entries.find(e => e.name === sheetFile);
  if (!sheetEntry) return { error: 'Sheet XML not found: ' + sheetFile, availableSheets: sheets.map(s => s.name) };
  const sheetXml = sheetEntry.data.toString('utf8');

  // column letter (e.g. "AB") -> text, for one cell
  function resolveCell(ref, attrs, inner) {
    const colMatch = ref.match(/^([A-Z]+)/);
    const col = colMatch ? colMatch[1] : '?';
    const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
    if (t === 's') { const vm = inner.match(/<v>(\d+)<\/v>/); return vm ? { col, text: strings[parseInt(vm[1], 10)] || '' } : null; }
    if (t === 'inlineStr') {
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g; let tm; const parts = [];
      while ((tm = tRe.exec(inner)) !== null) parts.push(tm[1]);
      return parts.length ? { col, text: parts.join('').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') } : null;
    }
    const vm = inner.match(/<v>([\s\S]*?)<\/v>/);
    return (vm && vm[1].trim()) ? { col, text: vm[1].trim() } : null;
  }

  // Parse every row into { colLetter: text }.
  const parsedRows = []; // [{ rowNum, cells: {A:'..', B:'..'} }]
  const rowRegex = /<row\s+r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g; let m;
  while ((m = rowRegex.exec(sheetXml)) !== null) {
    const rowNum = parseInt(m[1], 10);
    const cellsXml = m[2];
    const cellRe = /<c\s+r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g; let cm;
    const cells = {};
    while ((cm = cellRe.exec(cellsXml)) !== null) {
      const resolved = resolveCell(cm[1], cm[2] || '', cm[3] || '');
      if (resolved && resolved.text !== '') cells[resolved.col] = resolved.text;
    }
    if (Object.keys(cells).length) parsedRows.push({ rowNum, cells });
  }
  if (!parsedRows.length) return { ok: true, sheetName: sheet.name, headers: [], rows: [] };

  // Header row: explicit, else the first non-empty parsed row.
  let headerEntry;
  if (opts.headerRow) headerEntry = parsedRows.find(r => r.rowNum === opts.headerRow);
  if (!headerEntry) headerEntry = parsedRows[0];
  const headerCols = headerEntry.cells; // { A:'site', B:'SCAC', ... }
  const headers = Object.keys(headerCols).sort(_colCmp).map(c => headerCols[c]);
  const colOrder = Object.keys(headerCols).sort(_colCmp); // column letters in order

  const rows = [];
  for (const pr of parsedRows) {
    if (pr.rowNum <= headerEntry.rowNum) continue; // skip title/header rows
    const obj = {};
    let any = false;
    for (const col of colOrder) {
      const h = headerCols[col];
      const v = pr.cells[col] != null ? pr.cells[col] : '';
      obj[h] = v;
      if (v !== '') any = true;
    }
    if (any) rows.push(obj);
  }

  return { ok: true, sheetName: sheet.name, availableSheets: sheets.map(s => s.name), headers, rows };
}

// Compare Excel column letters (A < B < ... < Z < AA < AB ...).
function _colCmp(a, b) {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : (a > b ? 1 : 0);
}

module.exports = { extractFilePath, discoverSheets, findFileOnSite, dumpSheetGrid, readXlsxGrid, _parseXlsxSheets: parseXlsxSheets, _detectHeaderRow: detectHeaderRow };