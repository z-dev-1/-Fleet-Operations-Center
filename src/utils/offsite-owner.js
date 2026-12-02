'use strict';
/**
 * src/utils/offsite-owner.js — an offsite belongs to ONE work request.
 *
 * The offsite (dealer Fleet Estimate / Service Request / DTNA case link) and the
 * dealer notes scraped from it are WR-level data. Before 2026-10-28 they were
 * stored per UNIT and only ever overwritten when a NEW offsite was found, never
 * cleared — so after a WO completed and a new WR opened, the old WO's offsite
 * (and its dealer notes, which feed the AI timeline) stayed on the unit
 * (B12260 / B62049 / B62064). `_offsiteWrId` records which WR the offsite came
 * from; callers keep it only while that WR is the unit's current WR.
 */

// Everything that describes / derives from the offsite link.
const OFFSITE_FIELDS = [
  'offsiteShopEventUrl', 'savedOffsiteUrl', 'offsiteShopEvent', 'savedOffsiteEvent',
  'asistSrUrl', 'asistLabel', 'asistSource', 'asistNotes', 'asistScrapedAt',
  'offsiteStage', 'offsiteStageDetail', 'offsiteStageSince', '_stageReadAt', 'dealerName',
  // relay-extract §12.1: offsite fact block, stage history and dealer ids belong to the offsite too.
  'offsiteFacts', 'offsiteStageHistory', 'dealerCode', 'decisivDealerId',
  // DTNA Phase D: the DTNA case number shown as Vendor WO.
  'dtnaCaseNumber',
  // DTNA Chatter + Files: extracted estimate-PDF context (src/dtna/estimate-text.js).
  'dtnaEstimateText',
  // Decisiv case cache join (canonical_runner._joinDecisivCase): dealer location + RO.
  'dealerCity', 'dealerState', 'decisivRoNumber',
];

function offsiteUrlOf(row) {
  return (row && (row.offsiteShopEventUrl || row.savedOffsiteUrl || row.asistSrUrl)) || '';
}

// Blank every offsite field on the row (in place). Returns the URL that was removed.
function clearOffsite(row) {
  if (!row) return '';
  const was = offsiteUrlOf(row);
  for (const k of OFFSITE_FIELDS) if (k in row) row[k] = '';
  row._offsiteWrId = '';
  // relay-extract own-fill records (wo-facts _fill) go with the offsite fields they describe.
  if (row._factFilled && typeof row._factFilled === 'object') {
    for (const k of ['dealerName', 'dealerCode', 'decisivDealerId']) delete row._factFilled[k];
  }
  return was;
}

// The Decisiv Fleet Estimate id in a URL ('' when it is not an estimate link).
const _DECISIV_EST_RE = /decisiv\.net\/fleet\/estimates\/(\d{1,15})/i;
function decisivEstimateIdOf(url) {
  const m = typeof url === 'string' ? _DECISIV_EST_RE.exec(url) : null;
  return m ? m[1] : '';
}

// Notes read from one estimate; stale once the row names another estimate.
const ESTIMATE_NOTE_FIELDS = ['asistNotes', 'asistScrapedAt', 'offsiteFacts', 'dtnaEstimateText'];

// F3 (2026-12-01, 320170): the comment-derived link (offsiteShopEventUrl /
// savedOffsiteUrl, re-read every hydration) is the authority. When it names a
// DIFFERENT Decisiv estimate than asistSrUrl (enrich's copy, which the dealer
// reply ref reads first), point asistSrUrl at the current estimate and blank
// the old estimate's notes so the deep-scan re-reads them. Links, _offsiteWrId
// and the stage trio are untouched. In place; returns true when it changed.
function alignEstimateRef(row) {
  if (!row) return false;
  const cur = row.offsiteShopEventUrl || row.savedOffsiteUrl || '';
  const curId = decisivEstimateIdOf(cur);
  const srId = decisivEstimateIdOf(row.asistSrUrl);
  if (!curId || !srId || curId === srId) return false;
  row.asistSrUrl = cur;
  for (const k of ESTIMATE_NOTE_FIELDS) if (k in row) row[k] = '';
  return true;
}

module.exports = { OFFSITE_FIELDS, offsiteUrlOf, clearOffsite, decisivEstimateIdOf, alignEstimateRef };
