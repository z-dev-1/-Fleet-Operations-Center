'use strict';
/**
 * ai-context.js — Fleet data context builder for AI prompts
 *
 * Provides rich, accurate fleet context to any AI call (Slack DM replies,
 * partner channel replies, Orcha chat, etc.) so the AI can give real,
 * data-driven answers instead of generic "I'll follow up" responses.
 *
 * Includes:
 *   - Fleet summary (total, unavail, offsite, available)
 *   - Full details for any unit mentioned in the message
 *   - Repair timeline, vendor, notes, PM dates, risk scores
 *   - Predictive maintenance data (Uptake risk scores, insights)
 *   - Recently active units (for context when no specific unit is mentioned)
 */

const store  = require('../store');
const logger = require('../utils/logger')('ai-context');

/**
 * buildFleetContext(messageText, opts)
 * @param {string} messageText - The incoming message to analyze for unit references
 * @param {object} opts - { maxUnits, includeTimeline, includePM, includeRisk }
 * @returns {string} Context block to inject into AI prompt
 */
function buildFleetContext(messageText, opts = {}) {
  const maxUnits       = opts.maxUnits || 10;
  const includeTimeline = opts.includeTimeline !== false;
  const includePM      = opts.includePM !== false;
  const includeRisk    = opts.includeRisk !== false;

  const fd         = store.load('fleetData', {});
  let rows         = fd.rows || [];
  const notesStore = store.load('notesStore', {});

  // Per-operator data scoping (channel/contact): when allowedOperators is set,
  // restrict ALL fleet context to those operators. Empty/undefined = full (unchanged).
  if (Array.isArray(opts.allowedOperators) && opts.allowedOperators.length) {
    const _allowOps = opts.allowedOperators.map(function(o){ return String(o||'').toUpperCase().trim(); }).filter(Boolean);
    if (_allowOps.length) rows = rows.filter(function(r){ return _allowOps.indexOf((r.operator||'').toUpperCase()) !== -1; });
  }

  if (!rows.length) return '\n\n[No fleet data available — sync may not have run yet]';

  // ── Fleet Summary ──────────────────────────────────────────────────────
  const unavail  = rows.filter(r => (r.lifecycleState || '').toLowerCase().includes('unavail'));
  const offsite  = unavail.filter(r => (r.lifecycleReason || '').toLowerCase().includes('offsite'));
  const highRisk = rows.filter(r => (r.riskScore || 0) >= 70);

  let context = '\n\n=== LIVE FLEET DATA ===\n';
  context += 'Total units: ' + rows.length + ' | Unavailable: ' + unavail.length +
    ' | Offsite at vendor: ' + offsite.length + ' | Available: ' + (rows.length - unavail.length) +
    ' | High risk (70+): ' + highRisk.length + '\n';
  // SCAC == operator. A partner asking "does the SCAC exist" / "what's the SCAC"
  // is asking about the OPERATOR code. Surface the known operators/SCACs so the
  // AI answers instead of punting (these questions failed before this note).
  const _scacs = [...new Set(rows.map(r => (r.operator || '').toUpperCase().trim()).filter(Boolean))];
  if (_scacs.length) {
    context += 'SCAC = operator. Known SCACs/operators in the fleet (' + _scacs.length + '): ' + _scacs.join(', ') + '.\n';
  }
  // Authoritative domicile count + list, computed LIVE from the fleet data so
  // "how many domiciles/operators do I have" answers from the real scrape (not
  // an inference from the few units shown, and not a stale configured list).
  const _domiciles = [...new Set(rows.map(r => (r.domicileSite || r.domicile || r.site || '').toUpperCase().trim()).filter(Boolean))].sort();
  if (_domiciles.length) {
    context += 'Domiciles/sites in the fleet (' + _domiciles.length + '): ' + _domiciles.join(', ') + '.\n';
  }
  context += 'COUNTS (authoritative, from live fleet data): ' + _domiciles.length + ' domiciles, ' + _scacs.length + ' operators/SCACs, ' + rows.length + ' total units. When asked how many domiciles or operators, use THESE numbers.\n';

  // ── Resolve what the message is ABOUT ───────────────────────────────────
  // One intelligent resolver understands units, domicile SITES, and OPERATORS
  // (and vendors) by matching against the REAL values in the data — whole-token,
  // case-insensitive — so short codes like "ABE40" (a site) resolve correctly
  // instead of falling through every brittle regex. See resolveEntities().
  const resolved = resolveEntities(messageText, rows);

  if (resolved.units.length) {
    context += '\n--- UNITS MENTIONED IN THIS MESSAGE ---\n';
    resolved.units.slice(0, maxUnits).forEach(id => {
      context += _buildUnitDetail(id, rows, notesStore, { includeTimeline, includePM, includeRisk });
    });
  }

  // Site / operator focus: if the message named a domicile site or operator,
  // build a focused group report so the AI can actually summarize it.
  resolved.groups.slice(0, 3).forEach(g => {
    context += _buildGroupSummary(g, rows, { includeRisk });
  });

  // Contact / reference-data lookups (vendor POCs, addresses, phone/email,
  // site addresses, people). These questions ("Ryder POC for Allentown?",
  // "address for Horwith?", "James Amerit contact info") used to fail because
  // the contacts store was never injected into the prompt — the data exists,
  // the AI just couldn't see it. See _buildContactContext.
  // Internal audiences (FAS/MCS — same signal as allowRoster) may see sensitive
  // site fields (gate code, key location); external carriers/vendors may NOT.
  context += _buildContactContext(messageText, rows, { internal: !!opts.allowRoster });

  // FAS roster — INTERNAL only (personnel data). Opt-in via opts.allowRoster.
  if (opts.allowRoster) {
    context += _buildRosterContext(messageText);
  }
  // FAS knowledge base — TWO-TIER by audience:
  //   • opts.allowRoster (internal) → full KB (approval dollars, escalation,
  //     ownership, vendor routing, glossary).
  //   • opts.knowledgeAudience === 'external' → SHAREABLE tier only (glossary +
  //     general vendor routing); internal-only sections withheld.
  // Both only when the message is actually a judgment/process/term question.
  const _kbAudience = opts.allowRoster ? 'internal' : (opts.knowledgeAudience === 'external' ? 'external' : null);
  if (_kbAudience) {
    context += _buildKnowledgeContext(messageText, _kbAudience);
  }

  if (!resolved.units.length && !resolved.groups.length) {
    // Nothing specific referenced — include ALL unavailable units with full
    // breakdown details (same fields as a specific-unit query) plus a condensed
    // timeline (last 3 entries) so the AI can give a meaningful summary of each.
    // Even at 70 units this fits within Orcha's context window.
    context += '\n--- ALL UNAVAILABLE UNITS (' + unavail.length + ') ---\n';
    unavail.forEach(r => {
      context += _buildUnitDetail(r.equipmentId, rows, notesStore, {
        includeTimeline: true,
        includePM: true,
        includeRisk: true,
        timelineLines: 3,  // condensed: last 3 entries per unit for general summary
      });
    });
  }

  return context;
}

// ── resolveEntities(text, rows) ────────────────────────────────────────────────
// The single "understand what the user means" resolver. Returns:
//   { units:   [equipmentId, ...],           // exact unit IDs found in the message
//     groups:  [{ kind:'site'|'operator'|'vendor', value, rows:[...] }, ...] }
// Matching is against the ACTUAL distinct values present in the fleet data,
// as whole tokens (word-boundary), case-insensitive, longest-match-first so
// "ABEOW01" wins over "ABEOW" and "ABE40" is matched as its own site. This
// replaces the scattered /\d{5,8}/ + substring+length>2 checks that couldn't
// recognize real short codes.
function resolveEntities(text, rows) {
  const out = { units: [], groups: [] };
  if (!text || !rows || !rows.length) return out;
  const upper = ' ' + text.toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ';
  const tokenRe = (v) => new RegExp('(^| )' + v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( |$)');

  // Distinct real values from the data
  const uniq = (arr) => [...new Set(arr.filter(Boolean))];
  const unitIds = uniq(rows.map(r => (r.equipmentId || '').toUpperCase()));
  const sites   = uniq(rows.map(r => (r.domicileSite || '').toUpperCase()));
  const ops     = uniq(rows.map(r => (r.operator || '').toUpperCase()));
  const vendors = uniq(rows.map(r => (r.vendor || '').toUpperCase()));

  // Longest-first so more specific codes win (ABEOW01 before ABEOW before ABE)
  const byLenDesc = (a, b) => b.length - a.length;

  // Units — exact whole-token match
  unitIds.sort(byLenDesc).forEach(id => {
    if (id.length >= 3 && tokenRe(id).test(upper) && !out.units.includes(id)) out.units.push(id);
  });

  // Track which tokens are already claimed by a unit so a site/op inside a unit
  // ID doesn't double-match.
  const claimed = new Set(out.units);

  const addGroup = (kind, value) => {
    if (!value || value.length < 2) return;
    if (claimed.has(value)) return;
    if (tokenRe(value).test(upper)) {
      const groupRows = rows.filter(r =>
        (kind === 'site'     && (r.domicileSite || '').toUpperCase() === value) ||
        (kind === 'operator' && (r.operator     || '').toUpperCase() === value) ||
        (kind === 'vendor'   && (r.vendor       || '').toUpperCase() === value)
      );
      if (groupRows.length && !out.groups.some(g => g.value === value && g.kind === kind)) {
        out.groups.push({ kind, value, rows: groupRows });
        claimed.add(value);
      }
    }
  };

  // Sites first (most common ask), then operators, then vendors — longest-first.
  sites.sort(byLenDesc).forEach(s => addGroup('site', s));
  ops.sort(byLenDesc).forEach(o => addGroup('operator', o));
  vendors.sort(byLenDesc).forEach(v => addGroup('vendor', v));

  return out;
}

// Build a focused summary block for a site/operator/vendor group.
function _buildGroupSummary(group, allRows, opts) {
  const kindLabel = group.kind === 'site' ? 'DOMICILE SITE'
                  : group.kind === 'operator' ? 'OPERATOR / SCAC'
                  : 'VENDOR';
  const gRows   = group.rows;
  const unavail = gRows.filter(r => (r.lifecycleState || '').toLowerCase().includes('unavail'));
  const avail   = gRows.length - unavail.length;
  const uptake  = gRows.length ? Math.round((avail / gRows.length) * 100) : 0;

  let s = '\n--- ' + kindLabel + ': ' + group.value + ' ---\n';
  s += 'Units: ' + gRows.length + ' | Available: ' + avail + ' | Unavailable: ' + unavail.length +
       ' | Uptake: ' + uptake + '%\n';
  if (unavail.length) {
    s += 'Unavailable units:\n';
    unavail.slice(0, 25).forEach(r => {
      const risk = (opts && opts.includeRisk && r.riskScore) ? ' | Risk:' + r.riskScore : '';
      const dur  = r.workDuration ? ' | Down:' + r.workDuration : '';
      s += '• ' + r.equipmentId + ' | ' + (r.vendor || 'no vendor') + ' | ' +
        (r.lifecycleReason || r.lifecycleState || '') +
        (r.issueDetails ? ' | ' + r.issueDetails.slice(0, 80) : '') + dur + risk + '\n';
    });
  } else {
    s += '(All units at ' + group.value + ' are currently available.)\n';
  }
  return s;
}

// ── Contact / reference-data context ───────────────────────────────────────
// Injects matching entries from the `contacts` store (vendors, domicile sites,
// people) so the AI can answer reference questions instead of punting with
// "let me look into that". The contacts store already holds vendor POCs,
// addresses, phones, emails, and site addresses — it just was never surfaced
// to the DM/channel AI. Strategy:
//   1. If the message names a known vendor/site/person (whole-word), inject the
//      full record(s) for those.
//   2. If the message asks a reference-type question (address / phone / email /
//      POC / contact / who / where) but nothing matched by name, inject a
//      compact directory of ALL vendors + sites (small: <15 entries) so the AI
//      can still find e.g. "Horwith" even if it isn't a fleet-data vendor token.
const _DEALER_STOP = new Set(['ADDRESS', 'LOCATION', 'WHERE', 'CONTACT', 'PHONE', 'NUMBER', 'EMAIL', 'INFO', 'WHAT', 'WHICH', 'THAT', 'THIS', 'WITH', 'FROM', 'HAVE', 'FOR', 'THE', 'AND', 'TRUCK', 'TRUCKS', 'CENTER', 'CENTERS', 'SERVICE', 'REPAIR', 'UNIT', 'UNITS', 'SHOP', 'PLEASE', 'WORK']);
let _dealerRefreshing = false;

// Live locator, sync. Never fetches in the request path: with no snapshot loaded
// it fires one background refresh and returns null so this turn omits dealers.
function _dealerLocator() {
  try {
    const loc = require('../dealers/locator').getLocator();
    if (loc && typeof loc.peek === 'function' && loc.peek()) return loc;
    if (loc && typeof loc.ensureFresh === 'function' && !_dealerRefreshing) {
      _dealerRefreshing = true;
      Promise.resolve().then(() => loc.ensureFresh()).catch(() => {}).then(() => { _dealerRefreshing = false; });
    }
  } catch (_) { /* dealer data is optional */ }
  return null;
}

// Dealers named in the message: word n-grams resolved through the locator's
// deterministic dealerByName (unique match only, never guesses).
function _matchDealers(messageText) {
  const loc = _dealerLocator();
  if (!loc) return [];
  const snap = loc.peek();
  const words = String(messageText || '').replace(/['\u2019]s\b/gi, '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (let n = Math.min(3, words.length); n >= 1 && out.length < 3; n--) {
    for (let i = 0; i + n <= words.length && out.length < 3; i++) {
      const g = words.slice(i, i + n);
      if (g.every(w => w.length < 4 || _DEALER_STOP.has(w.toUpperCase()))) continue;
      let r = null;
      try { r = snap.dealerByName(g.join(' ')); } catch (_) { r = null; }
      if (r && r.dealer && !seen.has(r.dealer.key)) {
        seen.add(r.dealer.key);
        const v = loc.toLegacy(r.dealer);
        if (v) out.push(v);
      }
    }
  }
  return out;
}

function _siteCodesIn(rawUpper) {
  const m = String(rawUpper || '').match(/\b[A-Z]{3}\d{2}\b/g) || [];
  return Array.from(new Set(m)).slice(0, 3);
}

function _topDealersFor(sites) {
  const loc = sites.length ? _dealerLocator() : null;
  if (!loc) return [];
  let out = [];
  sites.forEach(code => { try { out = out.concat((loc.legacyVendors({ siteCode: code }) || []).slice(0, 5)); } catch (_) {} });
  return out;
}

function _buildContactContext(messageText, rows, ctxOpts = {}) {
  const _internal = !!ctxOpts.internal;   // gate sensitive site fields
  if (!messageText) return '';
  let contacts = [];
  try { contacts = store.load('contacts', []) || []; } catch (_) { contacts = []; }
  if (!Array.isArray(contacts)) contacts = [];

  const upper = ' ' + messageText.toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ';
  const rawUpper = (messageText || '').toUpperCase();
  const tokenRe = (v) => new RegExp('(^| )' + String(v).toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( |$)');

  // Is this a reference-type question at all? (address, contact, phone, etc.)
  const refQuestion = /\b(ADDRESS|LOCATION|WHERE|POC|CONTACT|PHONE|NUMBER|CALL|EMAIL|E-?MAIL|SCAC|REACH|WHO\b|INFO|HOOKED\s*UP)\b/.test(rawUpper);

  // Match contacts by name (whole-word-ish; also allow the first significant
  // word of a multi-word contact name, e.g. "Horwith" in "Horwith Trucks").
  const matched = [];
  contacts.forEach(c => {
    const name = (c.name || c.company || '').trim();
    if (!name) return;
    const nameU = name.toUpperCase();
    // Full-name substring, or any significant word (len>=4) of the name present.
    const words = nameU.split(/[^A-Z0-9]+/).filter(w => w.length >= 4);
    const hit = rawUpper.includes(nameU) || words.some(w => tokenRe(w).test(upper));
    if (hit) matched.push(c);
  });

  // Vendor cards no longer exist: dealers come from the live locator snapshot
  // (sync peek, never fetches). With no snapshot loaded one background refresh
  // is fired and the dealer part is omitted this turn.
  const dealerMatches = _matchDealers(messageText);
  const dealerSites = refQuestion ? _siteCodesIn(rawUpper) : [];

  // Nothing to add and not a reference question — stay silent (no noise).
  if (!matched.length && !dealerMatches.length && !refQuestion) return '';

  const fmtContact = (c) => {
    const bits = [];
    const label = c.name || c.company || '(unnamed)';
    const isDealer = c.source === 'dealer-locator';
    const typeTag = isDealer ? 'Dealer' : c.type === 'vendor' ? 'Vendor' : c.type === 'domicile' ? 'Site' : c.type === 'slack' ? 'Person' : (c.type || 'Contact');
    bits.push('• [' + typeTag + '] ' + label);
    const addr = [c.street, c.city, c.state, c.zip].map(x => (x || '').toString().trim()).filter(Boolean).join(', ');
    if (addr) bits.push('    Address: ' + addr);
    // A phone is a business line only for a locator dealer or a site; a people
    // contact's phone is personal data and never goes into a prompt.
    if (c.phone && (isDealer || c.type === 'domicile')) bits.push('    Phone: ' + c.phone);
    if (c.email) bits.push('    Email: ' + c.email);
    // Gate code + key location are SENSITIVE site-access facts — surface them
    // ONLY to internal/MCS audiences (so the AI can fill an MCS buddy's
    // dealer-send template), NEVER to an external carrier/vendor. Only site
    // (domicile) contacts carry them; dealers never do.
    if (_internal && c.type === 'domicile' && c.gateCode) bits.push('    Gate code: ' + c.gateCode);
    if (_internal && c.type === 'domicile' && c.keyLocation) bits.push('    Key location: ' + c.keyLocation);
    if (c.domiciles && c.domiciles.length) bits.push('    Serves: ' + c.domiciles);
    if ((c.makes && c.makes.length) || c.make) bits.push('    Makes: ' + ((c.makes && c.makes.length && c.makes) || c.make));
    return bits.join('\n');
  };

  let s = '\n--- CONTACTS / REFERENCE DATA ---\n';
  if (matched.length || dealerMatches.length) {
    // De-dup by id/name and cap so a broad word-match can't flood the prompt.
    const seen = new Set();
    const uniq = matched.concat(dealerMatches).filter(c => {
      const k = c.id || (c.name || c.company || '');
      if (seen.has(k)) return false;
      seen.add(k); return true;
    }).slice(0, 8);
    s += uniq.map(fmtContact).join('\n') + '\n';
  } else {
    // Reference question, no name match → give the compact directory so the AI
    // can locate a dealer/site the message referred to loosely: site contacts
    // plus the top 5 dealers for each site code named in the message.
    const dir = contacts
      .filter(c => c.type === 'domicile')
      .slice(0, 20)
      .concat(_topDealersFor(dealerSites))
      .map(fmtContact)
      .join('\n');
    if (dir) {
      s += 'No exact name match — here is the vendor/site directory to check against:\n' + dir + '\n';
    } else {
      return '';
    }
  }
  s += '(Use this contact info to answer directly. If the specific contact/address/SCAC being asked about is NOT listed here, say you don\'t have it on file rather than guessing.)\n';
  return s;
}

// ── FAS roster context (only injected when the message is roster-relevant) ───
// The roster can be ~300+ rows; we never dump it all. Only when a message is
// about FAS personnel / coverage do we inject the MATCHING rows (by FAS name,
// Site, or SCAC mentioned in the message). Returns '' otherwise so normal
// questions aren't polluted with roster data.
function _buildRosterContext(messageText) {
  const text = String(messageText || '');
  if (!text.trim()) return '';

  // Is this a roster/FAS-personnel question at all? (who is the FAS, uptime
  // manager, who covers a site/SCAC, a FAS person's email/phone, etc.)
  const rosterIntent = /\bfas\b|uptime\s*manager|\bum\b|who('?s| is| handles| covers| owns| manages)|\bsr\.?\s*pm\b|\broster\b|point of contact|\bpoc\b/i.test(text);

  const data = store.load('fasRoster', { rows: [] });
  const rows = (data && Array.isArray(data.rows)) ? data.rows : [];
  if (!rows.length) return '';

  const upper = ' ' + text.toUpperCase().replace(/[^A-Z0-9]+/g, ' ') + ' ';
  const tokenRe = (v) => new RegExp('(^| )' + String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '( |$)');
  const g = (r, names) => { for (const n of names) { if (r[n] != null && String(r[n]).trim() !== '') return String(r[n]).trim(); } return ''; };

  // Match roster rows the message references: by Site code, SCAC, or FAS name.
  const matched = [];
  for (const r of rows) {
    const site = g(r, ['Site Code', 'Site']).toUpperCase();
    const scac = g(r, ['SCAC']).toUpperCase();
    const fas  = g(r, ['FAS Name', 'Name']);
    const fasWords = fas.toUpperCase().split(/\s+/).filter((w) => w.length >= 3);
    const hit = (site && tokenRe(site).test(upper))
      || (scac && tokenRe(scac).test(upper))
      || (fas && (upper.includes(' ' + fas.toUpperCase() + ' ') || fasWords.some((w) => tokenRe(w).test(upper))));
    if (hit) matched.push(r);
  }

  // Only inject when there's a real match OR a clear roster-intent question.
  if (!matched.length && !rosterIntent) return '';

  const fmt = (r) => {
    const bits = ['• ' + (g(r, ['FAS Name', 'Name']) || '(unknown FAS)')];
    const sc = g(r, ['Site Code', 'Site']); const sx = g(r, ['SCAC']);
    if (sc || sx) bits.push('    Site: ' + (sc || '?') + ' | SCAC: ' + (sx || '?'));
    const em = g(r, ['Email']); const ph = g(r, ['Phone']); const lg = g(r, ['Login']);
    if (em) bits.push('    Email: ' + em);
    if (ph) bits.push('    Phone: ' + ph);
    if (lg) bits.push('    Login: ' + lg);
    const um = g(r, ['Uptime Manager']); const pm = g(r, ['Sr PM']); const prog = g(r, ['Program']);
    if (um) bits.push('    Uptime Manager: ' + um);
    if (pm) bits.push('    Sr PM: ' + pm);
    if (prog) bits.push('    Program: ' + prog);
    return bits.join('\n');
  };

  let out = '\n--- FAS ROSTER ---\n';
  if (matched.length) {
    // Dedup by (FAS+Site+SCAC) and cap so a broad match can't flood the prompt.
    const seen = new Set();
    const uniq = matched.filter((r) => {
      const k = g(r, ['FAS Name']) + '|' + g(r, ['Site Code', 'Site']) + '|' + g(r, ['SCAC']);
      if (seen.has(k)) return false; seen.add(k); return true;
    }).slice(0, 25);
    out += uniq.map(fmt).join('\n') + '\n';
    out += '(FAS = the Fleet Asset Specialist for that Site+SCAC. Answer from these rows; if the specific person/site/SCAC asked about is NOT listed, say you don\'t have it on file.)\n';
  } else {
    out += 'No roster row matched that name/site/SCAC. Ask the user to clarify the site, SCAC, or FAS name rather than guessing.\n';
  }
  return out;
}

// ── FAS knowledge base (ownership / approval / escalation / process) ─────────
// Injected only when the message is a judgment/process/ownership question —
// the hard ones raw data can't answer. Routine status lookups skip it so the
// prompt stays lean.
function _buildKnowledgeContext(messageText, audience) {
  const text = String(messageText || '');
  if (!text.trim()) return '';
  // Does this message need institutional/process knowledge to answer well?
  const needsKnowledge = /\b(approve|approval|estimate|threshold|escalat|who\s+(owns|approves|handles|does|flips|schedules|decides)|eol|end of life|flip|lifecycle|reactivat|vre|vendor\s+(reassign|performance|assign)|pm\b|inspection|dot|sim\b|record360|reach|arc\b|accident|invoice|billing|dispute|credit|paragon|mcs|l3|l4h|hve|variance|rejection|sla|out of scope|my (job|role|lane)|can i|should i|am i allowed|who is responsible|process|procedure|policy|which vendor|what vendor|who should (fix|repair|do)|dealer|amerit|cummins|cei\b|fleetnet|goodyear|tow|towing|cng|warranty|decisiv|asist|uptime center|mobile vendor|routing|scope|relay garage|\brg\b|\bnra\b|\bpv\b|\bpa\b|\betc\b|\bwr\b|\bwo\b|\bscac\b|\bdvir\b|\bpmr\b|\bpmb?\b|\bdsp\b|\bafp\b|\btom\b|\bdss\b|\bmmeo\b|\bmmpm\b|\broc\b|\bitr\b|\bera\b|\bdea\b|\bdood\b|\bfnol\b|\bddex\b|\bvrid\b|\bbol\b|\bcpm\b|\bcel\b|\beas\b|\bfsov\b|\bmttr\b|\bp95\b|\bym s?\b|\br4c\b|\bpct\b|itrace|gas tank|peak|ready to rent|reconditioning|to be returned|damage (moderate|severe)|active\/healthy|a\/h|offsite shop|what (is|does|mean)|define|glossary|acronym)\b/i.test(text);
  if (!needsKnowledge) return '';
  const ext = audience === 'external';
  let kb;
  try { kb = require('./fas-knowledge').retrieveKnowledge(messageText, { maxSections: 3, audience: ext ? 'external' : 'internal' }); } catch (_) { return ''; }
  if (!kb) return '';
  if (ext) {
    return '\n' + kb + '\n(Use this reference to explain fleet terms and the general repair process accurately to the carrier/vendor. Do NOT disclose internal approval dollar thresholds, who-approves-what, escalation internals, or personnel — if asked, say that is handled internally.)\n';
  }
  return '\n' + kb + '\n(Answer ownership/approval/escalation/process questions STRICTLY from the FAS Knowledge Base above — it is authoritative. Attribute actions to the correct owner; never say FAS approves estimates. If the KB does not cover it, say so rather than guessing.)\n';
}

/**
 * buildUnitContext(unitId) — Build full context for a single specific unit
 */
function buildUnitContext(unitId) {
  const fd         = store.load('fleetData', {});
  const rows       = fd.rows || [];
  const notesStore = store.load('notesStore', {});
  return _buildUnitDetail(unitId, rows, notesStore, { includeTimeline: true, includePM: true, includeRisk: true });
}

// ── Internal helpers ──────────────────────────────────────────────────────────

function _extractUnitIds(text, rows) {
  if (!text) return [];
  const upper = text.toUpperCase();
  const found = [];

  // Match known equipment IDs from the actual fleet data
  rows.forEach(r => {
    if (r.equipmentId && upper.includes(r.equipmentId.toUpperCase())) {
      found.push(r.equipmentId);
    }
  });

  // Also match common patterns: B62179, 321950, AMZ1997, etc.
  const patterns = text.match(/\b([A-Z]{0,3}\d{5,8})\b/gi) || [];
  patterns.forEach(p => {
    const id = p.toUpperCase();
    if (!found.includes(id) && rows.some(r => r.equipmentId === id)) {
      found.push(id);
    }
  });

  return [...new Set(found)];
}

function _buildUnitDetail(unitId, rows, notesStore, opts) {
  const row = rows.find(r => r.equipmentId === unitId);
  if (!row) return '• ' + unitId + ': NOT FOUND in fleet data\n';

  const ns = notesStore[unitId] || {};
  let detail = '\n[' + unitId + ']\n';
  detail += '  Status: ' + (row.lifecycleState || '?') + ' | Reason: ' + (row.lifecycleReason || '?') + '\n';

  // Canonical state — the single reconciled truth for this unit. Surface it
  // right under the raw status so the AI answers "what's up with unit X" from
  // ONE authoritative read (reconciled status, next step, who we're waiting on,
  // freshness) instead of re-deriving from raw fields. Absent only for units
  // not yet reconciled. Required lazily so this module stays testable.
  try {
    const canon = require('./canonical_state').getCanonical(row);
    if (canon) {
      const C = require('./canonical_state');
      let line = '  Canonical state: ' + C.statusLabel(canon.status);
      if (canon.stale) line += ' (STALE — no recent update)';
      if (canon.waitingOn) line += ' | waiting on: ' + canon.waitingOn;
      if (Number.isFinite(canon.confidence)) line += ' | confidence: ' + canon.confidence.toFixed(2);
      detail += line + '\n';
      if (canon.situation) detail += '  Situation: ' + canon.situation + '\n';
      if (canon.nextStep) detail += '  Next step: ' + canon.nextStep + '\n';
    }
  } catch (_) { /* no canonical record — raw fields below stand alone */ }

  detail += '  Vendor: ' + (row.vendor || 'none') + ' | Make: ' + (row.manufacturer || row.make || '?') + ' | Body: ' + (row.bodyType || row.assetType || '?') + '\n';
  detail += '  Site: ' + (row.domicileSite || '?') + ' | Operator: ' + (row.operator || '?') + '\n';

  if (row.workDuration) detail += '  Days down: ' + row.workDuration + '\n';
  if (row.alternativeId) detail += '  Alt ID (dealer case): ' + row.alternativeId + '\n';
  if (row.offsiteShopEvent) detail += '  Offsite event: ' + row.offsiteShopEvent + '\n';
  // DTNA estimate PDFs: text extracted from the dealer's estimate files (src/dtna/estimate-text.js).
  if (row.dtnaEstimateText) detail += '  DTNA estimate PDFs (extracted):\n' + String(row.dtnaEstimateText).slice(0, 1500) + '\n';

  // READINESS SIGNAL — the OFFSITE EVENT is the source of truth for repair
  // readiness, NOT AAP. AAP's lifecycle state routinely lags: a unit can be
  // fully repaired and ready offsite while AAP still shows Unavailable/Offsite/
  // Damaged for days until someone flips it. So readiness is judged from the
  // offsite status bar + the dealer's own comments; AAP status is reported
  // separately and must NOT be used to contradict a genuine offsite "ready".
  const _stage = String(row.offsiteStage || '').toLowerCase();
  const _readyBlob = [row.asistNotes, row.fullConversation, row.repairTimeline]
    .map(v => String(v || '')).join(' ');
  const _readyMatch = _readyBlob.match(/(asset\s+is\s+ready|ready\s+to\s+be\s+picked\s+up|ready\s+for\s+pick\s*up|repairs?\s+(are\s+)?completed|work\s+order\s+completed|unit\s+is\s+ready)/i);
  if (_stage || _readyMatch) {
    detail += '  READINESS (offsite event is source of truth):\n';
    if (_stage) {
      const _stageLabel = _stage.charAt(0).toUpperCase() + _stage.slice(1);
      detail += '    - Offsite status bar: ' + _stageLabel +
        (row.offsiteStageDetail ? ' / ' + row.offsiteStageDetail : '') +
        (row.offsiteStageSince ? ' since ' + String(row.offsiteStageSince).replace('T', ' ').slice(0, 16) : '') +
        (_stage === 'ready' ? ' (vendor tracker shows READY)' : ' (NOT yet at Ready)') + '\n';
    }
    detail += '    - Dealer comment: ' + (_readyMatch ? '"' + _readyMatch[0] + '" present' : 'no explicit ready comment yet') + '\n';
    const _offsiteReady = _stage === 'ready' || !!_readyMatch;
    detail += '    - VERDICT: ' + (_offsiteReady
      ? 'READY per the offsite event (repair complete). Safe to say the unit is ready even if AAP still shows it Unavailable — AAP just has not been flipped yet.'
      : 'NOT ready yet per the offsite event — still in repair.') + '\n';
  }
  if (row.salesforceCase) detail += '  Salesforce case: ' + row.salesforceCase + '\n';
  if (row.dealerName) detail += '  Dealer: ' + row.dealerName + '\n';

  // Predictive maintenance / risk
  if (opts.includeRisk && row.riskScore) {
    detail += '  Uptake Risk Score: ' + row.riskScore + '/100' +
      (row.riskScore >= 70 ? ' (HIGH RISK)' : row.riskScore >= 40 ? ' (MEDIUM)' : ' (LOW)') + '\n';
    if (row.insightsList && row.insightsList.length) {
      detail += '  Predictive insights: ' + row.insightsList.map(i => i.title || i.name || '').filter(Boolean).join(', ') + '\n';
    }
  }

  // PM dates
  if (opts.includePM) {
    const pms = [];
    if (row.pmB && row.pmB !== '--') pms.push('PM-B: ' + row.pmB);
    if (row.pmX && row.pmX !== '--') pms.push('PM-X: ' + row.pmX);
    if (row.dot && row.dot !== '--') pms.push('DOT: ' + row.dot);
    if (pms.length) detail += '  PM schedule: ' + pms.join(' | ') + '\n';
  }

  // Repair notes
  if (ns.notes) detail += '  Notes: ' + ns.notes.slice(0, 300) + '\n';
  if (ns.repairStatus) detail += '  Repair status: ' + ns.repairStatus + '\n';
  if (ns.primaryComponent) detail += '  Primary component: ' + ns.primaryComponent + '\n';

  // Timeline (most recent entries)
  if (opts.includeTimeline && (ns.timeline || row.repairTimeline)) {
    const tl = (ns.timeline || row.repairTimeline || '').trim();
    if (tl) {
      const lines = tl.split('\n').filter(Boolean);
      const count = opts.timelineLines || 8; // default 8, can be reduced for bulk summaries
      const recent = lines.slice(-count);
      detail += '  Recent timeline:\n    ' + recent.join('\n    ') + '\n';
    }
  }

  return detail;
}

/**
 * buildConversationContext(threadMessages)
 * Formats recent thread messages for AI context
 * @param {Array} messages - [{ sender, text, ts }] oldest first
 * @returns {string} Context block
 */
function buildConversationContext(messages) {
  if (!messages || !messages.length) return '';
  const recent = messages.slice(-10); // last 10 messages
  let ctx = '\n\n--- CONVERSATION HISTORY (recent, oldest first) ---\n';
  recent.forEach(m => {
    const time = m.ts ? new Date(parseFloat(m.ts) * 1000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }) : '';
    ctx += (m.sender || 'Unknown') + (time ? ' (' + time + ')' : '') + ': ' + (m.text || '').slice(0, 500) + '\n';
  });
  ctx += '--- END CONVERSATION HISTORY ---\n';
  return ctx;
}

module.exports = { buildFleetContext, buildUnitContext, buildConversationContext, resolveEntities };
