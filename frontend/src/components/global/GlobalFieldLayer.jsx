import { useEffect, useRef } from 'react';
import { useMap } from 'react-leaflet';
import L from 'leaflet';
import { normalizeValue, colorAtT, alphaAtT } from '../../constants';

// Rasterizes one regular lat/lng grid of risk values into a single
// bounds-anchored image overlay.
//
// Used for both the coarse global snapshot and the fine refinement tiles
// layered on top of it (see RegionRefinement.jsx) — they have the same
// shape (`bounds`, `n_lat`, `n_lng`, sparse `cells` with row/col), so one
// component draws both and a tile is just a small grid with a small
// bounding box.
//
// This is the same *idea* as the node map's InterpolatedFieldLayer — a
// continuous field on a canvas dropped on the map — but the geometry is
// the opposite problem, so it is not the same code. There, the samples are
// scattered sensors at arbitrary positions, which is what forces IDW: with
// no structure to exploit you must weigh every node against every pixel.
// Here the samples are already a regular lattice, so each pixel sits
// between exactly four known neighbours and bilinear interpolation is both
// exact and O(1) per pixel.
//
// The wrinkle bilinear doesn't handle out of the box is that the lattice is
// punched full of holes: ~70% of the planet is sea and has no value at all.
// Rather than treating a missing neighbour as zero (which would draw a dark
// "no risk" halo around every coastline, exactly where risk is often
// highest), the four weights are renormalized over whichever neighbours
// exist, and the sum of the present weights becomes the pixel's alpha.
// Coastlines then fade out over one cell instead of ending in a hard edge,
// and a pixel with no land neighbours at all is fully transparent for free.

// --- projection -------------------------------------------------------
//
// THE thing to understand about this file. `L.ImageOverlay` places an
// image by projecting only its two corners and stretching it linearly
// between them (see ImageOverlay._reset in leaflet-src.js) — so the
// canvas is stretched linearly in *Web Mercator*, not in latitude.
//
// The data is on a lattice that is regular in *latitude*. Writing one
// canvas row per constant slice of latitude therefore hands Leaflet an
// image whose rows it then redistributes along a completely different
// curve. Over the world grid's 78°N–57°S extent that is not a subtle
// error: the row holding 30°N lands on screen at 50°N, so the whole
// Mediterranean's risk values get painted across Scandinavia. Every
// latitude is displaced, by up to ~2,250 km, which makes the colour under
// the cursor unrelated to the cell the inspector reports for that click.
//
// So rows are laid out in Mercator instead: each output row is a constant
// slice of Mercator y, converted back to a latitude, and *that* latitude
// picks the fractional grid row to interpolate. Columns need no such
// treatment — Mercator x is linear in longitude.
const DEG = Math.PI / 180;

// Leaflet's SphericalMercator.project clamps latitude to this before
// projecting, so the drawing extent has to be clamped identically or the
// image is stretched to a box Leaflet placed somewhere else.
const MERC_LAT_LIMIT = 85.0511287798;

function clampLat(lat) {
  return lat > MERC_LAT_LIMIT ? MERC_LAT_LIMIT : lat < -MERC_LAT_LIMIT ? -MERC_LAT_LIMIT : lat;
}

function mercY(lat) {
  return Math.log(Math.tan(Math.PI / 4 + (clampLat(lat) * DEG) / 2));
}

function invMercY(y) {
  return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / DEG;
}

// Output pixels per grid cell. The browser smooths the overlay again when
// it scales the image, so this only needs to be fine enough that the
// interpolation itself isn't visibly stepped.
const CELL_PX = 8;

// Mercator stretches the canvas towards the poles, so a grid sized for
// CELL_PX rows per cell at its equator-most edge needs more rows than it
// has cells. This caps the result: a browser canvas dimension in the tens
// of thousands is a memory cliff, and no useful grid gets near it.
const MAX_CANVAS_PX = 4096;

// Scatters the sparse cell list back into a dense (row, col) lookup.
// A dense typed array rather than a Map because the pixel loop hits this
// hundreds of thousands of times and a string-keyed lookup per neighbour
// would be the entire cost of the render.
function buildNormalized(cells, nLat, nLng, field) {
  const norm = new Float32Array(nLat * nLng).fill(NaN);
  for (const cell of cells) {
    const raw = cell[field];
    if (raw == null) continue;
    norm[cell.row * nLng + cell.col] = normalizeValue(field, raw);
  }
  return norm;
}

function wrapCol(col, nLng) {
  return ((col % nLng) + nLng) % nLng;
}

function clamp(value, max) {
  return value < 0 ? 0 : value > max ? max : value;
}

// Opaque enough to read as a risk surface, sheer enough that the satellite
// imagery underneath stays legible. Used for the world snapshot; refinement
// tiles are drawn more sheer still (see RegionRefinement's TILE_OPACITY) —
// the whole point of zooming in is siting against the terrain, so the closer
// the view the more that terrain has to show through.
const DEFAULT_OPACITY = 0.55;

// A grid's cell size is `resolution_deg` on the world snapshot and `res` on
// a refinement tile; both spellings are read so one component draws both.
function gridRes(grid) {
  return grid.resolution_deg != null ? grid.resolution_deg : grid.res;
}

export default function GlobalFieldLayer({ grid, field, opacity = DEFAULT_OPACITY, zIndex }) {
  const map = useMap();
  const overlayRef = useRef(null);

  useEffect(() => {
    if (overlayRef.current) {
      map.removeLayer(overlayRef.current);
      overlayRef.current = null;
    }
    if (!grid || !grid.cells || grid.cells.length === 0) return undefined;

    const { cells, n_lat: nLat, n_lng: nLng, bounds } = grid;
    const res = gridRes(grid);
    if (!res || !nLat || !nLng) return undefined;

    // The lattice's own extent, derived from the cell count rather than
    // read from `bounds`. The world grid rounds its row count up (134° of
    // latitude at 2.5° is 53.6 rows, built as 54), so its cells actually
    // reach a degree past the southern bound the payload declares. Trusting
    // `bounds` there squeezes 135° of data into a 134° box and shifts every
    // row — small next to the Mercator error above, but the same class of
    // mistake, and free to get right.
    const latTop = bounds.lat_max;
    const latBottom = latTop - nLat * res;
    const lngLeft = bounds.lng_min;
    const lngRight = lngLeft + nLng * res;

    // Clamped to what Leaflet will actually project. Tiles in the top row
    // of the ladder nominally reach the pole, which has no Mercator y.
    const drawTop = clampLat(latTop);
    const drawBottom = clampLat(latBottom);
    if (drawTop - drawBottom < 1e-9) return undefined; // entirely off the projection

    const yTop = mercY(drawTop);
    const yBottom = mercY(drawBottom);
    const mercSpan = yTop - yBottom;

    // Vertical scale in Mercator is 1/cos(lat), so a cell is thinnest in
    // pixels at whichever end of this grid sits closest to the equator.
    // Size the canvas for CELL_PX rows *there* and every other row is
    // oversampled rather than aliased.
    const tightestLat = drawBottom > 0 ? drawBottom : drawTop < 0 ? drawTop : 0;
    const cellMerc = (res * DEG) / Math.cos(tightestLat * DEG);

    const width = Math.min(MAX_CANVAS_PX, Math.max(1, nLng * CELL_PX));
    const height = Math.min(
      MAX_CANVAS_PX,
      Math.max(1, Math.ceil((mercSpan / cellMerc) * CELL_PX)),
    );

    // Longitude only wraps on a grid that spans the whole world. A 5° tile
    // wrapping its columns would blend its eastern edge into its western
    // one, which is nonsense; the global grid genuinely does meet itself at
    // the antimeridian and should blend across the Bering Strait.
    const wraps = Math.abs(lngRight - lngLeft - 360) < 1e-6;

    const norm = buildNormalized(cells, nLat, nLng, field);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(width, height);

    for (let py = 0; py < height; py++) {
      // This row's latitude: a constant slice of Mercator y (which is what
      // Leaflet will stretch the image along), converted back to degrees.
      const lat = invMercY(yTop - ((py + 0.5) / height) * mercSpan);

      // Grid coordinates of that latitude, in units of cells, measured from
      // cell *centres* — hence the -0.5. A row landing exactly on a cell
      // centre gets an integer and that cell's value untouched.
      const gy = (latTop - lat) / res - 0.5;
      const row0 = Math.floor(gy);
      const fy = gy - row0;

      for (let px = 0; px < width; px++) {
        const gx = ((px + 0.5) / width) * nLng - 0.5;
        const col0 = Math.floor(gx);
        const fx = gx - col0;
        const idx = (py * width + px) * 4;

        let weighted = 0;
        let weightSum = 0;
        for (let dy = 0; dy <= 1; dy++) {
          // Sampling past the grid's own edge replicates the edge cell
          // rather than dropping it. This matters at *tile* borders: the
          // neighbouring data isn't missing there, it's just in the
          // adjacent tile, and letting the weight fall away would fade
          // every tile out at its own boundary and draw a dark seam
          // through the middle of a continuous risk field. Sea cells
          // *inside* the grid still drop out and still soften coastlines —
          // only out-of-range indices are clamped.
          //
          // The fully correct fix is a one-cell halo of data around each
          // tile, at ~44% more cells per tile and therefore per request;
          // clamping leaves a half-cell step between tiles instead, which
          // is far less visible than the seam and costs nothing.
          const row = clamp(row0 + dy, nLat - 1);
          const wy = dy ? fy : 1 - fy;
          for (let dx = 0; dx <= 1; dx++) {
            const rawCol = col0 + dx;
            const col = wraps ? wrapCol(rawCol, nLng) : clamp(rawCol, nLng - 1);
            const value = norm[row * nLng + col];
            if (Number.isNaN(value)) continue;
            const w = wy * (dx ? fx : 1 - fx);
            weighted += w * value;
            weightSum += w;
          }
        }

        if (weightSum <= 0) continue; // open ocean — leave fully transparent

        const t = weighted / weightSum;
        const { r, g, b } = colorAtT(field, t);
        image.data[idx] = r;
        image.data[idx + 1] = g;
        image.data[idx + 2] = b;
        // Two things multiply into alpha: the sum of present weights (1
        // well inland, tapering to 0 a cell out to sea — this is what
        // softens the coastline) and the field's own value ramp, for the
        // linear fields whose low end is noise.
        image.data[idx + 3] = Math.round(Math.min(1, weightSum) * alphaAtT(field, t) * 255);
      }
    }

    ctx.putImageData(image, 0, 0);

    const overlay = L.imageOverlay(
      canvas.toDataURL(),
      L.latLngBounds([drawBottom, lngLeft], [drawTop, lngRight]),
      { opacity, interactive: false, className: 'global-field', zIndex },
    );
    overlay.addTo(map);
    overlayRef.current = overlay;

    return () => {
      map.removeLayer(overlay);
    };
  }, [map, grid, field, opacity, zIndex]);

  return null;
}
