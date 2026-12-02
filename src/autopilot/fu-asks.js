'use strict';
/**
 * autopilot/fu-asks.js — dealer template choice and the numbered asks (off-site follow-up
 * design §B7.2, §B8.1, §B8.4; mandatory fix MF-4). Pure: no I/O. Template ids only; the
 * dealer-facing titles live with the renderers.
 */

const T = require('./fu-timing');
const OT = require('./offsite-truth');

const TEMPLATE_IDS = Object.freeze([
  'CONFIRMATION_NEEDED', 'FOLLOW_UP', 'UPDATE_REQUEST_REVISED', 'PARTS_UPDATE_REQUEST',
  'ETR_CONFIRMATION', 'STATUS_CHECK', 'UPDATE_REQUEST', 'TOW_CHECK', 'ARRIVAL_DIAG_ETA',
]);
const ASK_KEYS = Object.freeze([
  'CONFIRM_STAGE', 'CONFIRM_PARTS', 'CONFIRM_ETR', 'ETR', 'REVISED_ETR', 'ETR_CONFIRM', 'ON_TRACK', 'DELAY_REASON',
  'CURRENT_STATUS', 'DIAGNOSIS', 'ESTIMATE_ETA', 'REPAIR_START', 'PART_NUMBERS', 'PARTS_ETA', 'ORDER_NUMBER', 'PM_DOT',
]);
const PARTS_ETA_KINDS = new Set(['partsArrival', 'partsShip']);

function _s(v) { return v == null ? '' : String(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _md(ymd) { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(_s(ymd)); return m ? m[1] + '/' + m[2] : ''; }
function _ymd(v) { const m = /^(\d{4}-\d{2}-\d{2})/.exec(_s(v)); return m ? m[1] : null; }

/**
 * partsEtaFacts({ row, partsEtas, episode, now }) -> [{ ymd, at, source }] dated parts ETAs, oldest first:
 * current-episode etcMention facts with etcKind partsArrival / partsShip (value set, not negated,
 * no marker) from off-site, Relay comment or structured facts, plus the commitment parser's
 * partsEtas. leadTime ranges are display only and never count.
 */
function partsEtaFacts(input) {
  const x = input || {};
  const F = OT.filters(x.episode || {}, x.now);
  const out = [];
  for (const f of OT.allFacts(x.row)) {
    if (f.kind !== 'etcMention' || !PARTS_ETA_KINDS.has(f.etcKind) || f.value == null || f.value === '' || f.negated || f.marker) continue;
    if (!(F.offsiteF(f) || F.relayCommentF(f) || F.relayStructF(f))) continue;
    const at = _ms(f.at);
    const ymd = _ymd(f.value);
    if (at == null || !ymd) continue;
    out.push({ ymd, at, source: f.source });
  }
  for (const p of Array.isArray(x.partsEtas) ? x.partsEtas : []) {
    if (p && _ymd(p.ymd) && _ms(p.at) != null) out.push({ ymd: _ymd(p.ymd), at: _ms(p.at), source: p.source || 'parser' });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** MF-4: partsEtaOf(...) -> { ymd, at, source } newest dated ETA, else row.partsEta (undated), else null. */
function partsEtaOf(input) {
  const list = partsEtaFacts(input);
  if (list.length) return list[list.length - 1];
  const r = (input && input.row) || {};
  const ymd = _ymd(r.partsEta);
  return ymd ? { ymd, at: null, source: 'row' } : null;
}

function _partsInvolved(f) {
  return f.partsStatus === 'ordered' || f.partsStatus === 'backorder'
    || f.partsDelay === true || /\bparts?\b/i.test(_s(f.stageDetail));
}
function _partsIncomplete(f) {
  return !(f.partNumbers && f.partNumbers.length) || !f.partsEta || !(f.orderNumbers && f.orderNumbers.length);
}

/**
 * chooseTemplate(ctx) -> { template } | { watch: { reason, revisitAt } }
 * ctx: { facts, confirmAsks, commitment, lastDealerAt, lastAskAt, now, cfg, stageAsOf }
 */
function chooseTemplate(ctx) {
  const c = ctx || {};
  const f = c.facts || {};
  const partsRisk = (f.partsStatus === 'ordered' || f.partsStatus === 'backorder') && !f.partsEta;
  const contentTemplate = _partsInvolved(f) && _partsIncomplete(f) ? 'PARTS_UPDATE_REQUEST' : 'UPDATE_REQUEST';
  const r = T.etrTiming({
    etrYmd: f.etr, lastDealerAt: c.lastDealerAt, lastAskAt: c.lastAskAt, commitment: c.commitment, now: c.now, cfg: c.cfg,
    conflict: Array.isArray(c.confirmAsks) && c.confirmAsks.length > 0, partsRisk, etcSlipCount: f.etcSlipCount,
    stageAsOf: c.stageAsOf, contentTemplate,
  });
  if (r.kind === 'watch') return { watch: { reason: r.reason, revisitAt: r.revisitAt }, rule: r.rule };
  return { template: r.template, rule: r.rule };
}

function _partRef(f) { return f.partNumbers && f.partNumbers.length ? ' FOR ' + f.partNumbers[0] : ''; }
function _partsAsks(f) {
  const out = [];
  if (!(f.partNumbers && f.partNumbers.length)) out.push({ key: 'PART_NUMBERS', text: 'PART NUMBER(S)' });
  if (!f.partsEta) out.push({ key: 'PARTS_ETA', text: 'PARTS ETA' + _partRef(f) });
  if (!(f.orderNumbers && f.orderNumbers.length)) out.push({ key: 'ORDER_NUMBER', text: 'ORDER / PO #' + _partRef(f) });
  return out;
}
function _pmDot(f, now) {
  if (f.pmAddedToRo === true) return null;
  const lim = T.localYmd(T.addBusinessDays(now, 0) + 14 * T.DAY);
  const due = [f.pmDue, f.dotDue].map(_ymd).filter(Boolean).some((d) => d <= lim);
  return due ? { key: 'PM_DOT', text: 'ADD DUE PM/DOT INSPECTION TO RO' } : null;
}
function _noStage(f) { return !f.stage || /no status set/i.test(_s(f.stageDetail)); }

/** buildAsks(template, ctx, cfg) -> [{ key, text }] in §B8.4 priority order, cut to maxAsks. */
function buildAsks(template, ctx, cfg) {
  const c = ctx || {};
  const f = c.facts || {};
  const now = Number.isFinite(c.now) ? c.now : Date.now();
  const max = cfg && Number.isInteger(cfg.maxAsks) && cfg.maxAsks >= 1 && cfg.maxAsks <= 5 ? cfg.maxAsks : 3;
  const etr = _md(f.etr);
  const partsInvolved = _partsInvolved(f);
  let asks = [];
  switch (template) {
    // Autopilot defects item 7: the first-arrival request asks exactly these two.
    case 'ARRIVAL_DIAG_ETA':
      return [{ key: 'DIAGNOSIS', text: 'DIAGNOSIS ETA' }, { key: 'ESTIMATE_ETA', text: 'DIAGNOSTIC ESTIMATE' }].slice(0, max);
    case 'CONFIRMATION_NEEDED': {
      for (const a of (Array.isArray(c.confirmAsks) ? c.confirmAsks : []).slice(0, 2)) {
        const key = a.field === 'stage' ? 'CONFIRM_STAGE' : (a.field === 'parts' ? 'CONFIRM_PARTS' : 'CONFIRM_ETR');
        asks.push({ key, text: 'PLEASE CONFIRM ' + OT.FIELD_LABEL[a.field] });
      }
      if (!f.etr && !asks.some((a) => a.key === 'CONFIRM_ETR')) asks.push({ key: 'ETR', text: 'ETR' });
      break;
    }
    case 'FOLLOW_UP':
      asks.push({ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' });
      asks.push(f.etrMissed ? { key: 'REVISED_ETR', text: 'REVISED ETR' } : { key: 'ETR', text: 'ETR' });
      break;
    case 'UPDATE_REQUEST_REVISED':
      asks.push({ key: 'REVISED_ETR', text: 'REVISED ETR' });
      asks.push({ key: 'DELAY_REASON', text: 'REASON FOR DELAY' });
      if (partsInvolved && !f.partsEta) asks.push({ key: 'PARTS_ETA', text: 'PARTS ETA' + _partRef(f) });
      break;
    case 'ETR_CONFIRMATION':
      asks.push({ key: 'ETR_CONFIRM', text: 'CONFIRM UNIT WILL BE COMPLETE BY ' + etr });
      asks.push({ key: 'REVISED_ETR', text: 'IF NOT, REVISED ETR AND REASON' });
      break;
    case 'STATUS_CHECK': {
      asks.push({ key: 'ON_TRACK', text: 'CONFIRM REPAIR STILL ON TRACK FOR ' + etr + ' ETR' });
      const open = partsInvolved ? _partsAsks(f).filter((a) => a.key === 'PARTS_ETA')[0] || _partsAsks(f)[0] : null;
      if (open) asks.push(open);
      break;
    }
    case 'PARTS_UPDATE_REQUEST':
      asks = _partsAsks(f);
      break;
    case 'UPDATE_REQUEST': {
      const approved = c.approval && c.approval.state === 'approved';
      if (_noStage(f)) asks.push({ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' });
      else if ((f.stage === 'arrival' || f.stage === 'diagnosis') && !f.hasEstimate) {
        asks.push({ key: 'DIAGNOSIS', text: 'DIAGNOSIS FINDINGS' });
        asks.push({ key: 'ESTIMATE_ETA', text: 'ESTIMATE ETA' });
      } else if (f.partsStatus === 'arrived' && (f.stage === 'repair' || f.stage === 'approval') && approved) {
        asks.push({ key: 'REPAIR_START', text: 'REPAIR START DATE' + (f.partsArrivedAt ? ' (PARTS ARRIVED ' + _md(f.partsArrivedAt) + ')' : '') });
      } else {
        asks.push({ key: 'CURRENT_STATUS', text: 'CURRENT REPAIR STATUS' });
      }
      if (partsInvolved && f.partsStatus !== 'arrived') for (const a of _partsAsks(f)) asks.push(a);
      if (!f.etr) asks.push({ key: 'ETR', text: 'ETR' });
      break;
    }
    default:
      return [];
  }
  const pm = _pmDot(f, now);
  if (pm && asks.length && asks.length < max) asks.push(pm);
  const seen = new Set();
  asks = asks.filter((a) => !seen.has(a.key) && seen.add(a.key));
  if (Array.isArray(c.drop)) asks = asks.filter((a) => !c.drop.includes(a.key));
  return asks.slice(0, max);
}

module.exports = { TEMPLATE_IDS, ASK_KEYS, chooseTemplate, buildAsks, partsEtaOf, partsEtaFacts };
