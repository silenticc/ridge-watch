// global/landGrid.js — the fixed world grid this screen is computed on.
//
// The node-network map interpolates between wherever sensors happen to be
// (scattered points, IDW — see frontend InterpolatedFieldLayer). This
// screen is the opposite problem: there are no sensors yet, and the whole
// point is deciding where they should go. So the sample locations are a
// regular lat/lng lattice instead, and only over land — querying 70% of
// the planet's surface for a wildfire index would be wasted requests.
//
// Land/sea comes from Natural Earth's 110m land polygons, shipped offline
// in the `world-atlas` package (~55KB of TopoJSON). It's resolved once per
// resolution and cached on disk, because point-in-polygon over ~1400 rings
// for a few thousand cells is a second or two of work we shouldn't repeat
// on every boot.

const fs = require('fs');
const path = require('path');
const { feature } = require('topojson-client');
const topology = require('world-atlas/land-110m.json');

const CACHE_DIR = path.join(__dirname, 'cache');

// Antarctica is excluded at the south end (permanent ice, no fuel, and no
// one is deploying a sensor network there); the north end stops at the
// tree line's outer limit rather than the pole for the same reason.
const LAT_MIN = -56;
const LAT_MAX = 78;

// Polygon rings, each with a precomputed bounding box so the point-in-
// polygon test can reject the ~1400 rings that obviously can't contain a
// given point before doing any real work.
let ringsCache = null;
function landRings() {
  if (ringsCache) return ringsCache;
  const land = feature(topology, topology.objects.land);
  const rings = [];
  for (const f of land.features) {
    const polygons =
      f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    for (const polygon of polygons) {
      const [outer, ...holes] = polygon;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [x, y] of outer) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      rings.push({ outer, holes, minX, maxX, minY, maxY });
    }
  }
  ringsCache = rings;
  return rings;
}

// Standard even-odd ray casting.
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function isLand(lng, lat) {
  for (const ring of landRings()) {
    if (lng < ring.minX || lng > ring.maxX || lat < ring.minY || lat > ring.maxY) continue;
    if (!pointInRing(lng, lat, ring.outer)) continue;
    if (ring.holes.some((hole) => pointInRing(lng, lat, hole))) continue;
    return true;
  }
  return false;
}

// Builds (or loads) the land-cell list for a given resolution.
//
// Cells are identified by integer (row, col) indices into the full
// rectangular lattice, not just by lat/lng — the frontend rasterizer needs
// to place each value back into a regular array to interpolate across it,
// and sea cells have to stay addressable as holes rather than being
// silently skipped.
function buildGrid(resolutionDeg) {
  const nLat = Math.round((LAT_MAX - LAT_MIN) / resolutionDeg);
  const nLng = Math.round(360 / resolutionDeg);
  const cells = [];

  for (let row = 0; row < nLat; row++) {
    // row 0 is the northern edge, matching image/canvas row order so the
    // frontend can write rows top-down without flipping.
    const lat = LAT_MAX - (row + 0.5) * resolutionDeg;
    for (let col = 0; col < nLng; col++) {
      const lng = -180 + (col + 0.5) * resolutionDeg;
      if (!isLand(lng, lat)) continue;
      cells.push({ row, col, lat: round4(lat), lng: round4(lng) });
    }
  }

  return {
    resolution_deg: resolutionDeg,
    bounds: { lat_min: LAT_MIN, lat_max: LAT_MAX, lng_min: -180, lng_max: 180 },
    n_lat: nLat,
    n_lng: nLng,
    cells,
  };
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

const memo = new Map();

function landGrid(resolutionDeg) {
  const key = String(resolutionDeg);
  if (memo.has(key)) return memo.get(key);

  const cacheFile = path.join(CACHE_DIR, `land-grid-${key}.json`);
  if (fs.existsSync(cacheFile)) {
    try {
      const grid = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      memo.set(key, grid);
      return grid;
    } catch {
      /* corrupt cache — fall through and rebuild it */
    }
  }

  const grid = buildGrid(resolutionDeg);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(grid));
  memo.set(key, grid);
  return grid;
}

// Land cells inside an arbitrary box, on that box's own lattice.
//
// The global grid above is one fixed lattice for the whole planet. This is
// for the regional refinement tiles (see regionTiles.js): a small box at a
// much finer resolution, with (row, col) numbered from the box's own
// north-west corner rather than the world's, so a tile is self-describing
// and the frontend can rasterize it with exactly the same code path as the
// global grid.
function landCellsInBox({ latMin, latMax, lngMin, lngMax }, resolutionDeg) {
  const nLat = Math.round((latMax - latMin) / resolutionDeg);
  const nLng = Math.round((lngMax - lngMin) / resolutionDeg);
  const cells = [];

  for (let row = 0; row < nLat; row++) {
    const lat = latMax - (row + 0.5) * resolutionDeg;
    for (let col = 0; col < nLng; col++) {
      const lng = lngMin + (col + 0.5) * resolutionDeg;
      // Wrapped for the tile that straddles the antimeridian.
      const testLng = ((((lng + 180) % 360) + 360) % 360) - 180;
      if (!isLand(testLng, lat)) continue;
      cells.push({ row, col, lat: round4(lat), lng: round4(testLng) });
    }
  }

  return { n_lat: nLat, n_lng: nLng, cells };
}

// Approximate surface area of one grid cell at a given latitude, in km².
// Cells are equal in degrees, not in area — a 2.5° cell at 60°N covers
// half the ground one at the equator does — so any "how many nodes would
// this take" number has to weight by this rather than counting cells.
function cellAreaKm2(lat, resolutionDeg) {
  const KM_PER_DEG = 111.32;
  const height = resolutionDeg * KM_PER_DEG;
  const width = resolutionDeg * KM_PER_DEG * Math.cos((lat * Math.PI) / 180);
  return height * Math.max(0, width);
}

module.exports = { landGrid, landCellsInBox, cellAreaKm2, isLand, LAT_MIN, LAT_MAX };
