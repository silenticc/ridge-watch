// global/store.js — owns the current global-risk snapshot: building it,
// caching it on disk, and making sure only one build runs at a time.
//
// Shape of the problem: producing a snapshot means ~16 chunked HTTP
// requests to Open-Meteo and takes 30–60 seconds, but the data it
// describes only changes on the timescale of a weather forecast update.
// So: build once, serve from memory, persist to disk so a backend restart
// doesn't trigger a rebuild, and refresh on a TTL. A request that arrives
// mid-build joins the in-flight build rather than starting a second one
// (the single-flight `building` promise below) — otherwise a page refresh
// during the first load would double the API traffic for nothing.

const fs = require('fs');
const path = require('path');
const { landGrid } = require('./landGrid');
const { fetchForCells } = require('./openMeteo');
const { loadClimatology } = require('./fuelClimatology');
const { ffdi, ffdiClass, fuelAvailability, wildfireRisk } = require('./fireRisk');

const FORECAST_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const CACHE_DIR = path.join(__dirname, 'cache');
const TTL_MS = 3 * 3600 * 1000; // weather at 2.5° doesn't move faster than this
const RESOLUTION = Number(process.env.GLOBAL_GRID_RES || 2.5);

let snapshot = null;
let building = null;
let progress = { fraction: 0, phase: 'idle' };
let lastError = null;

function snapshotPath() {
  return path.join(CACHE_DIR, `global-risk-${RESOLUTION}.json`);
}

function ageMs(snap) {
  return Date.now() - new Date(snap.generated_at).getTime();
}

// --- building ---------------------------------------------------------

async function build() {
  const grid = landGrid(RESOLUTION);
  const climatology = loadClimatology();

  progress = { fraction: 0, phase: 'fetching' };
  lastError = null;

  const responses = await fetchForCells({
    cells: grid.cells,
    endpoint: FORECAST_ENDPOINT,
    params: {
      current: 'temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation,soil_moisture_0_to_1cm',
      daily: 'precipitation_sum',
      past_days: '31',
      forecast_days: '1',
    },
    onProgress: (fraction) => {
      progress = { fraction, phase: 'fetching' };
    },
  });

  progress = { fraction: 1, phase: 'computing' };

  const cells = grid.cells.map((cell, i) => {
    const response = responses[i] || {};
    const current = response.current || {};

    // `past_days=31&forecast_days=1` gives 32 daily entries ending with
    // today's partial total; the 30-day antecedent rainfall the drought
    // factor wants is the completed days before today.
    const dailyPrecip = (response.daily && response.daily.precipitation_sum) || [];
    const precip30dMm = sumPresent(dailyPrecip.slice(0, Math.max(0, dailyPrecip.length - 1)));

    const weather = {
      temperature: current.temperature_2m ?? null,
      humidity: current.relative_humidity_2m ?? null,
      windSpeedKmh: current.wind_speed_10m ?? null,
      soilMoisture: current.soil_moisture_0_to_1cm ?? null,
      precip30dMm,
    };

    const climate = climatology ? climatology.lookup(cell.lat, cell.lng) : null;
    const fuel = climate ? fuelAvailability(climate) : null;

    const ffdiValue = ffdi(weather);
    const risk = wildfireRisk({ ffdiValue, fuel, fuelModelAvailable: Boolean(climatology) });

    return {
      row: cell.row,
      col: cell.col,
      lat: cell.lat,
      lng: cell.lng,
      risk: round1(risk),
      ffdi: round1(ffdiValue),
      ffdi_class: ffdiClass(ffdiValue),
      fuel: fuel == null ? null : round2(fuel),
      // The drivers, kept per cell so the map's cell inspector can explain
      // a number instead of just showing it — "why is this red" is the
      // question a siting decision actually turns on.
      temperature: round1(weather.temperature),
      humidity: round1(weather.humidity),
      wind_speed: round1(weather.windSpeedKmh),
      soil_moisture: weather.soilMoisture == null ? null : round2(weather.soilMoisture),
      precip_30d: round1(precip30dMm),
      annual_precip: climate ? Math.round(climate.annualPrecipMm) : null,
    };
  });

  const built = {
    generated_at: new Date().toISOString(),
    resolution_deg: RESOLUTION,
    bounds: grid.bounds,
    n_lat: grid.n_lat,
    n_lng: grid.n_lng,
    fuel_model: climatology ? 'era5-annual-precip' : 'unavailable',
    fuel_period: climatology ? climatology.meta.period : null,
    fuel_resolution_deg: climatology ? climatology.meta.resolution_deg : null,
    source: 'Open-Meteo (ECMWF/GFS forecast + ERA5 reanalysis)',
    cells,
  };

  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(snapshotPath(), JSON.stringify(built));

  snapshot = built;
  progress = { fraction: 1, phase: 'idle' };
  return built;
}

function sumPresent(values) {
  const present = values.filter((v) => v != null);
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0);
}

function round1(n) {
  return n == null ? null : Math.round(n * 10) / 10;
}

function round2(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}

// --- public surface ---------------------------------------------------

// Single-flight: concurrent callers all await the same build.
function refresh() {
  if (!building) {
    building = build()
      .catch((err) => {
        lastError = err.message;
        progress = { fraction: 0, phase: 'idle' };
        throw err;
      })
      .finally(() => {
        building = null;
      });
  }
  return building;
}

// Loads a previously persisted snapshot on first access so a restart
// serves instantly instead of re-fetching the planet.
function loadFromDisk() {
  const file = snapshotPath();
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function current() {
  if (!snapshot) snapshot = loadFromDisk();
  return snapshot;
}

function status() {
  const snap = current();
  return {
    state: building ? 'refreshing' : snap ? 'ready' : 'empty',
    progress: building ? progress : null,
    generated_at: snap ? snap.generated_at : null,
    age_seconds: snap ? Math.round(ageMs(snap) / 1000) : null,
    stale: snap ? ageMs(snap) > TTL_MS : true,
    fuel_model: snap ? snap.fuel_model : null,
    resolution_deg: RESOLUTION,
    error: lastError,
  };
}

// Returns the snapshot if there is one, kicking off a background refresh
// when it's missing or past its TTL. Deliberately non-blocking: a stale
// snapshot rendered instantly with a "refreshing" badge beats a blank map
// for the 40 seconds a rebuild takes.
function currentOrRefresh() {
  const snap = current();
  if (!snap || ageMs(snap) > TTL_MS) {
    refresh().catch(() => {
      /* surfaced via status().error */
    });
  }
  return snap;
}

module.exports = { current, currentOrRefresh, refresh, status, TTL_MS, RESOLUTION };
