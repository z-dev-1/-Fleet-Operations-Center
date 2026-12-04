'use strict';
/**
 * dealers/phone.js — phonesOf(raw): up to two {display, e164} numbers.
 * Never strip-and-concatenate: live dealer phone fields hold several numbers or
 * text ("(609)802-6535; (610) 282-4500", "TA 378 shop - (570)-507-8900").
 */

const PHONE_RE = /\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}/g;

function phonesOf(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = [];
  const seen = new Set();
  const matches = raw.match(PHONE_RE) || [];
  for (const m of matches) {
    const d = m.replace(/\D/g, '');
    if (d.length !== 10 || seen.has(d)) continue;
    seen.add(d);
    out.push({ display: '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6), e164: '+1' + d });
    if (out.length === 2) break;
  }
  return out;
}

module.exports = { phonesOf, PHONE_RE };
