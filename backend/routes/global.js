// routes/global.js — the global wildfire-risk screen's API.
//
// Unlike /readings and /nodes/latest, none of this comes from the sensor
// network or the database: it's derived from public global weather and
// reanalysis data (see global/openMeteo.js) and exists to answer the
// question that comes *before* the network does — where should nodes go,
// and how far apart. The heavy lifting (fetching, caching, single-flight
// refresh) lives in global/store.js; this file is just the HTTP surface.

const express = require('express');
const store = require('../global/store');
const regionTiles = require('../global/regionTiles');
const { FFDI_CLASSES } = require('../global/fireRisk');

const router = express.Router();

// The snapshot itself. Returns 202 with no cells while the first build is
// still running, so the frontend can poll /global/status and show real
// progress instead of hanging on a 60-second request.
router.get('/global/risk', (req, res) => {
  const snapshot = store.currentOrRefresh();
  if (!snapshot) {
    return res.status(202).json({ ...store.status(), cells: null });
  }
  // `region_tiling` is server configuration rather than snapshot data, so
  // it's attached on the way out instead of baked into the cached file —
  // changing the refinement ladder shouldn't invalidate a snapshot that
  // took seven minutes to build.
  return res.json({
    ...snapshot,
    region_tiling: regionTiles.LEVELS,
    status: store.status(),
  });
});

router.get('/global/status', (req, res) => {
  res.json(store.status());
});

// The FFDI danger classes the backend scored with, so anything labelling a
// fire-weather number reads from the same definition.
router.get('/global/classes', (req, res) => {
  res.json({
    // The open-ended top class carries `Infinity`, which JSON turns into
    // `null` — sent explicitly as null so the client reads it as "no upper
    // bound" rather than as a serialization accident.
    ffdi_classes: FFDI_CLASSES.map((c) => ({
      ...c,
      max: Number.isFinite(c.max) ? c.max : null,
    })),
  });
});

// One refinement tile: a small, fine-resolution patch of the risk surface,
// computed on demand for wherever the map is currently looking. Returns 202
// while it's being built — tiles take ~15 seconds, so the map asks again
// rather than holding a request open. See global/regionTiles.js for why
// detail is computed per-viewport instead of globally.
router.get('/global/region', (req, res) => {
  const resolution = Number(req.query.res);
  const row = Number(req.query.row);
  const col = Number(req.query.col);

  try {
    const tile = regionTiles.getTile(resolution, row, col);
    if (!tile) {
      return res.status(202).json({ state: 'building', res: resolution, row, col });
    }
    return res.json(tile);
  } catch (err) {
    // 503 means the tile couldn't be computed right now — almost always
    // the upstream rate limit. The map keeps the coarse surface and says
    // refinement is unavailable rather than spinning forever.
    return res.status(err.status || 500).json({ error: err.message });
  }
});

// Force a rebuild (the "refresh" button). Fire-and-forget: the build is
// single-flight in the store, so hammering this is harmless.
router.post('/global/refresh', (req, res) => {
  store.refresh().catch(() => {
    /* surfaced via /global/status */
  });
  res.status(202).json(store.status());
});

module.exports = router;
