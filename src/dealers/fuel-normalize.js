'use strict';
/**
 * dealers/fuel-normalize.js — the ONE mapping from AAP / VIN fuel text to CNG | EV | Diesel
 * (moved out of rca/autofill.js `_fuelFromAsset`, which now requires this file).
 */

/**
 * normalizeFuel(raw) -> 'CNG' | 'EV' | 'Diesel' | null (null = empty or unrecognized).
 * Known quirk kept for parity with the old mapper: GASOLINE ("GAS") maps to 'Diesel'. That is harmless for the dealer
 * CNG rule (only confirmed Diesel relaxes it; a gasoline unit is not CNG) but the label is not literally accurate.
 */
function normalizeFuel(raw) {
  const f = String(raw == null ? '' : raw).toUpperCase();
  if (!f.trim()) return null;
  if (/CNG|NATURAL|LNG|RNG/.test(f)) return 'CNG';
  if (/ELECTRIC|BEV|\bEV\b|BATTERY/.test(f)) return 'EV';
  if (/DIESEL|GAS|RD\b|RENEWABLE/.test(f)) return 'Diesel';
  return null;
}

/** The AAP asset's own fuel text: asset.asset.attributesText.fuelType. */
function rawFuelOfAsset(asset) {
  return String((asset && asset.asset && asset.asset.attributesText && asset.asset.attributesText.fuelType) || '');
}

module.exports = { normalizeFuel, rawFuelOfAsset };
