'use strict';
// Builds raw (untrusted-shaped) locator payloads for tests from the live subset
// fixture (header records the live counts, A2) plus synthetic filler dealers so
// the 50-dealer acceptance floor is met.
const fx = require('./live-subset.json');

function clone(o) { return JSON.parse(JSON.stringify(o)); }

function rawData(opts) {
  const o = opts || {};
  const raw = clone(fx.data);
  const filler = o.filler == null ? 60 : o.filler;
  for (let i = 0; i < filler; i++) {
    const name = 'Filler Truck ' + i;
    raw.dealers[name] = {
      name, address: i + ' Main St, Town, PA 18000', city: 'Town', state: 'PA',
      geo: (40 + i * 0.01) + ', ' + (-75 - i * 0.01), phone: '', email: '', poc: '', hours: '',
      capabilities: '', franchise: '', unitTypes: '', rating: '', tags: [],
    };
  }
  return raw;
}

function rawCounts() { return clone(fx.counts); }

module.exports = { rawData, rawCounts, header: fx.header, clone };
