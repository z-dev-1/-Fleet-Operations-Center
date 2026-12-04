'use strict';
/**
 * dealers/geo.js — pure coordinate helpers (locator geo strings, haversine).
 */

const EARTH_MI = 3958.8;

function inRange(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng)
    && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/**
 * parseGeo("lat, lng") -> [lat, lng] | null. Also accepts [lat,lng] and {lat,lng}.
 */
function parseGeo(v) {
  let lat; let lng;
  if (typeof v === 'string') {
    const m = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(v);
    if (!m) return null;
    lat = Number(m[1]); lng = Number(m[2]);
  } else if (Array.isArray(v) && v.length === 2) {
    lat = Number(v[0]); lng = Number(v[1]);
  } else if (v && typeof v === 'object') {
    lat = Number(v.lat); lng = Number(v.lng);
  } else {
    return null;
  }
  return inRange(lat, lng) ? [lat, lng] : null;
}

const _rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance in miles between two [lat, lng] pairs. */
function miles(a, b) {
  if (!a || !b) return NaN;
  const dLat = _rad(b[0] - a[0]);
  const dLng = _rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(_rad(a[0])) * Math.cos(_rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(s)));
}

module.exports = { parseGeo, miles, inRange, EARTH_MI };
