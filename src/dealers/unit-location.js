'use strict';
/**
 * dealers/unit-location.js — pure: is a down unit at its yard or off-site (DESIGN 9.2a)?
 *
 * locateUnit(row, deps) -> {kind:'yard'|'offsite', basis:'rtLocation'|'geofence'|'gps'|'default', geofence, gps}
 * deps = {siteGeo:{lat,lng}|null, distanceMi?(a,b), validGps?(lat,lng)}  (the main process
 * injects the repair-timeline helpers; the defaults below are equivalent). No requires.
 */

const OFFSITE_MI = 1.0;
const EARTH_MI = 3958.8;

function _haversine(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** false for non-finite, 0,0 and the Aperia placeholder point (-11.11111, 11.11111). */
function validGps(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat === 0 && lng === 0) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (Math.abs(lat + 11.11111) < 1e-4 && Math.abs(lng - 11.11111) < 1e-4) return false;
  return true;
}

function _gpsOf(row, check) {
  const v = row && row.assetLatLng;
  let lat; let lng;
  if (v && typeof v === 'object' && !Array.isArray(v)) { lat = Number(v.lat); lng = Number(v.lng); }
  else if (typeof v === 'string') {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(v);
    if (!m) return null;
    lat = Number(m[1]); lng = Number(m[2]);
  } else {
    return null;
  }
  return check(lat, lng) ? { lat, lng } : null;
}

function locateUnit(row, deps) {
  const r = row || {};
  const d = deps || {};
  const check = typeof d.validGps === 'function' ? d.validGps : validGps;
  const dist = typeof d.distanceMi === 'function' ? d.distanceMi : _haversine;
  const gps = _gpsOf(r, check);
  const geofence = String(r.assetGeofence || r.geofence || '').trim();
  const out = (kind, basis) => ({ kind, basis, geofence, gps });

  const cls = r.rtLocation && r.rtLocation.cls;
  if (cls === 'AT_YARD') return out('yard', 'rtLocation');
  if (cls === 'AT_DEALER' || cls === 'IN_TRANSIT' || cls === 'ELSEWHERE') return out('offsite', 'rtLocation');

  if (geofence) {
    const dom = String(r.domicileSite || '').trim().toUpperCase();
    if (dom && geofence.toUpperCase() === dom) return out('yard', 'geofence');
    return out('offsite', 'geofence');
  }

  if (gps && d.siteGeo && check(Number(d.siteGeo.lat), Number(d.siteGeo.lng))) {
    return out(dist(gps, { lat: Number(d.siteGeo.lat), lng: Number(d.siteGeo.lng) }) > OFFSITE_MI ? 'offsite' : 'yard', 'gps');
  }
  return out('yard', 'default');
}

/** Strip control chars, collapse whitespace, trim, clip to 120 chars with an ellipsis. */
function cleanAddress(s) {
  // eslint-disable-next-line no-control-regex
  const t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > 120 ? t.slice(0, 119).trimEnd() + '\u2026' : t;
}

module.exports = { locateUnit, cleanAddress, validGps, OFFSITE_MI };
