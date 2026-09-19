// global/regionTiles.js — on-demand regional refinement of the risk map.
//
// The global snapshot (store.js) is a 2.5° lattice: cells ~275km across at
// the equator. That's the right resolution for "which parts of the world
// have wildfire risk", and it's the *only* resolution the free API budget
// supports for a whole-planet sweep — 2,330 land cells already takes seven
// minutes. But it's useless for the question that follows: given that this
// region is at risk, where inside it does a node actually go? At 2.5° a
// whole mountain range is one flat colour, so zooming in reveals nothing
// the zoomed-out view didn't already show.
//
// Rather than raise the global resolution (1° would be ~14,000 cells and
// half an hour per refresh, most of it spent on ocean-adjacent tundra
// nobody is looking at), detail is computed *where someone is looking*.
// The map asks for the tiles covering its viewport once it's zoomed in far
// enough to warrant them, and each tile is a small independent fetch.
//
// Tiles are deliberately small — 10×10 cells, so ~100 land cells at most —
// because that's roughly fifteen seconds of API budget. A viewport needs a
// handful of them, they arrive progressively, and they're cached on disk
// afterwards, so panning back over somewhere already refined is free.

const fs = require('fs');
const path = require('path');
const { landCellsInBox } = require('./landGrid');
const { fetchForCells } = require('./openMeteo');
const { loadClimatology } = require('./fuelClimatology');
const { ffdi, ffdiClass, fuelAvailability, wildfireRisk } = require('./fireRisk');

const FORECAST_ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const CACHE_DIR = path.join(__dirname, 'cache', 'tiles');
const TTL_MS = 3 * 3600 * 1000;

// The refinement ladder. `min_zoom` is the Leaflet zoom at which each level
// takes over; `span` is the tile's size in degrees and `res` its cell size,
// chosen so every tile is exactly 10×10 cells regardless of level.
//
// Sent to the frontend with the snapshot rather than duplicated there, so
// the client and server can't disagree about which tile covers a point.
//
// Auto mode (zoom-driven) walks the whole ladder, so zooming in keeps
// sharpening detail past 1° instead of the tile just growing blockier. The
// sidebar's manual picker deliberately only *offers* 2.5° (the world
// snapshot) and 1° as explicit choices — see ResolutionPicker in
// GlobalControls.jsx — but that's a UI restriction on what a person can
// pin, not a cap on what Auto is allowed to fetch.
//
// The thresholds are not arbitrary — they're pinned by two constraints
// pulling in opposite directions, and getting them wrong makes a level
// useless rather than merely suboptimal:
//
//   1. A level should activate once the level above it has become visually
//      chunky. A cell of `res` degrees is `res · 256 · 2^zoom / 360` pixels
//      wide, so each level here takes over at the zoom where the previous
//      one's cells reach ~90px and its own are ~45px.
//   2. A viewport must not need more tiles than MAX_TILES_PER_VIEW. The
//      visible span in degrees is roughly `1617 / 2^zoom` for a
//      full-width map, so halving the tile span alongside the resolution
//      keeps the tile count per view flat at ~6 for every level.
//
// An earlier ladder started 0.5°/5° tiles at zoom 5, which satisfies (1)
// and badly violates (2): a zoom-5 viewport spans ~50°, needing ~80 tiles,
// so the level refused to load at every zoom where it was selected and
// silently never rendered.
//
// The ladder continues past 0.25° because the previous stopping point was
// set by the coarsest thing in the pipeline rather than by the data.
// Open-Meteo downscales temperature to each requested coordinate against a
// 90m elevation model, so two points 7km apart on opposite sides of a ridge
// come back with genuinely different values, not the same model cell read
// twice — which is precisely the terrain signal a siting decision turns on,
// and the reason "zoom in for more detail" has to keep paying out past the
// ~11km native grid. Humidity and wind do not get that treatment and are
// interpolated below their model resolution, so the finest levels sharpen
// the temperature term of FFDI more than the wind term. Each level still
// costs exactly one 10x10-cell request per tile, so going finer is free in
// API budget per tile — it is only the number of tiles a region takes that
// grows, which MAX_TILES_PER_VIEW on the client already bounds.
const LEVELS = [
  { res: 1, span: 10, min_zoom: 6 },
  { res: 0.5, span: 5, min_zoom: 7 },
  { res: 0.25, span: 2.5, min_zoom: 8 },
  { res: 0.125, span: 1.25, min_zoom: 9 },
  { res: 0.0625, span: 0.625, min_zoom: 10 },
];

// Only one tile builds at a time. The rate-limit budget is shared with the
// global refresh (openMeteo.js's token bucket), and a user panning quickly
// could otherwise queue up dozens of tiles and starve everything else.
const MAX_CONCURRENT_BUILDS = 1;

// Someone is watching the map while this runs, so a tile gives up quickly
// and says so rather than retrying for eleven minutes behind a spinner —
// and, just as importantly, rather than holding the single build slot for
// eleven minutes and starving every other tile. Background builds (the
// world snapshot, the climatology) keep the patient default.
const TILE_MAX_ATTEMPTS = 2;

// How long a failed tile is remembered as failed. Rate limits are the
// common cause and they clear on a wall-clock minute, so this is long
// enough to stop a pan from hammering a limit that's already tripped, and
// short enough that the map recovers on its own.
const FAILURE_COOLDOWN_MS = 90000;

const memory = new Map(); // key -> tile
const failures = new Map(); // key -> { at, message }
const building = new Map(); // key -> promise
const lastRequested = new Map(); // key -> when a client last asked for it
const queue = [];
let activeBuilds = 0;

// The frontend polls every 4s (RegionRefinement.jsx's POLL_MS) for a tile
// it's still waiting on, and stops polling the moment it no longer wants
// it — a pan, a zoom past the level, or a resolution change. With
// MAX_CONCURRENT_BUILDS=1 a build can sit queued for a while behind
// others, so by the time it reaches the front nobody may be asking for it
// any more. Building it anyway would spend real rate-limit budget on
// ground nobody's looking at any more, competing with whatever tile *is*
// still wanted — so a queued build is dropped, not run, once it's gone
// this long without a fresh request. Comfortably above the poll interval
// so ordinary polling jitter can't misread as abandonment.
const ABANDON_MS = 10000;

function levelFor(res) {
  return LEVELS.find((l) => l.res === res);
}

function tileKey(res, row, col) {
  return `${res}/${row}/${col}`;
}

function tileFile(res, row, col) {
  return path.join(CACHE_DIR, `${res}_${row}_${col}.json`);
}

// Tile (row, col) -> its geographic box. Row 0 is the northern edge of the
// world, matching the global grid's row order.
function tileBounds(level, row, col) {
  const latMax = 90 - row * level.span;
  const lngMin = -180 + col * level.span;
  return {
    latMin: latMax - level.span,
    latMax,
    lngMin,
    lngMax: lngMin + level.span,
  };
}

function isFresh(tile) {
  return tile && Date.now() - new Date(tile.generated_at).getTime() < TTL_MS;
}

function loadFromDisk(res, row, col) {
  const file = tileFile(res, row, col);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function buildTile(level, row, col) {
  const bounds = tileBounds(level, row, col);
  const { n_lat: nLat, n_lng: nLng, cells: landCells } = landCellsInBox(bounds, level.res);

  const base = {
    res: level.res,
    row,
    col,
    generated_at: new Date().toISOString(),
    bounds: {
      lat_min: bounds.latMin,
      lat_max: bounds.latMax,
      lng_min: bounds.lngMin,
      lng_max: bounds.lngMax,
    },
    n_lat: nLat,
    n_lng: nLng,
  };

  // An all-ocean tile costs nothing and still gets cached, so the map
  // doesn't ask again every time it pans across open water.
  if (landCells.length === 0) {
    return { ...base, cells: [] };
  }

  const climatology = loadClimatology();
  const responses = await fetchForCells({
    cells: landCells,
    endpoint: FORECAST_ENDPOINT,
    maxAttempts: TILE_MAX_ATTEMPTS,
    params: {
      current:
        'temperature_2m,relative_humidity_2m,wind_speed_10m,precipitation,soil_moisture_0_to_1cm',
      daily: 'precipitation_sum',
      past_days: '31',
      forecast_days: '1',
    },
  });

  const cells = landCells.map((cell, i) => {
    const response = responses[i] || {};
    const current = response.current || {};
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

    return {
      row: cell.row,
      col: cell.col,
      lat: cell.lat,
      lng: cell.lng,
      risk: round1(wildfireRisk({ ffdiValue, fuel, fuelModelAvailable: Boolean(climatology) })),
      ffdi: round1(ffdiValue),
      ffdi_class: ffdiClass(ffdiValue),
      fuel: fuel == null ? null : round2(fuel),
      temperature: round1(weather.temperature),
      humidity: round1(weather.humidity),
      wind_speed: round1(weather.windSpeedKmh),
      soil_moisture: weather.soilMoisture == null ? null : round2(weather.soilMoisture),
      precip_30d: round1(precip30dMm),
      annual_precip: climate ? Math.round(climate.annualPrecipMm) : null,
    };
  });

  return { ...base, cells };
}

// Serialized through a queue so at most MAX_CONCURRENT_BUILDS run at once.
function enqueue(key, task) {
  return new Promise((resolve, reject) => {
    queue.push({ key, task, resolve, reject });
    drain();
  });
}

function drain() {
  while (activeBuilds < MAX_CONCURRENT_BUILDS && queue.length > 0) {
    const { key, task, resolve, reject } = queue.shift();

    // Nobody has polled for this tile recently — the view that wanted it
    // has moved on. Drop it before it ever touches the network, rather
    // than spending shared rate-limit budget (and a confusing "failed"
    // log line) on ground nobody's looking at any more.
    if (Date.now() - (lastRequested.get(key) || 0) > ABANDON_MS) {
      reject(Object.assign(new Error('abandoned'), { abandoned: true }));
      continue;
    }

    activeBuilds++;
    task()
      .then(resolve, reject)
      .finally(() => {
        activeBuilds--;
        drain();
      });
  }
}

// Returns the tile if it's cached and fresh, otherwise kicks off a build
// and returns null. Never blocks on a build — the caller responds 202 and
// the map asks again.
function getTile(res, row, col) {
  const level = levelFor(res);
  if (!level) throw Object.assign(new Error(`unsupported resolution ${res}`), { status: 400 });

  const maxRow = Math.ceil(180 / level.span);
  const maxCol = Math.ceil(360 / level.span);
  if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= maxRow || col < 0 || col >= maxCol) {
    throw Object.assign(new Error('tile out of range'), { status: 400 });
  }

  const key = tileKey(res, row, col);
  lastRequested.set(key, Date.now());

  // A recent failure is reported rather than silently retried — an
  // invisible failure is indistinguishable from a tile that's merely slow,
  // and the map has no way to tell the user why detail never arrived.
  const failure = failures.get(key);
  if (failure && Date.now() - failure.at < FAILURE_COOLDOWN_MS) {
    throw Object.assign(new Error(failure.message), { status: 503 });
  }

  let tile = memory.get(key);
  if (!tile) {
    tile = loadFromDisk(res, row, col);
    if (tile) memory.set(key, tile);
  }
  if (isFresh(tile)) return tile;

  if (!building.has(key)) {
    const promise = enqueue(key, () => buildTile(level, row, col))
      .then((built) => {
        memory.set(key, built);
        failures.delete(key);
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(tileFile(res, row, col), JSON.stringify(built));
        return built;
      })
      .catch((err) => {
        // An abandoned build never touched the network, so it isn't a
        // real failure — it shouldn't spam the log or start a 90s cooldown
        // that would refuse a genuine future request for this tile.
        if (!err.abandoned) {
          failures.set(key, { at: Date.now(), message: err.message });
          console.warn(`Region tile ${key} failed: ${err.message}`);
        }
        throw err;
      })
      .finally(() => {
        building.delete(key);
      });
    building.set(key, promise);
    promise.catch(() => {
      // Reported to the next poll via `failures` above; swallowed here so
      // a tile nobody is waiting on can't become an unhandled rejection.
    });
  }

  // A stale-but-present tile is better than nothing while the rebuild runs.
  return tile || null;
}

function pendingCount() {
  return building.size;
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

module.exports = { getTile, pendingCount, LEVELS, tileBounds, levelFor };
