'use strict';
/**
 * asana/email-export.js -- READ-ONLY SOS/EOS email export for the Asana tab.
 *
 * Builds the same HTML the scheduler sends (scrapers/emailBuilder.buildEmail,
 * same unit mapping as scheduler/pipeline._buildScopeEmail) so it can be copied
 * or dragged into Asana. It never sends anything and never advances the
 * change-summary snapshot (buildEmail only saves one when saveSnapshot:true is
 * passed, which this module never does). The SOS/EOS builder and scheduler are
 * not modified.
 *
 *   listScopes()                          -> [{ key, operator, domicile, to:[], cc:[] }]
 *   defaultSeries(date?)                  -> 'SOS' (before noon) | 'EOS'
 *   build({ operator, domicile, series }) -> { subject, html, text, slot, builtAt }
 *   outlookHeaderHtml(msg) / outlookHeaderText(msg)
 *   toEml(msg)                            -> RFC 822 string (opens in Outlook as a draft)
 */
const store = require('../store');

// Same unit shape the scheduler passes to buildEmail.
function _units() {
  const fd = store.load('fleetData', { rows: [] });
  const rows = Array.isArray(fd && fd.rows) ? fd.rows : [];
  return rows.map((r) => ({
    id: r.equipmentId || '', op: r.operator || '', site: r.domicileSite || '',
    model: (r.manufacturer || r.make || '').trim() || '--',
    bodyType: r.bodyType || r.assetType || '', fuelType: r.fuelType || '',
    atsState: r.lifecycleState || '', relayStatus: r.lifecycleReason || '',
    riskScore: r.riskScore || 0,
    riskTier: r.riskScore >= 75 ? 'HIGH' : r.riskScore >= 50 ? 'MEDIUM' : 'LOW',
    vendor: r.vendor || '', duration: r.workDuration || '',
    issue: r.issueDetails || '', created: r.created || '',
    altId: r.alternativeId || '', serviceUrl: r.serviceUrl || '',
    offsiteShopEvent: r.offsiteShopEvent || '', offsiteShopEventUrl: r.offsiteShopEventUrl || '',
    savedRepairStatus: r.savedRepairStatus || '', savedPrimaryComponent: r.savedPrimaryComponent || '',
    savedSalesforceCase: r.savedSalesforceCase || r.salesforceCase || '',
    savedSalesforceCaseUrl: r.savedSalesforceCaseUrl || r.salesforceCaseUrl || '',
    savedOffsiteEvent: r.savedOffsiteEvent || '', savedOffsiteUrl: r.savedOffsiteUrl || '',
    savedNotes: r.savedNotes || '', insightsList: r.insightsList || [], geofence: r.geofence || '',
  }));
}

function _loadOpEmails() {
  try {
    const fs = require('fs');
    const { P } = require('../config/paths');
    if (fs.existsSync(P.opEmails)) return JSON.parse(fs.readFileSync(P.opEmails, 'utf8'));
  } catch (_) {}
  return {};
}

// The scopes the scheduler emails (same recipient resolution), falling back to
// the operators present in the fleet data when no recipients are configured.
function listScopes() {
  let scopes = [];
  try {
    const { resolveRecipients } = require('../scheduler/pipeline');
    const spEmails = (store.load('spConfig', {}) || {}).emails || {};
    scopes = resolveRecipients(_loadOpEmails(), spEmails) || [];
  } catch (_) { scopes = []; }
  if (!scopes.length) {
    const ops = Array.from(new Set(_units().map((u) => u.op).filter(Boolean))).sort();
    scopes = ops.map((op) => ({ key: op, operator: op, domicile: 'ALL', to: [], cc: [] }));
  }
  return scopes.map((s) => ({ key: String(s.key), operator: String(s.operator || ''), domicile: String(s.domicile || 'ALL'),
    to: Array.isArray(s.to) ? s.to : [], cc: Array.isArray(s.cc) ? s.cc : [] }));
}

function defaultSeries(d) {
  const x = d || new Date();
  return x.getHours() < 12 ? 'SOS' : 'EOS';
}

function build(opts) {
  const o = opts || {};
  const series = o.series === 'EOS' ? 'EOS' : 'SOS';
  const slot = series === 'SOS' ? 'AM' : 'PM';
  const operator = String(o.operator || '');
  const domicile = o.domicile && o.domicile !== 'ALL' ? String(o.domicile) : 'ALL';
  const builder = require('../scrapers/emailBuilder');
  const html = builder.buildEmail({
    operator, domicile, units: _units(), slot, testMode: false,
    relayCache: store.load('relayCache', {}), notesStore: store.load('notesStore', {}), emailNote: '',
  });
  if (!html || html.length < 100) throw new Error('No email content was generated for ' + operator + (domicile !== 'ALL' ? ' / ' + domicile : ''));
  let subject = 'Fleet Status ' + operator + (domicile !== 'ALL' ? ' / ' + domicile : '') + ' — ' + series + ' ' + slot;
  if (builder.buildEmail && builder.buildEmail._lastSubjectSuffix) subject += builder.buildEmail._lastSubjectSuffix;
  return { subject, html, text: htmlToText(html), slot, series, operator, domicile, builtAt: new Date().toISOString() };
}

// ── HTML -> readable plain text (tables become tab/line separated) ──────────
function _decode(s) {
  return s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
function htmlToText(html) {
  let s = String(html || '');
  s = s.replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|h[1-6]|li|tr|table|section)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ').replace(/<\/t[dh]>/gi, '\t');
  s = s.replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, txt) => {
    const t = txt.replace(/<[^>]+>/g, '').trim();
    return t && !href.startsWith('mailto:') && t !== href ? t + ' (' + href + ')' : t || href;
  });
  s = _decode(s.replace(/<[^>]+>/g, ''));
  return s.split('\n').map((l) => l.replace(/[ \t]+$/g, '').replace(/^[ \t]+/, '')).join('\n')
    .replace(/\t{2,}/g, '\t').replace(/\n{3,}/g, '\n\n').trim();
}

// ── Outlook-style header (like a forwarded message) ──────────────────────────
function _sentLabel(iso) {
  const d = iso ? new Date(iso) : new Date();
  // Outlook style: "Wednesday, December 2, 2026 8:00 AM"
  const date = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return date + ' ' + time;
}
function _esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function outlookHeaderText(msg) {
  const lines = ['Sent: ' + _sentLabel(msg.builtAt)];
  if (msg.to && msg.to.length) lines.push('To: ' + msg.to.join('; '));
  if (msg.cc && msg.cc.length) lines.push('Cc: ' + msg.cc.join('; '));
  lines.push('Subject: ' + msg.subject);
  return lines.join('\n');
}
function outlookHeaderHtml(msg) {
  const row = (k, v) => '<b>' + k + ':</b> ' + _esc(v) + '<br>';
  return '<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt;color:#000;border-top:1px solid #e1e1e1;padding-top:6px;margin-bottom:10px">'
    + row('Sent', _sentLabel(msg.builtAt))
    + (msg.to && msg.to.length ? row('To', msg.to.join('; ')) : '')
    + (msg.cc && msg.cc.length ? row('Cc', msg.cc.join('; ')) : '')
    + row('Subject', msg.subject) + '</div>';
}

// ── .eml (RFC 822, multipart/alternative, X-Unsent so Outlook opens a draft) ─
function _b64Lines(str) {
  return Buffer.from(String(str || ''), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
}
function _encWord(s) {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}
function toEml(msg) {
  const boundary = '----=_FleetOps_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const head = [
    'MIME-Version: 1.0',
    'Date: ' + new Date(msg.builtAt || Date.now()).toUTCString(),
    'Subject: ' + _encWord(String(msg.subject || 'Fleet Status')),
  ];
  if (msg.to && msg.to.length) head.push('To: ' + msg.to.join(', '));
  if (msg.cc && msg.cc.length) head.push('Cc: ' + msg.cc.join(', '));
  head.push('X-Unsent: 1', 'Content-Type: multipart/alternative; boundary="' + boundary + '"');
  return head.join('\r\n') + '\r\n\r\n'
    + '--' + boundary + '\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + _b64Lines(msg.text || htmlToText(msg.html))
    + '--' + boundary + '\r\nContent-Type: text/html; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n' + _b64Lines(msg.html)
    + '--' + boundary + '--\r\n';
}

function safeFileName(subject) {
  return (String(subject || 'Fleet Status').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Fleet Status') + '.eml';
}

module.exports = { listScopes, defaultSeries, build, htmlToText, outlookHeaderHtml, outlookHeaderText, toEml, safeFileName };
