// tests/dealer-at-dealer.test.js — units already at a dealer get NO dealer ticket (DESIGN 9.1a, TASK v4.6, A18).
// The fixture holds only the fields atDealer / kindOf read, copied from the four live rows in the dev machine's fleet_data.json.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { atDealer } = require('../src/dealers/at-dealer');
const LIVE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dealers', 'at-dealer-rows.json'), 'utf8'));
const live = (id) => LIVE.find((r) => r.equipmentId === id);

describe('the four live examples (rule that matched each is recorded in the findings)', () => {
  it.each([['320170', 'oem-route'], ['321364', 'oem-route'], ['39351', 'oem-route'], ['9010423', 'oem-route']])('unit %s is at a dealer (%s)', (id, why) => {
    expect(live(id)).toBeTruthy();
    expect(atDealer(live(id))).toEqual({ atDealer: true, why });
  });
  it('each live unit also matches the RG-stage rule on its own once the vendor string is removed', () => {
    for (const id of ['320170', '321364', '39351', '9010423']) {
      const r = Object.assign({}, live(id), { vendor: '', vendorCode: '', wrTitle: '' });
      expect(atDealer(r), id).toEqual({ atDealer: true, why: 'rg-stage' });
    }
  });
});

describe('each rule', () => {
  it.each(['Volvo (ASIST)', 'Kenworth (PACCAR)', 'Freightliner (DAIMLER)', 'OEM', 'DTNA'])('vendor %s -> oem-route', (v) => {
    expect(atDealer({ vendor: v })).toEqual({ atDealer: true, why: 'oem-route' });
  });
  it('a dealer-kind WR -> dealer-wr (injected and the real kindOf)', () => {
    expect(atDealer({ vendor: 'x' }, { kindOf: () => 'dealer' })).toEqual({ atDealer: true, why: 'dealer-wr' });
    expect(atDealer({ vendor: 'KENWORTH', vendorCode: 'KENWORTH', serviceCategory: 'UNPLANNED' })).toEqual({ atDealer: true, why: 'dealer-wr' });
  });
  it.each(['arrival', 'diagnosis', 'approval', 'repair', 'ready'])('RG event with stage %s -> rg-stage', (stage) => {
    expect(atDealer({ vendor: 'Amerit', offsiteStage: stage, offsiteShopEventUrl: 'https://x.example/e/1' })).toEqual({ atDealer: true, why: 'rg-stage' });
    expect(atDealer({ vendor: 'Amerit', offsiteStage: stage, savedOffsiteUrl: 'https://x.example/e/1' })).toEqual({ atDealer: true, why: 'rg-stage' });
  });
  it('a stage without an event URL is no match; an unknown stage is no match', () => {
    expect(atDealer({ vendor: 'Amerit', offsiteStage: 'repair' })).toEqual({ atDealer: false, why: null });
    expect(atDealer({ vendor: 'Amerit', offsiteStage: 'quote', offsiteShopEventUrl: 'https://x.example/e/1' })).toEqual({ atDealer: false, why: null });
  });
  it('a 1P out-of-scope unit (320188 / EWR45, CNG, Amerit WR with no event) is not at a dealer: the ticket is built', () => {
    const r = { equipmentId: '320188', vendor: 'Amerit', vendorCode: 'AMERIT', vendorIntegrationType: 'Direct', serviceCategory: 'UNPLANNED', wrTitle: 'Steering Wheel Issue', level1: 'Steering', offsiteStage: '' };
    expect(atDealer(r)).toEqual({ atDealer: false, why: null });
  });
  it('never throws on junk', () => {
    expect(atDealer(null)).toEqual({ atDealer: false, why: null });
    expect(atDealer(undefined)).toEqual({ atDealer: false, why: null });
    expect(atDealer({ vendor: 5 }, { kindOf: () => { throw new Error('x'); } })).toEqual({ atDealer: false, why: null });
  });
});
