#!/usr/bin/env node
'use strict';
/**
 * scripts/sp-grasp-dryrun.js - READ-ONLY GRASP checks for the SharePoint transport. Prints counts and codes only.
 *
 *   node scripts/sp-grasp-dryrun.js --ping
 *   node scripts/sp-grasp-dryrun.js --resolve "/sites/<site>/<library>/<folders>/<file>.xlsx"
 *   node scripts/sp-grasp-dryrun.js --dry-run "<path>" --sheets sheets.json
 *
 * --dry-run downloads a fresh copy, edits it in memory with the sheets payload (same shape as the
 * push builds: [{sheetName, headerRow, carrierCode, units:[{values,urls}]}]), self-checks, prints per-sheet
 * counts and the edit time, then deletes the temp file. It never uploads and never writes a backup.
 * It uses a temp data dir so it never touches the real app data or SP_CONFIG_FILE.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-grasp-dry-'));
require('../src/config/paths').setDataDir(tmp);
const { createGraspSp } = require('../src/grasp/sharepoint');
const { getGraspClient } = require('../src/grasp/client');

const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

async function main() {
  const sp = createGraspSp({ dataDir: () => tmp });
  const client = getGraspClient();
  try {
    if (argv.includes('--ping')) {
      await client.ensureStarted();
      await client.call('get_profile', { appContext: 'file' });
      const sites = await client.call('list_sharepoint_sites', { searchTerm: 'AFP-FAS', maxResults: 5 });
      console.log('ping ok; sites reply type=' + (Array.isArray(sites) ? 'array' : typeof sites));
      return;
    }
    const resolvePath = arg('--resolve');
    if (resolvePath) {
      const r = await sp.resolveWorkbook({ path: resolvePath });
      console.log('resolved ok; size=' + r.meta.size + ' versionField=' + (r.meta.eTag ? 'eTag' : r.meta.cTag ? 'cTag' : r.meta.lastModified ? 'lastModified+size' : 'none'));
      return;
    }
    const dryPath = arg('--dry-run');
    if (dryPath) {
      const sheets = JSON.parse(fs.readFileSync(arg('--sheets'), 'utf8'));
      const r = await sp.pushWorkbook({ path: dryPath }, sheets, { dryRun: true });
      console.log('dry run: pushed=' + r.pushed + ' updated=' + r.updated + ' removed=' + r.removed + ' errors=' + r.errors + ' editMs=' + r.editMs);
      r.log.filter((l) => /^\[sheet /.test(l)).forEach((l) => console.log('  ' + l));
      return;
    }
    console.log('usage: --ping | --resolve <path> | --dry-run <path> --sheets <file.json>');
  } catch (e) {
    console.error('failed: code=' + ((e && e.code) || 'ERROR'));
    process.exitCode = 1;
  } finally {
    try { client.shutdown(); } catch (_) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}
main();
