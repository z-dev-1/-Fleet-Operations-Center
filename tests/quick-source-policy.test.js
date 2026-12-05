// tests/quick-source-policy.test.js — the Quick untrusted-source policy (design
// 2.5 table, 2.14). Pins the exact QUICK_UNTRUSTED_SOURCES set and fails when an
// AI caller in src/ uses a source / reason label nobody has classified, so a new
// caller that embeds email bodies or other people's messages cannot reach Quick
// without a decision. Static text scan, not a parser.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'quick-source-policy-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);
const relay = require('../src/orcha/relay');
const T = relay.__test__;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

const EXPECTED_UNTRUSTED = [
  'reason:email-triage', 'email_actions', 'slack_dm_legacy', 'slack_channel_draft', 'slack_chime_in_gate',
  'slack_directed_gate', 'ready_pickup_reply', 'fas_agent', 'fas_shadow',
];

// Trusted (fleet-system records, the user's own text) and already-isolated
// sources, from the design 2.5 table. Isolated ones are gated by the isolated path.
const REVIEWED_TRUSTED = new Set([
  // trusted
  'pm_alert_reply', 'pm_alert_fanout', 'ready_pickup_notice',
  'fleet_chat', 'ui_ai_ask', 'orcha_action:fab', 'orcha_action:chat', 'orcha_action:slack-justme',
  'briefing', 'heartbeat-auto', 'deep_scan', 'deep_scan_unit', 'repair_intel_unit', 'repair_intel_analysis',
  'escalation_suggest', 'carrier_briefing', 'breakdown_analysis', 'breakdown_summary', 'rca_autofill',
  'dbr_lookup', 'dbr_parse', 'volvo_ck82', 'aperia_share', 'offline_rewrite', 'timeline_digest',
  'repair_timeline', 'reason:relay-reconcile', 'reason:tasks', 'unknown',
  // isolated:true at the call site (untrusted, gated by the isolated path)
  'email_intel', 'carrier_intel', 'fleet_dbr', 'autopilot-followup', 'autopilot',
  // Classified from the first scan (FEAT-003), by reading the call site:
  'reason:repair_timeline',  // src/repair-timeline/ai-summary.js: label next to source 'repair_timeline' (source wins in reason())
  'reason:autopilot',        // src/autopilot/agent-adapter.js: label next to source 'autopilot', isolated:true
  'fab',                     // src/ipc/ai.js: processOrchaAction opts.source -> relay source 'orcha_action:fab'
  'slack-justme',            // src/scrapers/slack_channel_watch.js: processOrchaAction opts.source -> 'orcha_action:slack-justme';
                             //   the turn with shared context goes through untrustedContext -> isolated:true
  'internal_qa',             // src/orcha/internal-qa.js: Z's own internal question, query-only preamble
                             //   (also the src/ipc/ai.js reply payload tag for ASK_INTERNAL)
  'orcha_action:',           // src/ipc/ai.js: prefix of 'orcha_action:' + (opts.source || 'chat'); composed values are listed above
]);

// source:/label: literals the scan picks up that are not AI sources (data and
// record tags, supervisor job labels, scanner false positives).
const NOT_AI_SOURCE_TAGS = new Set([
  'deep-scan',               // src/orcha/deep-scan.js findings tag
  'domicileGeo', 'fleet', 'phonetool', 'profile', 'vendors', // src/ipc/baseball-card.js field sources
  'aap', 'offsite', 'relay', 'timeline', 'uptake', // src/orcha/canonical_state.js evidence sources
  'ai', 'manual',            // src/ipc/daily-tasks.js task origin tags
  'email',                   // src/scrapers/email_actions.js timeline evidence record tag
  'guard', 'sync',           // src/sync/index.js error record tags
  'reason:Daily task generation',  // src/ipc/daily-tasks.js supervisor job label (not a reason() label)
  'reason:Email triage auto-scan', // src/scrapers/email_triage.js supervisor job label (not a reason() label)
  'VRE', 'RCA',              // src/rca/autofill.js site-primary-vendor capture source tags (not reason() labels)
  'reason:normal',           // src/orcha/relay.js: `label ? label : 'normal'` in _releaseSlot (scanner false positive)
]);

// Used only with bedrock.readFileWithVision, never with a relay lane.
const VISION_ONLY_SOURCES = new Set(['vision', 'vision_image', 'vision_document', 'vision_fas_attachment']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

const CALLS_AI = /relay\.ask\b|askWithTimeout\b|askOrcha\b|\breason\(/;
const CALLS_REASON = /\breason\(/;
const LITERAL = /\b(source|label)\s*:\s*(['"`])([^'"`\n]*)\2/g;

function scan() {
  const found = new Map(); // literal -> Set(files)
  for (const file of walk(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!CALLS_AI.test(text)) continue;
    const hasReason = CALLS_REASON.test(text);
    let m;
    LITERAL.lastIndex = 0;
    while ((m = LITERAL.exec(text))) {
      if (m[3].includes('${')) continue; // template with interpolation: not a literal
      if (m[1] === 'label' && !hasReason) continue;
      const v = m[1] === 'label' ? 'reason:' + m[3] : m[3];
      if (!found.has(v)) found.set(v, new Set());
      found.get(v).add(path.relative(ROOT, file).replace(/\\/g, '/'));
    }
  }
  return found;
}

describe('Quick untrusted-source policy', () => {
  it('QUICK_UNTRUSTED_SOURCES is exactly the 9 approved values', () => {
    expect([...T.QUICK_UNTRUSTED_SOURCES].sort()).toEqual([...EXPECTED_UNTRUSTED].sort());
    expect(Object.isFrozen(T.QUICK_UNTRUSTED_SOURCES)).toBe(true);
  });
  it('the lists do not overlap', () => {
    for (const s of EXPECTED_UNTRUSTED) {
      expect(REVIEWED_TRUSTED.has(s)).toBe(false);
      expect(NOT_AI_SOURCE_TAGS.has(s)).toBe(false);
    }
    for (const s of REVIEWED_TRUSTED) expect(NOT_AI_SOURCE_TAGS.has(s)).toBe(false);
  });
  it('every source:/label: literal in an AI-calling src file is classified', () => {
    const found = scan();
    expect(found.size).toBeGreaterThan(20); // the scan actually ran
    const unknown = [];
    for (const [v, files] of found) {
      if (T.QUICK_UNTRUSTED_SOURCES.has(v) || REVIEWED_TRUSTED.has(v) || NOT_AI_SOURCE_TAGS.has(v)) continue;
      unknown.push(v + ' (in ' + [...files].join(', ') + ')');
    }
    expect(unknown, 'Unclassified AI source literal(s). Read the call site and add each to QUICK_UNTRUSTED_SOURCES '
      + '(src/orcha/relay.js, needs approval) if its prompt carries email content or other people\'s messages, '
      + 'else to REVIEWED_TRUSTED or NOT_AI_SOURCE_TAGS here: ' + unknown.join('; ')).toEqual([]);
    for (const s of EXPECTED_UNTRUSTED) {
      if (s === 'fas_agent' || s === 'fas_shadow') continue; // set through variables in src/orcha/fas
      expect(found.has(s), s + ' literal still present in src').toBe(true);
    }
  }, 30000); // full src/ scan; can pass 5 s on a busy full-suite run
  it('every SOURCE_PRIORITY key is classified', () => {
    const unknown = Object.keys(T.SOURCE_PRIORITY).filter((k) => !(T.QUICK_UNTRUSTED_SOURCES.has(k)
      || REVIEWED_TRUSTED.has(k) || NOT_AI_SOURCE_TAGS.has(k) || VISION_ONLY_SOURCES.has(k)));
    expect(unknown, 'Unclassified SOURCE_PRIORITY key(s): ' + unknown.join(', ')).toEqual([]);
  });
  it('REVIEWED_TRUSTED holds the variable / injected sources from the design table', () => {
    for (const s of ['deep_scan', 'deep_scan_unit', 'repair_intel_unit', 'repair_intel_analysis', 'escalation_suggest', 'dbr_parse']) {
      expect(REVIEWED_TRUSTED.has(s)).toBe(true);
    }
  });
});
