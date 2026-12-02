'use strict';
/**
 * ipc/followup-mcs.js — the "Send to MCS Buddy" button of a 1P out-of-scope card (autopilot defects FIX-PLAN item 9).
 *
 *   autopilot:fu-send-mcs   { followupId } -> { ok:true, status:'sent_dm', channel:'slack_mcs' } | { ok:false, code }
 *
 * It lives in its own file so src/ipc/autopilot.js keeps no Slack dependency. The send is
 * followup_assist.sendMcsBuddy (production leader, shadow skip, Slack auth, exactly one Contact Book MCS Buddy or
 * nobody). The input is validated here first; errors are returned as { ok:false, code } and never thrown. Logs
 * carry codes only. A successful send pushes autopilot:changed so the board refreshes.
 */

const { handle } = require('./_safe');

let logger;
try { logger = require('../utils/logger')('ipc:followup-mcs'); } catch (_) { logger = { debug() {}, warn() {} }; }

const FU_ID_RE = /^fu_[a-f0-9]{16}$/;

/** -> { ok:true, followupId } | INVALID_INPUT */
function validateSendMcsInput(arg) {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) return { ok: false, code: 'INVALID_INPUT', field: 'input' };
  for (const k of Object.keys(arg)) if (k !== 'followupId') return { ok: false, code: 'INVALID_INPUT', field: k };
  if (typeof arg.followupId !== 'string' || !FU_ID_RE.test(arg.followupId)) return { ok: false, code: 'INVALID_INPUT', field: 'followupId' };
  return { ok: true, followupId: arg.followupId };
}

/** registerFollowUpMcsIPC(ctx, deps) — deps (tests): { autopilot, assist, assistDeps }. */
function registerFollowUpMcsIPC(ctx, deps) {
  const c = ctx || {};
  const d = deps || {};
  handle('autopilot:fu-send-mcs', async (_e, arg) => {
    try {
      const v = validateSendMcsInput(arg);
      if (!v.ok) return v;
      const ap = d.autopilot || require('../autopilot');
      const assist = d.assist || require('../scrapers/followup_assist');
      const r = await assist.sendMcsBuddy(ap, v.followupId, d.assistDeps);
      if (r && r.ok) {
        try { if (typeof c.sendToWindow === 'function') c.sendToWindow('autopilot:changed', { at: Date.now(), source: 'user' }); } catch (_) {}
      }
      return r || { ok: false, code: 'UNAVAILABLE' };
    } catch (e) {
      const code = (e && typeof e.code === 'string' && e.code) || 'INTERNAL';
      try { logger.debug('autopilot:fu-send-mcs failed: ' + code); } catch (_) {}
      return { ok: false, code };
    }
  });
}

module.exports = { registerFollowUpMcsIPC, validateSendMcsInput };
