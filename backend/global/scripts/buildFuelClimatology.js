#!/usr/bin/env node
// scripts/buildFuelClimatology.js — one-off builder for the fuel-
// availability climatology (see global/fuelClimatology.js for why it's
// pre-built rather than fetched live).
//
//   npm run build:fuel            # default 5° lattice
//   npm run build:fuel -- 2.5     # finer, ~4x the cells and the runtime
//
// Pulls one year of ERA5 daily precipitation and mean temperature per land
// cell from Open-Meteo's archive API and reduces it to two numbers per
// cell. Takes a few minutes and moves ~15MB; the output is a ~150KB JSON
// file meant to be committed.

const fs = require('fs');
const path = require('path');
const { landGrid, LAT_MAX } = require('../landGrid');
const { fetchForCells } = require('../openMeteo');
const { climatologyPath, DATA_DIR, DEFAULT_RESOLUTION } = require('../fuelClimatology');

const ARCHIVE_ENDPOINT = 'https://archive-api.open-meteo.com/v1/archive';

// A year of daily archive data costs roughly 12x what the live refresh's
// 32-day query does per location; declaring that lets the shared token
// bucket in openMeteo.js pace this correctly instead of running headlong
// into the minutely limit. See global/openMeteo.js.
const ARCHIVE_COST_PER_LOCATION = 12;

// Smaller than the forecast default, because a year of daily data per
// location makes each request far heavier and a smaller bite recovers
// more cheaply when one does get refused.
//
// Be aware of what pacing can and can't do here: the token bucket keeps
// this inside the *minutely* limit, but Open-Meteo's free tier also has
// hourly and daily ceilings, and nothing in this script can conjure more
// budget once they're hit. If the build fails immediately at 0% with a
// rate-limit error, that's what happened — wait an hour (or until the
// next day) and run it again. There's no partial-resume; it starts over.
const ARCHIVE_CHUNK_SIZE = 100;

// ERA5 lags real time by ~5 days, so the window ends comfortably behind
// that rather than at "yesterday" (which returns nulls).
function climatologyWindow() {
  const end = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  const start = new Date(end.getTime() - 364 * 24 * 3600 * 1000);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { start_date: iso(start), end_date: iso(end) };
}

function mean(values) {
  const present = values.filter((v) => v != null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0) / present.length;
}

function sum(values) {
  const present = values.filter((v) => v != null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0);
}

// Builds the coarse sample set.
//
// Not simply `landGrid(5)`: a 5° lattice samples one point every ~550km,
// and narrow landmasses fall straight through the gaps — New Zealand has
// no land at any 5° cell centre at all, and neither does most of the
// world's coastline. So the coarse cells are derived from the *working*
// grid's land cells instead, and each one is queried at the finest land
// point inside it. Same lattice, same cost per cell, but a cell counts as
// land if any of it is, and the query lands somewhere that actually is.
function coarseSamples(coarseRes, workingRes) {
  const working = landGrid(workingRes);
  const byCoarse = new Map();

  for (const cell of working.cells) {
    const row = Math.floor((LAT_MAX - cell.lat) / coarseRes);
    const col = Math.floor((cell.lng + 180) / coarseRes);
    const key = `${row},${col}`;

    // Centre of the coarse cell, to pick the most representative of the
    // fine land cells inside it rather than an arbitrary corner one.
    const centreLat = LAT_MAX - (row + 0.5) * coarseRes;
    const centreLng = -180 + (col + 0.5) * coarseRes;
    const distance = (cell.lat - centreLat) ** 2 + (cell.lng - centreLng) ** 2;

    const existing = byCoarse.get(key);
    if (!existing || distance < existing.distance) {
      byCoarse.set(key, { row, col, lat: cell.lat, lng: cell.lng, distance });
    }
  }

  return [...byCoarse.values()].map(({ row, col, lat, lng }) => ({ row, col, lat, lng }));
}

async function main() {
  const resolution = Number(process.argv[2] || DEFAULT_RESOLUTION);
  const workingResolution = Number(process.env.GLOBAL_GRID_RES || 2.5);
  const cellsToFetch = coarseSamples(resolution, workingResolution);
  const window = climatologyWindow();

  console.log(
    `Building fuel climatology: ${cellsToFetch.length} land cells at ${resolution}°, ` +
      `${window.start_date} → ${window.end_date}`,
  );
  console.log(
    'This takes a while — Open-Meteo archive requests are heavy and the\n' +
      'fetcher paces itself to stay inside the free tier\'s minutely budget.\n',
  );

  const started = Date.now();
  const responses = await fetchForCells({
    cells: cellsToFetch,
    endpoint: ARCHIVE_ENDPOINT,
    params: { ...window, daily: 'precipitation_sum,temperature_2m_mean' },
    costPerLocation: ARCHIVE_COST_PER_LOCATION,
    chunkSize: ARCHIVE_CHUNK_SIZE,
    onProgress: (fraction) => {
      const pct = Math.round(fraction * 100);
      process.stdout.write(`\r  ${pct}%  (${Math.round((Date.now() - started) / 1000)}s elapsed)`);
    },
  });
  process.stdout.write('\n\n');

  const cells = cellsToFetch.map((cell, i) => {
    const daily = responses[i].daily || {};
    return {
      row: cell.row,
      col: cell.col,
      precip: round1(sum(daily.precipitation_sum || [])),
      temp: round1(mean(daily.temperature_2m_mean || [])),
    };
  });

  const missing = cells.filter((c) => c.precip == null).length;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = climatologyPath(resolution);
  fs.writeFileSync(
    file,
    JSON.stringify({
      generated_at: new Date().toISOString(),
      resolution_deg: resolution,
      // The lattice origin, so the loader can invert a lat/lng back to a
      // (row, col) without re-deriving the grid.
      lat_max: LAT_MAX,
      period: `${window.start_date}/${window.end_date}`,
      source: 'ERA5 daily reanalysis via Open-Meteo archive API',
      cells,
    }),
  );

  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
  console.log(`  ${cells.length} cells, ${missing} with no data`);
  console.log(`  took ${Math.round((Date.now() - started) / 1000)}s`);
}

function round1(n) {
  return n == null ? null : Math.round(n * 10) / 10;
}

main().catch((err) => {
  console.error('\nFailed:', err.message);
  process.exit(1);
});
