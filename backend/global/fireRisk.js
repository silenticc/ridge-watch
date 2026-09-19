// global/fireRisk.js — the global wildfire-risk index and the node-spacing
// recommendation derived from it. Pure functions, no I/O.
//
// (This module used to also derive a recommended node spacing per cell —
// tiers, hexagonal packing, hardware counts. That was removed when the
// screen was refocused on risk alone: the map now shows where risk is, and
// siting is a judgement made against it rather than a number computed from
// it. Nothing else depended on it.)
//
// This is a different animal from the network's own risk layer
// (backend/ml + frontend/src/riskModel.js). That one is an ML model over
// four *in-situ* sensor readings, and it can only say anything at all
// where sensors already exist. This one has to cover the entire planet
// from reanalysis/forecast data before a single node has been installed,
// so it uses published fire-danger meteorology instead of a trained model:
//
//   risk = fuel availability  ×  fire weather
//
// Both terms are necessary and neither is sufficient. The Sahara is the
// canonical proof: it maxes out every fire-weather variable there is (hot,
// ~10% RH, no rain for months, windy) and essentially never has a
// landscape fire, because there is nothing to burn. A model built on
// weather alone paints the Sahara bright red and is worse than useless for
// deciding where to spend money on hardware. Conversely a fuel-rich
// rainforest in the wet season scores near zero on the weather term.

// --- 1. Fire weather -------------------------------------------------
//
// McArthur's Forest Fire Danger Index (FFDI, Mk5) — the operational index
// behind Australian fire-danger ratings. Chosen over the Canadian FWI
// system because FWI's moisture codes are *stateful*: they carry forward
// day to day and need a long spin-up run per cell to be meaningful, which
// is a batch pipeline, not something a screen can compute from one API
// call. FFDI is a closed-form function of today's conditions plus a
// drought factor, which is exactly the shape of the data we can fetch.
//
//   FFDI = 2.0 · exp(−0.450 + 0.987·ln(DF) − 0.0345·RH + 0.0338·T + 0.0234·V)
//
// T = °C, RH = %, V = 10m wind in km/h, DF = drought factor 1–10.

// Published FFDI danger classes. Kept here (rather than as raw numbers in
// the index math) because they're what makes the 0–100 scale meaningful:
// the frontend legend labels its bands with these.
const FFDI_CLASSES = [
  { max: 12, label: 'Low–moderate' },
  { max: 24, label: 'High' },
  { max: 50, label: 'Very high' },
  { max: 75, label: 'Severe' },
  { max: 100, label: 'Extreme' },
  { max: Infinity, label: 'Catastrophic' },
];

function clamp01(t) {
  return Math.min(1, Math.max(0, t));
}

// Drought factor: how much of the landscape's fine + coarse fuel is dry
// enough to carry fire, 1 (saturated) to 10 (fully cured).
//
// The textbook DF is derived from the Keetch–Byram Drought Index, which is
// another stateful daily accumulator we can't run per cell. Substituted
// here with the two things that KBDI is a proxy *for* and that we can
// observe directly: near-surface soil moisture right now, and how much
// rain has actually fallen in the last month. Documented as an
// approximation, not as KBDI-derived DF — the ratings this feeds are
// relative guidance for sensor siting, not an operational fire-danger
// forecast.
function droughtFactor({ soilMoisture, precip30dMm }) {
  // Volumetric soil water content: ~0.05 is desert-dry, ~0.35 is
  // saturated for most soil types. Near-surface (0–7cm) responds within
  // days, which is the timescale that matters for fine fuel.
  const soilDryness = soilMoisture == null ? 0.5 : clamp01((0.32 - soilMoisture) / 0.27);
  // 60mm over a month is roughly the point past which fuels stay damp.
  const rainDryness = precip30dMm == null ? 0.5 : clamp01(1 - precip30dMm / 60);
  const dryness = 0.6 * soilDryness + 0.4 * rainDryness;
  return 1 + 9 * dryness ** 1.2;
}

function ffdi({ temperature, humidity, windSpeedKmh, soilMoisture, precip30dMm }) {
  const T = temperature ?? 20;
  const RH = humidity ?? 50;
  const V = windSpeedKmh ?? 10;
  const DF = droughtFactor({ soilMoisture, precip30dMm });
  return (
    2.0 * Math.exp(-0.45 + 0.987 * Math.log(DF) - 0.0345 * RH + 0.0338 * T + 0.0234 * V)
  );
}

function ffdiClass(value) {
  return FFDI_CLASSES.find((c) => value < c.max).label;
}

// --- 2. Fuel availability --------------------------------------------
//
// Is there enough continuous burnable vegetation here for a fire to
// spread at all? The rigorous answer is a satellite land-cover/biomass
// product (MODIS MCD12Q1, Copernicus land cover), all of which need
// account registration and a tiling pipeline. The first-order proxy used
// instead is long-term mean annual precipitation, because in every
// water-limited biome — which is where essentially all wildfire risk
// lives — net primary productivity tracks rainfall almost linearly until
// it saturates. See global/README.md for how this is fetched and why it's
// cached rather than requested live.
const ARID_FLOOR_MM = 150; // below this, no continuous fuel bed
const FUEL_SATURATION_MM = 650; // above this, fuel stops being the limiting factor

function fuelAvailability({ annualPrecipMm, annualMeanTempC }) {
  if (annualPrecipMm == null) return null;

  // Rainfall term: nothing below the arid floor, ramping to full by the
  // saturation point.
  let fuel = clamp01((annualPrecipMm - ARID_FLOOR_MM) / (FUEL_SATURATION_MM - ARID_FLOOR_MM));

  // Very wet forest is fuel-rich but rarely dries out enough to carry
  // fire; the weather term already handles most of that, so this is a
  // gentle taper rather than a cliff.
  if (annualPrecipMm > 2200) {
    fuel *= clamp01(1 - (annualPrecipMm - 2200) / 12000);
  }

  // Tundra / permanent ice: rainfall alone would happily call the
  // Greenland margin "fuel-bearing".
  if (annualMeanTempC != null) {
    fuel *= clamp01((annualMeanTempC + 8) / 8);
  }

  return clamp01(fuel);
}

// --- 3. Combined risk -------------------------------------------------

// FFDI is unbounded above; 100 ("catastrophic") is the top published
// class, so that's the anchor for the 0–100 scale the map colors by.
const FFDI_FULL_SCALE = 100;

// `fuelModelAvailable` distinguishes the two very different reasons `fuel`
// can be null, which want opposite treatment:
//
//  - No climatology has been built at all. Every cell is in the same boat,
//    the map is explicitly labelled fire-weather-only, and scaling
//    everything by the same constant would just relabel the axis. So the
//    fuel term drops out (×1) and the endpoint flags it loudly.
//  - The climatology exists but this particular cell couldn't be resolved
//    — a handful of narrow islands (New Zealand at 5°) fall between the
//    coarse lattice's sample points. Here ×1 would be a lie by omission:
//    every neighbouring cell is fuel-limited and this one would leap to
//    the top of the risk map on weather alone. A neutral 0.5 says "we
//    don't know" instead of "maximum fuel", and the cell inspector shows
//    the fuel figure as n/a either way.
function wildfireRisk({ ffdiValue, fuel, fuelModelAvailable = false }) {
  const weather = clamp01(ffdiValue / FFDI_FULL_SCALE);
  let fuelTerm = fuel;
  if (fuelTerm == null) fuelTerm = fuelModelAvailable ? 0.5 : 1;
  return 100 * weather * fuelTerm;
}

module.exports = {
  ffdi,
  ffdiClass,
  droughtFactor,
  fuelAvailability,
  wildfireRisk,
  FFDI_CLASSES,
  FFDI_FULL_SCALE,
};
