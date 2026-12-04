'use strict';
// Synthetic contacts shaped like the Slack probe (names are made up). Each entry carries the role the classifier
// should suggest. Used by tests/role-suggestion.test.js.
const OWN = 'TOWN';
const MCS_TITLES = ['MCS Fleet Specialist', 'ROC Fleet Coordinator'];
const OTHER_TITLES = ['Fleet Asset Specialist', 'Sr Vendor Performance Manager', 'Site Leader', 'AFP Fleet Coordinator'];

function amazon(i, title) {
  return { name: 'Amazon Person ' + i, email: 'person' + i + '@amazon.com', title, slackTeamId: OWN, slackFlags: {}, slackLookup: 'ok' };
}

const amazonEmployees = [];
for (let i = 0; i < 28; i++) {
  const mcs = i < 4;
  const title = mcs ? MCS_TITLES[i % 2] : OTHER_TITLES[i % OTHER_TITLES.length];
  amazonEmployees.push({ contact: amazon(i, title), expect: { role: 'internal', confidence: 'high', alt: mcs ? 'mcs' : undefined } });
}

const connect = (name, company, over) => Object.assign({
  name, email: '', title: 'Dispatcher', slackTeamId: 'TCONN' + name.length, slackTeamName: company, slackFlags: { connect: true }, slackLookup: 'ok',
}, over || {});

const carriers = ['Sharpfleet LLC', 'Nozama Logistics LLC', 'Energicofreight', 'York Transportation Solutions']
  .map((company, i) => ({ contact: connect('Carrier ' + i, company), expect: { role: 'carrier', confidence: 'medium', company } }));

const vendor = { contact: connect('Petro Rep', 'Ta Petro', { title: 'Service Writer' }), expect: { role: 'vendor', confidence: 'medium', company: 'Ta Petro' } };

const bots = [0, 1, 2, 3].map((i) => ({ contact: { name: 'Bot ' + i, slackTeamId: OWN, slackFlags: { bot: true } }, expect: { role: 'hide', confidence: 'high' } }));
const deactivated = [0, 1].map((i) => ({ contact: { name: 'Gone ' + i, email: 'gone' + i + '@amazon.com', slackTeamId: OWN, slackFlags: { deleted: true } }, expect: { role: 'archive', confidence: 'high' } }));
const notFound = [0, 1, 2, 3, 4].map((i) => ({ contact: { name: 'Missing ' + i, slackLookup: 'user_not_found' }, expect: { role: 'archive', confidence: 'high' } }));
const gmailOnly = { contact: { name: 'Solo Gmail', email: 'solo@gmail.com', title: '', slackTeamId: OWN, slackFlags: {}, slackLookup: 'ok' }, expect: { role: null } };
const stranger = { contact: { name: 'Stranger', slackFlags: { stranger: true }, slackLookup: 'ok' }, expect: { role: 'carrier', confidence: 'low' } };

module.exports = { OWN, amazonEmployees, carriers, vendor, bots, deactivated, notFound, gmailOnly, stranger };
