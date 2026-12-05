'use strict';
// A fake GRASP "world" for tests: no process, no network, no real workbook.
const fs = require('fs');
const path = require('path');
const { GraspError } = require('../../../src/grasp/client');

const WB_PATH = '/sites/AFP-FAS/Shared Documents/AFP- POWER UNIT TRACKERS/ABE40.xlsx';

function makeStore() {
  const data = {};
  return {
    data,
    load: (k, d) => (data[k] === undefined ? d : JSON.parse(JSON.stringify(data[k]))),
    save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); },
    update: (k, fn, d) => { const cur = data[k] === undefined ? d : JSON.parse(JSON.stringify(data[k])); data[k] = fn(cur); return data[k]; },
  };
}

/**
 * opts: {dataDir, bytes, item:{...overrides}, key casing 'camel'|'upper'}
 * world.calls: [{name,args}], world.uploads: [Buffer], hooks: world.on[name] = (args, world) => result|throw
 */
function makeWorld(opts) {
  const o = opts || {};
  const w = {
    calls: [], uploads: [], on: {},
    bytes: o.bytes || Buffer.from('orig'),
    item: Object.assign({ id: 'ITEM1', name: 'ABE40.xlsx', size: 4, eTag: '"e1"', lastModifiedDateTime: '2026-12-05T10:00:00Z' }, o.item || {}),
    started: 0,
  };
  const items = {
    root: [{ id: 'F1', name: 'AFP- POWER UNIT TRACKERS', folder: {} }],
    F1: [{ id: 'ITEM1', name: 'ABE40.xlsx' }, { id: 'OTHER', name: 'other.xlsx' }],
  };
  w.items = items;
  w.client = {
    ensureStarted: async () => { w.started++; },
    shutdown() {},
    isRunning: () => true,
    async call(name, args) {
      w.calls.push({ name, args: JSON.parse(JSON.stringify(args || {})) });
      if (w.on[name]) { const r = await w.on[name](args, w); if (r !== undefined) return r; }
      switch (name) {
        case 'get_profile': return { ok: true };
        case 'list_sharepoint_sites': return { value: [{ id: 'S1', webUrl: 'https://amazon.sharepoint.com/sites/AFP-FAS' }, { id: 'S2', webUrl: 'https://amazon.sharepoint.com/sites/AFP-FAS-OLD' }] };
        case 'list_sharepoint_site_libraries': return { value: [{ id: 'D1', name: 'Documents', webUrl: 'https://amazon.sharepoint.com/sites/AFP-FAS/Shared%20Documents' }] };
        case 'list_library_files': return { value: items[args.folderId] || [] };
        case 'get_drive_item': return Object.assign({}, w.item);
        case 'download_sharepoint_file': {
          fs.mkdirSync(path.join(o.dataDir, 'sp-dl'), { recursive: true });
          fs.writeFileSync(path.join(o.dataDir, 'sp-dl', args.savePath), w.bytes);
          return { bytesWritten: w.bytes.length, savedTo: 'ignored', fileId: args.fileId, size: w.bytes.length };
        }
        case 'upload_file_content': w.uploads.push(fs.readFileSync(args.localPath)); return { ok: true };
        default: throw new GraspError('GRASP_TOOL_ERROR', name);
      }
    },
  };
  return w;
}
const callNames = (w) => w.calls.map((c) => c.name);
module.exports = { makeWorld, makeStore, callNames, WB_PATH };
