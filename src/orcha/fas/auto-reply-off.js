'use strict';
/**
 * orcha/fas/auto-reply-off.js — shared pieces of the per-contact auto-reply switch (DESIGN 10.6).
 *
 * The engines (slack_dm_autoreply, slack_channel_watch) call blocked(slackId) after the global switch and after
 * the durable claim, and before any AI or legacy reply. For an Off contact they:
 *   - write a log entry {status:'manual_reply_needed', senderId} to their own reply log,
 *   - mark the claim delivered-as-silence with NO_REPLY_MARK,
 *   - advance the watermark and skip the message.
 *
 * "Needs reply" for a contact = entries with status manual_reply_needed, senderId = contact.slackId and a Slack ts
 * newer than contact.lastManualReplyAt (absent = all). It clears when the operator replies in the same conversation
 * (noteOwnReplies, via the engines' existing history reads) or with "Mark handled" (people:mark-handled).
 */

const STATUS = 'manual_reply_needed';
const REASON_CODE = 'AUTO_REPLY_OFF';
const NO_REPLY_MARK = 'no-reply:' + REASON_CODE;
const LOG_TITLE = 'Auto-reply off';
const LOG_REPLY = '(auto-reply off for this contact)';
const DM_LOG_KEY = 'slackDMReplies';
const CHANNEL_LOG_KEY = 'slackChannelReplies';

const _tsNum = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
const _key = (id) => String(id || '').trim().toUpperCase();

/** blocked(slackId) -> true only for an existing contact with autoReply 'off'; a lookup error is false. */
function blocked(slackId) {
  try { return require('./sender-profiles').autoReplyBlocked(slackId); } catch (_) { return false; }
}

/** A reply-log entry for a message the app did not answer. `extra` carries the engine's own fields (channelName, wasMentioned). */
function logEntry(base, extra) {
  return Object.assign({
    id: base.channelId + ':' + base.ts, channelId: base.channelId, ts: base.ts, replyTs: null, question: base.text || '',
    reply: LOG_REPLY, inScope: true, category: null, title: LOG_TITLE, createdAt: new Date().toISOString(),
    status: STATUS, senderId: base.senderId || '',
  }, extra || {});
}

/** Entries still waiting for the operator's own reply, for one contact. */
function needsReplyCount(contact, logs) {
  if (!contact || !contact.slackId) return 0;
  const since = _tsNum(contact.lastManualReplyAt);
  const who = _key(contact.slackId);
  let n = 0;
  for (const list of Array.isArray(logs) ? logs : []) {
    for (const e of Array.isArray(list) ? list : []) {
      if (e && e.status === STATUS && _key(e.senderId) === who && _tsNum(e.ts) > since) n++;
    }
  }
  return n;
}

function _contactBySlack(contacts, slackId) {
  const k = _key(slackId);
  return (Array.isArray(contacts) ? contacts : []).find((c) => c && c.slackId && _key(c.slackId) === k) || null;
}

/**
 * noteOwnReplies(messages, {channelId, myUserId, mode}, deps?) — the operator's own later message clears "Needs reply".
 *   mode 'dm'      (DM history read): any own message after an entry's ts in that conversation clears it.
 *   mode 'channel' (channel read, thread replies merged in): only an own reply in the entry's thread (threadTs === entry ts).
 * Writes lastManualReplyAt = that Slack ts through contactBook.upsert({id, lastManualReplyAt}, {operator:false, via:'reply-seen'}).
 * Returns the number of contacts updated. Never throws.
 */
function noteOwnReplies(messages, opts, deps) {
  try {
    const o = opts || {};
    const d = deps || {};
    if (!o.myUserId || !Array.isArray(messages)) return 0;
    const own = messages.filter((m) => m && m.userId === o.myUserId && m.ts);
    if (!own.length) return 0;
    const store = d.store || require('../../store');
    const logKey = o.mode === 'channel' ? CHANNEL_LOG_KEY : DM_LOG_KEY;
    const log = store.load(logKey, []);
    const pending = (Array.isArray(log) ? log : []).filter((e) => e && e.status === STATUS && e.channelId === o.channelId && e.senderId);
    if (!pending.length) return 0;
    const latestBySender = new Map();
    for (const e of pending) {
      const after = own.filter((m) => _tsNum(m.ts) > _tsNum(e.ts)
        && (o.mode === 'channel' ? String(m.threadTs || m.thread_ts || '') === String(e.ts) : true));
      if (!after.length) continue;
      const best = after.reduce((a, m) => (_tsNum(m.ts) > _tsNum(a.ts) ? m : a)).ts;
      const k = _key(e.senderId);
      if (!latestBySender.has(k) || _tsNum(best) > _tsNum(latestBySender.get(k))) latestBySender.set(k, best);
    }
    if (!latestBySender.size) return 0;
    const contacts = store.load('contacts', []);
    const contactBook = d.contactBook || require('../../services/contact-book');
    let updated = 0;
    for (const [k, ts] of latestBySender) {
      const c = _contactBySlack(contacts, k);
      if (!c || _tsNum(ts) <= _tsNum(c.lastManualReplyAt)) continue;
      const r = contactBook.upsert({ id: c.id, lastManualReplyAt: ts }, { operator: false, via: 'reply-seen' });
      if (r && r.ok) updated++;
    }
    return updated;
  } catch (_) { return 0; }
}

/** Slack-style ts for "now" (seconds.microseconds), the format lastManualReplyAt is compared in. */
function slackTsNow(nowMs) {
  const ms = Number.isFinite(nowMs) ? nowMs : Date.now();
  return (Math.floor(ms / 1000)) + '.' + String((ms % 1000) * 1000).padStart(6, '0');
}

module.exports = {
  STATUS, REASON_CODE, NO_REPLY_MARK, LOG_TITLE, LOG_REPLY, DM_LOG_KEY, CHANNEL_LOG_KEY,
  blocked, logEntry, needsReplyCount, noteOwnReplies, slackTsNow,
};
