// global/fuelClimatology.js — loads the cached long-term climate normals
// that the fuel-availability term is derived from.
//
// Why this is a separate, pre-built, checked-in file rather than part of
// the live refresh: it's ERA5 *reanalysis over a full year* per cell,
// which Open-Meteo charges for by data volume — an order of magnitude more
// per location than the 32-day forecast query the live refresh makes. And
// it describes the climate, not the weather, so refetching it hourly would
// be pure waste. It changes on the timescale of a climate normal; rebuild
// it once a year at most.
//
// Build it with:  npm run build:fuel
//
// It's stored on its own coarser lattice (5° by default) rather than the
// working grid's, for two reasons: mean annual rainfall is a smooth
// continental-scale field where 5° loses very little, and it makes the
// build ~15x cheaper in API budget. Lookups are nearest-cell, so the
// working grid's resolution can change without invalidating this file.
//
// If it's absent the risk endpoint still works — it drops the fuel term
// and says so via `fuel_model: 'unavailable'`, which the UI surfaces as a
// warning, because fire weather alone is a materially misleading map (see
// the Sahara argument in fireRisk.js).

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const DEFAULT_RESOLUTION = 5;

function climatologyPath(resolutionDeg = DEFAULT_RESOLUTION) {
  return path.join(DATA_DIR, `fuel-climatology-${resolutionDeg}.json`);
}

// Finds whichever climatology file has been built, coarsest-last, so a
// finer one supersedes the default if someone builds it.
function findClimatologyFile() {
  if (!fs.existsSync(DATA_DIR)) return null;
  const candidates = fs
    .readdirSync(DATA_DIR)
    .filter((f) => /^fuel-climatology-[\d.]+\.json$/.test(f))
    .map((f) => ({ file: path.join(DATA_DIR, f), res: Number(f.match(/-([\d.]+)\.json$/)[1]) }))
    .sort((a, b) => a.res - b.res);
  return candidates.length ? candidates[0].file : null;
}

// Read once per process. Rebuilding the climatology while the server is
// up therefore won't be picked up until it restarts — which is the right
// trade for a file that changes once a year, and the build script isn't
// meant to run against a live server anyway (they'd fight over the same
// rate-limit budget from separate processes; see openMeteo.js).
let cached;

// Returns { meta, lookup(lat, lng) -> { annualPrecipMm, annualMeanTempC } | null }
// or null if no climatology has been built.
function loadClimatology() {
  if (cached !== undefined) return cached;

  const file = findClimatologyFile();
  if (!file) {
    cached = null;
    return cached;
  }

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const res = raw.resolution_deg;
  const nCol = Math.round(360 / res);

  // Snapping to the climatology's own lattice makes lookup O(1) instead of
  // a nearest-neighbour search per cell — the cells were generated at
  // (row + 0.5) offsets from a fixed origin, so the inverse is exact.
  const byKey = new Map();
  for (const cell of raw.cells) {
    byKey.set(`${cell.row},${cell.col}`, {
      annualPrecipMm: cell.precip,
      annualMeanTempC: cell.temp,
    });
  }

  cached = {
    meta: {
      period: raw.period,
      generated_at: raw.generated_at,
      resolution_deg: res,
      source: raw.source,
    },
    // Bilinear over the four surrounding coarse cells, not nearest-cell.
    // Nearest-cell makes every working cell inside one 5° square share a
    // value, which stamps the fuel term — and therefore the risk map that
    // multiplies by it — with visible 5° blocks that are an artifact of
    // the sampling lattice, not of the climate. Rainfall genuinely does
    // vary smoothly at this scale, so interpolating is the more faithful
    // reading of the same data. Missing neighbours (sea) drop out and the
    // weights renormalize over whatever remains.
    lookup(lat, lng) {
      const gy = (raw.lat_max - lat) / res - 0.5;
      const gx = (lng + 180) / res - 0.5;
      const row0 = Math.floor(gy);
      const col0 = Math.floor(gx);
      const fy = gy - row0;
      const fx = gx - col0;

      let precip = 0;
      let temp = 0;
      let tempWeight = 0;
      let weight = 0;

      for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
          const hit = byKey.get(`${row0 + dy},${wrapCol(col0 + dx, nCol)}`);
          if (!hit || hit.annualPrecipMm == null) continue;
          const w = (dy ? fy : 1 - fy) * (dx ? fx : 1 - fx);
          if (w <= 0) continue;
          precip += w * hit.annualPrecipMm;
          weight += w;
          if (hit.annualMeanTempC != null) {
            temp += w * hit.annualMeanTempC;
            tempWeight += w;
          }
        }
      }

      if (weight > 0) {
        return {
          annualPrecipMm: precip / weight,
          annualMeanTempC: tempWeight > 0 ? temp / tempWeight : null,
        };
      }

      // No land neighbour in the enclosing square — fall through to the
      // outward ring search below.
      const row = Math.floor((raw.lat_max - lat) / res);
      const col = Math.floor((lng + 180) / res);
      // A working cell can sit on a coastal sliver — or a small island —
      // that the coarse lattice calls sea. Stepping outward up to two
      // rings rather than dropping the fuel term takes the number of
      // unresolved land cells at 2.5° from 18 to zero; without it those
      // cells fall back to fire-weather-only scoring and read as
      // spuriously dangerous.
      for (const [dr, dc] of NEIGHBOURHOOD) {
        const hit = byKey.get(`${row + dr},${wrapCol(col + dc, nCol)}`);
        if (hit && hit.annualPrecipMm != null) return hit;
      }
      return null;
    },
  };
  return cached;
}

// Offsets out to two rings, nearest first, so a lookup always resolves to
// the closest cell that actually has data.
const NEIGHBOURHOOD = (() => {
  const offsets = [];
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) offsets.push([dr, dc]);
  }
  return offsets.sort((a, b) => a[0] ** 2 + a[1] ** 2 - (b[0] ** 2 + b[1] ** 2));
})();

// Longitude wraps; latitude doesn't.
function wrapCol(col, nCol) {
  return ((col % nCol) + nCol) % nCol;
}

module.exports = { loadClimatology, climatologyPath, DATA_DIR, DEFAULT_RESOLUTION };
