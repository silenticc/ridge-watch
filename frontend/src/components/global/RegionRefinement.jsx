import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMap, useMapEvents } from 'react-leaflet';
import GlobalFieldLayer from './GlobalFieldLayer.jsx';
import { api } from '../../api.js';

// Fetches and draws fine-resolution risk tiles for whatever the map is
// currently looking at, on top of the coarse global surface.
//
// The global snapshot is a 2.5° lattice — cells ~275km across. That answers
// "which parts of the world have wildfire risk", but not "where inside this
// region does a node go", because at that resolution an entire mountain
// range is one flat colour and zooming in reveals nothing new. Raising the
// global resolution isn't an option: 1° would be ~14,000 cells and half an
// hour per refresh, nearly all of it spent on places nobody is looking at.
//
// So detail is computed where someone is actually looking. This asks the
// backend for the tiles covering the viewport; each is ~100 land cells and
// about fifteen seconds of API budget, they arrive progressively, and the
// backend caches them so panning back is instant. See
// backend/global/regionTiles.js.
//
// Which level is used is normally picked from the zoom, but the sidebar can
// pin it (`requestedRes`) — see the note on WORLD_ONLY_RES below.

// Tiles land above the global surface but below markers and controls. Each
// *level* gets its own fixed z-index (finer over coarser) rather than one
// derived from position in a sorted array: an array index changes whenever
// a neighbouring tile arrives or scrolls out of view, and since z-index is
// a prop on the overlay that would re-rasterize every tile on screen for
// no visual change.
const TILE_Z_INDEX = 350;

// Sheerer than GlobalFieldLayer's own default (used for the world
// snapshot). A refined tile exists so terrain — a ridge, a valley, an
// aspect change — can be sited against; at the world-snapshot opacity a
// flat colour wash across the whole viewport buried exactly that detail,
// which defeats the reason to zoom in at all.
const TILE_OPACITY = 0.4;

// A hard ceiling on how many tiles one viewport may request. Zoomed out to
// the edge of the refinement threshold a viewport can cover a lot of
// ground, and each tile costs real API budget — better to stay coarse and
// let the user zoom further than to spend minutes refining a continent.
const MAX_TILES_PER_VIEW = 12;

// Sentinel for "the world snapshot, nothing finer" in the sidebar's
// resolution picker. It isn't a tile level — there are no 2.5° tiles — so
// selecting it simply means no level is active.
export const WORLD_ONLY_RES = 2.5;

// Tiles are drawn one ring beyond the viewport, so a short pan reveals
// data that is already loaded rather than a hole that fills in a moment
// later.
const CULL_MARGIN_TILES = 1;

// An upper bound on tiles held in memory at once. Panning across a
// continent at 0.0625° would otherwise accumulate thousands of payloads
// and, before the culling below, thousands of live image overlays — which
// is its own answer to "why is zooming slow". Evicted tiles are still on
// the server's disk cache, so re-entering that area re-fetches instantly.
const MAX_CACHED_TILES = 240;

// Pan and zoom fire in bursts. Recomputing the wanted-tile set, the
// culling and the sidebar status on every one of them is wasted work in
// the middle of a gesture, so the view is sampled once it settles.
const VIEW_SETTLE_MS = 150;

const POLL_MS = 4000;

function levelForZoom(levels, zoom) {
  if (!levels) return null;
  // Highest-resolution level whose threshold the zoom has passed.
  let active = null;
  for (const level of levels) {
    if (zoom >= level.min_zoom) active = level;
  }
  return active;
}

// Which tiles of `level` cover the map's current view, optionally with a
// margin of extra rings around it.
function tilesForBounds(level, bounds, margin = 0) {
  const { span } = level;
  const rowStart = Math.floor((90 - bounds.getNorth()) / span) - margin;
  const rowEnd = Math.floor((90 - bounds.getSouth()) / span) + margin;
  const colStart = Math.floor((bounds.getWest() + 180) / span) - margin;
  const colEnd = Math.floor((bounds.getEast() + 180) / span) + margin;

  const maxRow = Math.ceil(180 / span);
  const maxCol = Math.ceil(360 / span);
  const tiles = [];

  for (let row = Math.max(0, rowStart); row <= Math.min(maxRow - 1, rowEnd); row++) {
    for (let col = colStart; col <= colEnd; col++) {
      // Panning past the antimeridian produces out-of-range columns; wrap
      // them back rather than dropping them.
      const wrapped = ((col % maxCol) + maxCol) % maxCol;
      tiles.push({ res: level.res, row, col: wrapped });
    }
  }
  return tiles;
}

function tileKey(t) {
  return `${t.res}/${t.row}/${t.col}`;
}

// Stitches every loaded tile of one level into a single grid before it is
// drawn.
//
// Tiles of a level all sit on the same global lattice — `span / res` is 10
// for every level by construction — so a tile's cell at local (r, c) is
// global cell (row·10 + r, col·10 + c). Re-indexing them into one grid is
// therefore just addition, and it is worth doing because the alternative is
// visible: rasterizing each tile alone means the interpolation has no
// neighbours at a tile's edge, so adjacent tiles meet with a half-cell step
// and the map is ruled with seams — an artefact of how the data was
// *fetched*, drawn as though it were a feature of the terrain. Merging
// gives the interpolator the real neighbouring values across those borders,
// which removes the seams outright rather than hiding them, and costs no
// extra API budget because it re-uses tiles already in hand.
//
// It also collapses ~6 image overlays per level into one, which is one
// fewer thing for Leaflet to re-project on every frame of a zoom.
//
// Tiles not loaded yet simply leave holes, and a hole behaves exactly like
// the sea does: the interpolation weights fall away over one cell and the
// coarser surface underneath shows through, so a half-loaded region fades
// between resolutions instead of ending at a hard edge.
function mergeTiles(group, res, span) {
  const per = Math.round(span / res);
  const tileCols = Math.round(360 / span);

  // A viewport straddling the antimeridian sees tile columns from both ends
  // of the range (…574, 575, 0, 1…). Unwrapping them relative to the first
  // tile keeps the merged grid contiguous; the resulting bounds can fall
  // outside -180..180, which is exactly how Leaflet expects to be told
  // about ground on the far side of the seam.
  const refCol = group[0].col;
  const unwrap = (col) => {
    let d = col - refCol;
    if (d > tileCols / 2) d -= tileCols;
    else if (d < -tileCols / 2) d += tileCols;
    return refCol + d;
  };

  const placed = group.map((tile) => ({ tile, col: unwrap(tile.col) }));
  let minRow = Infinity;
  let maxRow = -Infinity;
  let minCol = Infinity;
  let maxCol = -Infinity;
  for (const { tile, col } of placed) {
    if (tile.row < minRow) minRow = tile.row;
    if (tile.row > maxRow) maxRow = tile.row;
    if (col < minCol) minCol = col;
    if (col > maxCol) maxCol = col;
  }

  const rowOffset = minRow * per;
  const colOffset = minCol * per;
  const nLat = (maxRow - minRow + 1) * per;
  const nLng = (maxCol - minCol + 1) * per;

  const cells = [];
  for (const { tile, col } of placed) {
    const dRow = tile.row * per - rowOffset;
    const dCol = col * per - colOffset;
    for (const cell of tile.cells) {
      cells.push({ ...cell, row: cell.row + dRow, col: cell.col + dCol });
    }
  }

  return {
    res,
    n_lat: nLat,
    n_lng: nLng,
    bounds: {
      lat_max: 90 - rowOffset * res,
      lat_min: 90 - (rowOffset + nLat) * res,
      lng_min: -180 + colOffset * res,
      lng_max: -180 + (colOffset + nLng) * res,
    },
    cells,
  };
}

// How far in the user would have to zoom for `level` to fit inside the
// per-view tile cap. Powers the sidebar's "zoom to refine" button, so a
// resolution the current view can't afford is a thing you can act on
// rather than a dead end.
//
// The visible span shrinks by 2x per zoom level, so this walks the ladder
// rather than solving it: the tile count is a product of two ceilings and
// isn't worth inverting analytically for a number that only ever labels a
// button.
function zoomToAfford(level, bounds, zoom, maxZoom) {
  const width = bounds.getEast() - bounds.getWest();
  const height = bounds.getNorth() - bounds.getSouth();
  for (let extra = 0.5; zoom + extra <= maxZoom; extra += 0.5) {
    const k = 2 ** extra;
    const count =
      (Math.ceil(width / k / level.span) + 1) * (Math.ceil(height / k / level.span) + 1);
    if (count <= MAX_TILES_PER_VIEW) return Math.round((zoom + extra) * 10) / 10;
  }
  return null;
}

export default function RegionRefinement({ levels, field, requestedRes, onStatusChange }) {
  const map = useMap();
  const [tiles, setTiles] = useState({}); // key -> tile payload
  const [zoom, setZoom] = useState(map.getZoom());
  // Bumped whenever the view settles so the request, culling and status
  // effects re-run against the new viewport. A counter rather than the
  // bounds object itself, because Leaflet returns a fresh object every call
  // and it would never compare equal.
  const [viewVersion, setViewVersion] = useState(0);

  // Tiles we've asked for and are still waiting on, and tiles already
  // requested — both kept out of React state so that resolving one doesn't
  // re-run the request effect.
  const pending = useRef(new Set());
  const requested = useRef(new Set());
  const inFlight = useRef(new Set());
  const [failure, setFailure] = useState(null);

  // res -> { signature, grid } for the stitched surfaces, so an unchanged
  // level keeps object identity across renders (see `surfaces`).
  const mergedCache = useRef(new Map());

  const settleTimer = useRef(null);
  const settle = useCallback(() => {
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      setZoom(map.getZoom());
      setViewVersion((v) => v + 1);
    }, VIEW_SETTLE_MS);
  }, [map]);

  useEffect(() => () => clearTimeout(settleTimer.current), []);

  useMapEvents({ zoomend: settle, moveend: settle });

  // Zoom picks the level unless the sidebar has pinned one. A pinned level
  // that the current view can't afford is reported rather than silently
  // ignored — see `tooManyTiles` below — because a picker that appears to
  // do nothing is worse than one that says why.
  const level = useMemo(() => {
    if (requestedRes == null) return levelForZoom(levels, zoom);
    if (requestedRes === WORLD_ONLY_RES) return null;
    return (levels || []).find((l) => l.res === requestedRes) || null;
  }, [levels, zoom, requestedRes]);

  const fetchTile = useCallback(async (spec) => {
    const key = tileKey(spec);
    // Counted as loading from the moment the request leaves, not from the
    // first 202. Otherwise the sidebar reports a resolution during the
    // window where the request is in flight and nothing is drawn at it yet,
    // which reads as "this is what you're looking at" when it isn't.
    pending.current.add(key);
    // The 4s poll below walks `pending`, which now includes requests that
    // are merely slow, so without this a tile taking longer than one tick
    // would be asked for twice over.
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    try {
      const data = await api.getRegionTile(spec.res, spec.row, spec.col);
      if (data && data.cells) {
        pending.current.delete(key);
        setFailure(null);
        setTiles((prev) => {
          const next = { ...prev, [key]: data };
          // Insertion-ordered eviction. Anything dropped is still on the
          // server's disk cache, and `requested` has to drop with it or the
          // tile could never be asked for again.
          const keys = Object.keys(next);
          for (let i = 0; i < keys.length - MAX_CACHED_TILES; i++) {
            delete next[keys[i]];
            requested.current.delete(keys[i]);
          }
          return next;
        });
      }
      // Otherwise it's a 202 — still building on the server, so the key
      // stays in `pending` and the poll below retries it.
    } catch (err) {
      // A failed tile shouldn't break the map — the coarse surface is
      // still underneath it — but it shouldn't fail silently either, or
      // "no detail ever appeared" is indistinguishable from "still
      // loading". Drop it from `requested` so a later pan can retry.
      pending.current.delete(key);
      requested.current.delete(key);
      setFailure(err.message);
    } finally {
      inFlight.current.delete(key);
    }
  }, []);

  // Request whatever the current view needs, and let go of what it doesn't.
  useEffect(() => {
    const wanted = level ? tilesForBounds(level, map.getBounds()) : [];
    const wantedKeys = new Set(wanted.map(tileKey));

    // Abandon tiles still queued for a level or a place the map has left.
    //
    // The backend builds one tile at a time out of a rate-limit budget
    // shared with the world refresh, so without this a single flick through
    // four zoom levels leaves two dozen tiles queued for ground nobody is
    // looking at any more — and each one holds the only build slot for its
    // full ~15 seconds ahead of the tiles the user is actually waiting on.
    // Dropping them from `requested` too means coming back re-asks, by
    // which time the server has usually finished and cached them anyway.
    //
    // Coarser levels are still *drawn* underneath the active one (see
    // `visible`), but only if they already arrived — chasing them costs the
    // same budget as the level being looked at, and the world grid is
    // underneath either way.
    for (const key of pending.current) {
      if (!wantedKeys.has(key)) {
        pending.current.delete(key);
        requested.current.delete(key);
      }
    }

    if (!level || wanted.length > MAX_TILES_PER_VIEW) return;

    for (const spec of wanted) {
      const key = tileKey(spec);
      if (requested.current.has(key)) continue;
      requested.current.add(key);
      fetchTile(spec);
    }
  }, [map, level, viewVersion, fetchTile]);

  // Poll the ones the server is still building.
  useEffect(() => {
    const id = setInterval(() => {
      for (const key of pending.current) {
        const [res, row, col] = key.split('/').map(Number);
        fetchTile({ res, row, col });
      }
    }, POLL_MS);
    return () => clearInterval(id);
  }, [fetchTile]);

  // What actually gets drawn: one stitched grid per level.
  //
  // Every level at or coarser than the active one is drawn, coarsest first,
  // so a finer surface paints over the coarser one covering the same
  // ground. Showing only the active level would be simpler, but zooming
  // from one level to the next would then drop all refinement and snap back
  // to the 2.5° world grid for the fifteen-odd seconds the finer tiles take
  // to arrive — a visible regression in detail as a direct result of
  // zooming in, which is the opposite of what the gesture asks for.
  //
  // The set is restricted to tiles covering the viewport. Drawing every tile
  // ever loaded is what the previous version did, and each one is a live
  // `L.ImageOverlay` that Leaflet re-projects on every frame of every zoom —
  // so after a few minutes of panning, the cost of zooming grew with how
  // much of the world had been visited.
  const surfaces = useMemo(() => {
    if (!level || !levels) return [];
    const bounds = map.getBounds();
    const wanted = new Set();
    for (const l of levels) {
      if (l.res < level.res) continue; // finer than active — not drawn yet
      for (const spec of tilesForBounds(l, bounds, CULL_MARGIN_TILES)) wanted.add(tileKey(spec));
    }

    const byRes = new Map();
    for (const [key, tile] of Object.entries(tiles)) {
      if (!wanted.has(key)) continue;
      if (!byRes.has(tile.res)) byRes.set(tile.res, []);
      byRes.get(tile.res).push(tile);
    }

    // The coarser levels exist to cover the gaps while the active level
    // loads. Once it covers the viewport on its own they are pure stacked
    // opacity over the satellite imagery — and the imagery is what a siting
    // decision is actually read against, which is the whole reason these
    // surfaces are drawn at 0.7 rather than solid.
    const activeKeys = tilesForBounds(level, bounds).map(tileKey);
    const covered = activeKeys.length > 0 && activeKeys.every((k) => tiles[k] && wanted.has(k));
    const drawnLevels = covered ? levels.filter((l) => l.res === level.res) : levels;

    // Reuse the previous merged grid when a level's contributing tiles
    // haven't changed. Panning re-runs this memo, and handing
    // GlobalFieldLayer a fresh object for an unchanged level would make it
    // re-rasterize and re-encode a canvas that would come out identical —
    // once per pan, per level, for nothing.
    const cache = mergedCache.current;
    return drawnLevels
      .filter((l) => byRes.has(l.res))
      .sort((a, b) => b.res - a.res) // coarsest first, so finer paints over it
      .map((l) => {
        const group = byRes.get(l.res).sort((a, b) => a.row - b.row || a.col - b.col);
        const signature = group.map((t) => `${t.row}/${t.col}/${t.generated_at}`).join(',');
        let entry = cache.get(l.res);
        if (!entry || entry.signature !== signature) {
          entry = { signature, grid: mergeTiles(group, l.res, l.span) };
          cache.set(l.res, entry);
        }
        return {
          key: `level-${l.res}`,
          // `levels` runs coarse to fine, so its index is the stacking
          // order: finer surfaces paint over the coarser ones covering the
          // same ground. Taken from the level rather than from this array's
          // position, so a coarser level scrolling out of view can't
          // renumber the ones above it and force them to redraw.
          zIndex: TILE_Z_INDEX + levels.indexOf(l),
          drawn: group.length,
          grid: entry.grid,
        };
      });
    // `viewVersion` stands in for the map bounds, which are a fresh object
    // on every call and can never compare equal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, levels, level, tiles, viewVersion]);

  // Report refinement state upward for the sidebar's status line and so
  // the cell inspector can answer clicks from the finest tile that is
  // actually on screen.
  //
  // Guarded by a signature comparison: the parent turns this into state, so
  // firing on every render — which a dependency-free effect would do —
  // would loop forever.
  const lastSignature = useRef(null);
  useEffect(() => {
    if (!onStatusChange) return;
    const bounds = map.getBounds();
    const needed = level ? tilesForBounds(level, bounds).length : 0;
    const tooManyTiles = Boolean(level) && needed > MAX_TILES_PER_VIEW;
    const zoomNeeded = tooManyTiles
      ? zoomToAfford(level, bounds, map.getZoom(), map.getMaxZoom())
      : null;
    const signature = [
      level ? level.res : 'none',
      pending.current.size,
      surfaces.map((s) => `${s.grid.res}:${s.drawn}`).join(','),
      tooManyTiles,
      zoomNeeded,
      requestedRes,
      failure || '',
    ].join('|');
    if (signature === lastSignature.current) return;
    lastSignature.current = signature;
    onStatusChange({
      level,
      pending: pending.current.size,
      ready: surfaces.reduce((n, s) => n + s.drawn, 0),
      tooManyTiles,
      zoomNeeded,
      failure,
      // The exact grids on screen, so a click is answered from the same
      // data the click landed on rather than from a finer tile left over
      // somewhere the map no longer draws.
      tiles: Object.fromEntries(surfaces.map(({ key, grid }) => [key, grid])),
    });
  }, [map, level, requestedRes, surfaces, failure, onStatusChange]);

  return (
    <>
      {surfaces.map(({ key, grid, zIndex }) => (
        <GlobalFieldLayer key={key} grid={grid} field={field} opacity={TILE_OPACITY} zIndex={zIndex} />
      ))}
    </>
  );
}
