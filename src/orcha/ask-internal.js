/**
 * ask-internal.js
 * Retired: internal Q&A moved to src/orcha/internal-qa.js (Amazon Quick through
 * the relay, query-only). The old AITeammate Slack-DM relay is gone.
 *
 * AITEAMMATE_CHANNEL stays exported for the Slack DM auto-reply loop guard
 * (src/scrapers/slack_dm_autoreply.js), so a hand-sent DM to AITeammate is
 * still never auto-answered.
 */
// The AITeammate DM channel id (internal Amazon AI agent).
const AITEAMMATE_CHANNEL = 'D0BTCKCQKA9';
module.exports = { AITEAMMATE_CHANNEL };
