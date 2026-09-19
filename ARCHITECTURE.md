# Ridge Watch — Current State & Architecture

Status as of this document: **frontend prototype phase**, matching
`frontend_prototype_plan.md`, plus a working AI fire-risk layer (section
4.3). No LoRa radios or gateway yet — this is the map/database/
manual-entry layer + risk scoring those pieces will plug into later
without requiring frontend rework.

This file is for whoever picks the project up next. It describes what
exists today, how the pieces fit together, and where the seams are for
the work that hasn't happened yet.

---

## 1. What the app does today

- A satellite map showing one marker per sensor node, always at that
  node's **most recent** reading.
- A single-select **measurement layer**: Off, Temperature, Humidity,
  Pressure, or Gas/VOC. Only one is shown at a time, rendered as a
  continuous interpolated field (not per-node circles) so local anomalies
  — a hot pocket, a humidity dip — are visible against the surrounding
  baseline. Each field has its own fixed color scale and a live legend.
- Node markers are independently toggleable and colored by **freshness**
  (fresh / aging / stale) as a free node-health signal.
- A manual **add-record** form (click-to-place-pin or typed lat/lng) so
  the map can be populated and the UI exercised before real hardware
  exists, plus a **generate test data** button that random-walks five
  fixed test nodes.
- A **sidebar node list** — one row per node, click to fly the map there.
- A SQLite-backed REST API storing **every reading ever received**
  (full history), even though the UI currently only surfaces the latest
  reading per node.
- A second screen — **Global risk** — showing a world map of wildfire
  risk built from public satellite-derived weather/reanalysis data rather
  than from the nodes. This is the planning half of the product: it
  answers which regions are worth putting a network in, the question that
  comes *before* any node exists. Zooming into a region makes the backend
  compute a finer grid for it on demand. See sections 4.4 and 5.6.

## 2. What does not exist yet

Deliberately out of scope for this phase (see plan section 8):

- LoRa radios / gateway ingestion — the manual-entry form and the future
  gateway are meant to both just call `POST /api/readings`.
- True spatial interpolation (kriging) — see section 5.3 below for what's
  there instead.
- Historical playback / time-slider (the `readings` table already has the
  full history to support this; nothing in the UI reads it yet).
- Alerting (SMS/push).
- Node authentication / packet signing.

---

## 3. Tech stack

| Layer | Choice |
|---|---|
| Frontend | React 18 + Vite, `react-leaflet` v4 (Leaflet.js) |
| Basemap | Esri World Imagery tiles (free, no API key) |
| Backend | Node.js + Express |
| Database | SQLite via `better-sqlite3` (synchronous, file-based) |
| Interpolated field rendering | Hand-rolled IDW on `<canvas>` → `L.imageOverlay` (no plugin) |
| Global risk data | Open-Meteo (ECMWF/GFS forecast + ERA5 reanalysis), no API key; Natural Earth land mask offline via `world-atlas` |
| Fire-risk model | Trained offline in Python (scikit-learn, `backend/ml/train.py`); the backend just serves the trained model as JSON, inference runs client-side (`frontend/src/riskModel.js`) over the same IDW-interpolated field as the other heatmap layers — no ML runtime dependency anywhere |

No state-management library (Redux/Zustand/etc.) — all state lives in
`App.jsx` via `useState`/`useRef` and is passed down as props. At the
current size that's the right call; see section 7 if that stops being
true.

---

## 4. Backend

```
backend/
├── db/                 storage layer (see backend/db/README.md)
│   ├── index.js        SQLite connection + schema (created on boot)
│   ├── firebase.js     optional Firebase credential lookup
│   └── sync.js         optional Firestore mirror across computers
├── routes/readings.js  the 5 REST endpoints
├── routes/risk.js      serves the trained model (section 4.3)
├── routes/global.js    the global-risk screen's API (section 4.4)
├── global/             global risk: grid, fetching, index math, caching,
│                        on-demand regional refinement tiles
└── server.js           Express app entrypoint
```

### 4.1 Schema

Three tables, `backend/db/index.js` (the third, `sync_state`, is
bookkeeping for the optional Firestore mirror — see `backend/db/README.md`):

```sql
CREATE TABLE readings (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id        TEXT NOT NULL,
  timestamp      TEXT NOT NULL,        -- ISO 8601
  lat            REAL NOT NULL,
  lng            REAL NOT NULL,
  altitude       REAL,
  temperature    REAL,                 -- °C
  humidity       REAL,                 -- %RH
  pressure       REAL,                 -- hPa
  iaq            REAL,                 -- BME680/BSEC2 air quality index, 0-500, lower = cleaner
  battery_pct    REAL,
  source         TEXT DEFAULT 'manual' -- 'manual' | 'gateway'
);
CREATE INDEX idx_readings_node_ts ON readings (node_id, timestamp);

CREATE TABLE nodes (
  node_id      TEXT PRIMARY KEY,
  label        TEXT,
  installed_at TEXT
);
```

`readings` is append-only and is never overwritten — full history by
design. `nodes` is currently just upserted with `node_id` +
`installed_at` on first sight of a node (`routes/readings.js`, inside the
`POST /readings` handler); `label` is defined in the schema but nothing
writes or reads it yet. That's an open seam — see section 7.

The "latest reading per node" query (the one that drives the entire map)
lives in `routes/readings.js`:

```sql
SELECT r.*
FROM readings r
INNER JOIN (
  SELECT node_id, MAX(timestamp) AS max_ts
  FROM readings
  GROUP BY node_id
) latest
  ON r.node_id = latest.node_id AND r.timestamp = latest.max_ts
```

### 4.2 API contract

All under `/api`, JSON in/out, no auth, no pagination (fine at prototype
scale):

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/readings` | Insert one reading. `node_id`, `lat`, `lng` required; everything else optional. `timestamp` defaults to now; `source` defaults to `'manual'` (only `'manual'`/`'gateway'` accepted). |
| `GET` | `/readings` | Full history, filterable by `node_id`, `from`, `to`, `source` query params. |
| `GET` | `/readings/:node_id` | Full history for one node. |
| `GET` | `/nodes/latest` | One row per node (the query above). Accepts an optional `source` filter. **This is the only endpoint the frontend currently calls on a poll loop.** |
| `DELETE` | `/readings/:id` | Delete one record (for cleaning up bad test data). |

The frontend never talks to SQLite directly — everything goes through
`frontend/src/api.js`, a thin `fetch` wrapper matching this contract
1:1. If the contract changes, that's the one file to update on the
frontend side.

### 4.3 AI risk layer

```
backend/
├── ml/
│   ├── train.py          trains the model, writes risk/model.json
│   ├── data/              training dataset (checked in)
│   └── README.md          dataset source, feature mapping, why monotonic constraints
└── risk/
    └── model.json         trained model, checked in (no training at boot/request time)
```

The backend does **not** compute risk. `GET /api/risk/model` (`routes/risk.js`)
just hands the frontend the trained model definition (a JSON blob of
gradient-boosted decision trees, `backend/ml/train.py`'s output) once. All
inference — both the number shown in a marker's popup and the map's Fire
Risk heatmap layer — runs client-side. See section 5.5 for why, and
`frontend/src/riskModel.js` for the JS port of the tree-walking + sigmoid
logic that used to live in a now-removed `backend/risk/mlModel.js`.

**What predicts the score:** a gradient-boosted-tree model
(`HistGradientBoostingClassifier`) over exactly the four sensor
measurements the network already collects — temperature, humidity,
pressure, iaq — trained on a public IoT smoke-detection dataset
and range-normalized to bridge that dataset's sensor units to ours. No
external API calls (an earlier version fetched wind from Open-Meteo; that's
gone along with the fixed-weight heuristic it fed). See `backend/ml/README.md`
for the full training story, including why the model uses monotonic
constraints (an earlier unconstrained version scored an unambiguous "hot,
bone-dry, heavy smoke" reading as 0% risk because it had latched onto a
session-artifact confound in the training data's pressure column).

**Confidence** (`low`/`medium`/`high`, computed in `riskModel.js`) reflects
how many of the four inputs were actually present on the reading being
scored (vs. imputed) and how recent it is — not a statement about the
model's own uncertainty.

No server-side persistence: there's no `risk_assessments` table anymore.
Risk is derived on the fly from whatever `readings` already holds, the same
way the temperature/humidity/pressure/gas heatmaps already are — not a
separately stored fact.

### 4.4 Global risk API

Four endpoints under `/api/global`, served by `routes/global.js` over
`global/store.js`. None of them touch SQLite or the sensor network — this
half of the backend derives a worldwide risk surface from public weather
data so the network can be *planned*.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/global/risk` | The current snapshot: one entry per land cell with risk and its drivers. Returns **202** with `cells: null` while the first build is running. |
| `GET` | `/global/status` | Build state + progress fraction + snapshot age. The frontend's poll target during a build. |
| `GET` | `/global/classes` | The FFDI danger classes, straight from the definition the backend scored with. |
| `GET` | `/global/region` | One fine-resolution refinement tile (`res`, `row`, `col`). **202** while it builds, **503** with a reason if it can't be built right now. |
| `POST` | `/global/refresh` | Force a rebuild. Single-flight, so calling it repeatedly is harmless. |

The model — `risk = fire weather (McArthur FFDI) × fuel availability` —
and every data source, approximation and known limitation behind it are
documented in **`backend/global/README.md`**, which is the file to read
before changing any of the numbers.

**Regional refinement** (`global/regionTiles.js`) is the other half of this
endpoint group. The 2.5° world grid says which regions carry risk but
nothing about where inside one a node goes — at that resolution a whole
mountain range is a single flat colour. Rather than raise the global
resolution (1° would be ~14,000 cells and half an hour per refresh, nearly
all of it ground nobody is looking at), the map requests small tiles for its
own viewport once zoomed in, and the backend computes them on demand and
caches them. The resolution ladder, the two constraints that pin its zoom
thresholds, and why tiles fail fast instead of retrying patiently are all in
`backend/global/README.md`.

Three properties of the store worth knowing before touching it:

- **A build takes ~7 minutes**, because Open-Meteo's free tier passes
  roughly 500 locations per minute and there are ~2,330 land cells at
  2.5°. `global/openMeteo.js` paces itself with a token bucket rather
  than discovering the limit by getting 429'd. This is why the endpoint
  is asynchronous with a progress lifecycle instead of just fetching on
  request.
- **Snapshots persist to `global/cache/`** (gitignored) so a backend
  restart serves instantly instead of rebuilding the planet. TTL is 3
  hours; a stale snapshot is served immediately *and* triggers a
  background refresh, because a stale map with a "refreshing" badge beats
  a blank one for seven minutes.
- **The fuel climatology is a separate, checked-in, pre-built file**
  (`global/data/fuel-climatology-5.json`, built by `npm run build:fuel`).
  It's a year of ERA5 reanalysis per cell — an order of magnitude more
  expensive per location than the live query, and it describes climate,
  not weather. If it's missing, the endpoint still works but flags
  `fuel_model: 'unavailable'` and the UI warns loudly, because fire
  weather alone puts the Sahara at the top of the world risk list.

---

## 5. Frontend

```
frontend/src/
├── App.jsx                          top-level state + layout
├── api.js                           fetch wrappers for the backend endpoints
├── constants.js                     field defs, color scales, freshness logic
├── riskModel.js                     fire-risk model inference (see 5.5)
├── index.css                        design tokens + all component styles
└── components/
    ├── MapView.jsx                  MapContainer, tile layer, size-fix
    ├── NodeMarkersLayer.jsx         one <Marker> per node, colored by freshness
    ├── InterpolatedFieldLayer.jsx   the IDW heatmap, incl. the risk layer (see 5.3, 5.5)
    ├── MapClickCapture.jsx          click-to-place-pin while the form is open
    ├── NodeSidebar.jsx              node list + hosts <LayerControls>
    ├── LayerControls.jsx            layer selector + legend
    └── AddRecordModal.jsx           manual entry form
```

### 5.1 State ownership

Everything lives in `App.jsx`; components are presentational and take
callbacks. Current state:

| State | Purpose |
|---|---|
| `nodes` | Result of the last `GET /nodes/latest` poll (every 10s, `POLL_INTERVAL_MS`). |
| `loadError` | Shown as a banner in the top bar if the API is unreachable. |
| `selectedNodeId` | Drives sidebar row highlighting; set by clicking a row or a marker. |
| `sidebarCollapsed` | Sidebar collapse toggle. |
| `modalOpen`, `pickingLocation`, `pendingPin` | Add-record form + click-to-place-pin flow. |
| `activeLayer` | `'off'` or one of the `MEASUREMENT_FIELDS` keys — which heatmap (if any) is shown. |
| `showMarkers` | Independent toggle for the marker layer. |
| `riskModel` | The trained fire-risk model, fetched once from `GET /api/risk/model` (not polled — the model definition is static; see 5.5). |
| `view` | `'network'` or `'global'` — which screen is up. A plain switch, not a router: there's no URL, no deep-linking and no third screen on the horizon. |
| `mapRef` | Ref to the underlying Leaflet map instance (via `react-leaflet` v4's forwarded ref), used for `flyTo` and nothing else right now. |

Data flow is simple and one-directional: `App` polls the API →
`nodes` state → passed down to `MapView` and `NodeSidebar` as a prop.
Nothing below `App` fetches on its own. `riskModel` is the one exception —
fetched once, then used both by `App` (to compute each node's own risk for
marker popups) and passed down to `MapView` → `InterpolatedFieldLayer` (to
compute the map's risk heatmap).

### 5.2 Component notes

- **`MapView.jsx`** — also contains `MapSizeFix`, a small internal
  component that calls `map.invalidateSize()` on mount (next animation
  frame + a 250ms fallback) and on window resize. This exists because
  Leaflet measures its container the instant it's created, and in a
  flexbox layout the container often hasn't settled into its final size
  yet at that point — without this, the map can visually overlap sibling
  panels until something forces a re-measure. If you ever see the map
  misaligned with its box again, this is the first place to look.
- **`NodeMarkersLayer.jsx`** — icons are `L.divIcon` (styled via CSS
  classes `.node-pin*` in `index.css`), not image files — avoids
  bundling/patching Leaflet's default marker images. Freshness color
  comes from `STATUS_COLOR` in `constants.js`.
- **`LayerControls.jsx`** — lives inside the sidebar, not as a floating
  map control. (An earlier version used Leaflet's built-in
  `<LayersControl>` positioned top-right, which visually collided with
  the sidebar occupying the same corner — this was replaced with a
  single custom exclusive selector for exactly that reason.)
- **`AddRecordModal.jsx`** — entirely local `useState` for the form;
  submits via `api.addReading`, parent (`App`) re-fetches on success.

### 5.3 The interpolated field layer — how it actually works

`InterpolatedFieldLayer.jsx` is the piece most likely to need revisiting,
so it gets its own section.

**What it is:** inverse-distance-weighted (IDW) interpolation of the
active field across the bounding area of all nodes, rasterized once to an
off-screen `<canvas>`, then dropped on the map as a single
`L.imageOverlay` anchored to lat/lng bounds. For the `risk_score` layer
specifically, what gets interpolated is different — see section 5.5.

**Why IDW and not a plugin heatmap:** an earlier version used
`leaflet.heat` (per-node Gaussian blobs) and then a wide-bandwidth
Gaussian blend across the whole area. The latter looked like a single
averaged color everywhere — useless for spotting an anomaly, which is the
actual point of this layer for a wildfire network. IDW's defining property
is that weight falls off with distance², so **right at a node the field
equals that node's own reading**, and it only blends toward neighbors as
you move away. A hot node next to normal ones reads as a visible spot
instead of nudging a global average.

**The algorithm, per pixel:**
1. Convert the pixel's lat/lng and each node's lat/lng to a local flat-
   earth km distance (`KM_PER_DEG_LAT = 111`, longitude scaled by
   `cos(latitude)`).
2. If within `SNAP_DISTANCE_KM` (50m) of a node, just use that node's
   value directly (avoids a divide-by-near-zero blowing up the weight).
3. Otherwise, weight = `1 / distanceKm ** IDW_POWER` (`IDW_POWER = 2.4`),
   and the pixel's value is the weighted average of all node values.
4. That 0–1 value (from `normalizeValue`, against the field's fixed
   range in `constants.js`) maps to an RGB color via `colorAtT`.
5. Alpha is full-strength across the interior and only fades in the outer
   ~12% of the coverage box (`edgeFade`), so the layer doesn't end in a
   hard rectangular cutoff.

**Coverage area:** the bounding box of all node coordinates, padded by
60% of the span (with a floor for a single node / tight cluster) — so the
field visibly extends past the outermost sensors rather than stopping
exactly at them.

**Performance:** the raster is only 140×140 cells
(`GRID = 140`), computed once per `[nodes, field]` change via a `useEffect`
— not per animation frame. Leaflet reprojects the resulting image for
free on pan/zoom since the overlay is bounds-anchored, not pixel-anchored.
Fine for tens of nodes; would need a coarser grid or a spatial index (e.g.
only summing the k nearest nodes) if the network grows into the hundreds.

**Known limitation (intentional, see plan section 8):** this is still not
kriging — no modeling of spatial autocorrelation or estimate
uncertainty, just distance-based weighting. It's meant to be swapped for
server-rendered raster tiles later (item 1 in section 6 below) without
touching anything else in the component tree.

### 5.4 Color scales

Defined once in `constants.js` (`MEASUREMENT_FIELDS`), consumed by both
`InterpolatedFieldLayer` (`normalizeValue` + `colorAtT`) and
`LayerControls`'s legend (`cssGradient`) — one source of truth so the map
and the legend can never disagree:

| Field | Range | Scale |
|---|---|---|
| Temperature | 0–45 °C | blue → teal → yellow → red |
| Humidity | 0–100 %RH | white → mid blue → dark blue |
| Pressure | 970–1050 hPa | pale chartreuse → lavender → deep purple |
| Gas/VOC | 10,000–200,000 Ω | brown → gold → green (raw BME680 resistance: **higher Ω = cleaner air**, noted in the legend) |
| Fire Risk | 0–100 | green → amber → red |

Ranges are fixed, not computed from live data — this keeps the legend and
the map's coloring stable and comparable across time instead of
re-scaling every poll.

### 5.5 The Fire Risk layer — computed on the map, not per node

Fire risk is deliberately **not** "take a node's own reading, run it
through the model, done." A single node's own reading can only ever tell
you about that exact point — it can't show a dangerous pocket forming in
the space *between* a hot, dry node and a smoky one nearby, which is
exactly the kind of thing this network exists to catch early. So risk is
computed the same way every other heatmap layer already is: spatially,
across the interpolated field.

**How it works:** when `activeLayer === 'risk_score'`,
`InterpolatedFieldLayer` doesn't interpolate a single already-computed
number per node (the original approach — see the note in the component's
own header comment for why that was replaced). Instead, for every pixel in
the 140×140 raster it:

1. IDW-interpolates all **four** model input fields at once — temperature,
   humidity, pressure, iaq — reusing the exact same
   distance/weight math section 5.3 describes (one pass over the nodes per
   pixel now accumulates four weighted sums instead of one, since the
   weights only depend on distance, not on which field).
2. Runs the trained model (`riskModel.js`'s `predictFromNormalized`) on
   that pixel's blended four values.
3. Colors the pixel by the resulting 0–1 risk probability.

The practical effect: a hot/dry/smoky node still reads as a distinct red
spot (IDW still snaps to a node's own values within 50m, per 5.3), but the
risk *between* two nodes is now a genuine function of both of their
readings blending together, not a straight-line interpolation of two
already-final risk numbers. A worked example — node A hot/dry/smoky, node
B mild/humid/clean, ~2km apart — scores A at 67%, B at 2%, and the
25%/50%/75% points on the line between them at 41%/22%/2%: risk decays
with distance from A rather than jumping straight to B's number, which is
the "pocket" the interpolation is meant to reveal.

**Marker popups vs. the map layer:** `App.jsx`'s `nodesWithRisk` still
computes a risk number per node, for the popup/sidebar — but it's the
model run directly on that node's own latest reading
(`riskModel.js`'s `predictFireRisk`), not a lookup into the interpolated
field. The two agree exactly at a node's own coordinates (same reason IDW
snaps there in 5.3) but diverge away from it — the popup number is "risk
if you're standing exactly here," the map layer shows risk everywhere
else too. The popup's contributing-factors line says as much
(`NodeMarkersLayer.jsx`) and points at the map layer for the fuller
picture.

**Confidence** (`computeConfidence` in `riskModel.js`) is the same
low/medium/high logic described in section 4.3, just relocated — it scores
how many of the four fields were present on the reading being evaluated
and how fresh it is. It's only computed for the popup's own-node number;
the interpolated map layer doesn't have a single "reading" to score the
confidence of, since every pixel blends several.

### 5.6 The Global risk screen

The second screen (`components/global/`), reached from the top-bar switch.
It renders the backend's world grid (section 4.4), refined on demand
wherever the user zooms in.

**Why it owns its own data** instead of following the rest of the app's
"everything lives in `App.jsx`" rule (section 5.1): the snapshot is a
multi-megabyte fetch with a multi-minute build lifecycle and a progress
state machine of its own, and it must not be fetched at all unless the
user is on this screen. Hoisting that into `App.jsx` would park a second,
entirely unrelated polling machine next to the 10s `/nodes/latest` loop
with nothing shared between them. The one thing `App.jsx` owns is `view`.

**Why `GlobalFieldLayer` is not `InterpolatedFieldLayer`.** Both rasterize
a continuous field to a canvas and drop it on the map as one lat/lng-
anchored `L.imageOverlay`, and at a glance they look like the same
component with different inputs. The geometry is the opposite problem:

- The node map's samples are **scattered** sensors at arbitrary positions.
  That's what forces IDW — with no structure to exploit you have to weigh
  every node against every pixel.
- This screen's samples are **already a regular lattice**. Every pixel sits
  between exactly four known neighbours, so bilinear interpolation is both
  exact and O(1) per pixel. Running IDW over 2,330 cells per pixel to
  reach the same answer would be three orders of magnitude slower and no
  smoother.

The wrinkle plain bilinear doesn't handle is that the lattice is punched
full of holes — ~70% of the planet is sea and has no value at all.
Treating a missing neighbour as zero would draw a dark "no risk" halo
around every coastline, which is exactly where risk is often highest. So
the four weights are renormalized over whichever neighbours exist, and the
**sum of the present weights becomes the pixel's alpha**: coastlines fade
out over one cell instead of ending in a hard edge, and a pixel with no
land neighbours is fully transparent for free. Longitude wraps at the
antimeridian so the Bering Strait blends rather than cutting off.

One consequence of holes worth calling out: sampling past a grid's own edge
replicates the edge cell rather than letting the weight fall away. At a
coastline the missing neighbour really is missing and fading is right; at a
grid's outer edge the clamp avoids a dark rim. Sea cells *inside* a grid
still drop out, so coastlines still soften — only out-of-range indices
clamp.

**Rows are laid out in Mercator, not in latitude**, and this is the single
thing about this component most worth knowing. `L.ImageOverlay` places an
image by projecting only its two corners and stretching it linearly between
them, so the canvas is redistributed along the Mercator curve. A canvas
written one row per constant slice of *latitude* is therefore painted
somewhere other than where its data is — over the world grid's 78°N–57°S
extent, the row holding 30°N landed at 50°N, displacing every latitude by up
to ~2,250 km and putting the Mediterranean's values across Scandinavia. Each
output row is now a constant slice of Mercator y converted back to a
latitude, and that latitude picks the fractional grid row. Columns need no
such treatment — Mercator x is linear in longitude. The canvas is also sized
from the Mercator span rather than the row count, since the projection
stretches it towards the poles, and the drawn extent is derived from
`n_lat · res` rather than the declared `bounds` (the world grid rounds its
row count up, so its lattice runs a degree past the bound it advertises).

**Why the risk colours are banded** (`RISK_BANDS` in `constants.js`): the
0–100 scale is anchored to the FFDI danger classes, which are exponential.
On a linear ramp almost every land cell on Earth falls in the bottom fifth
of the scale and renders as the same near-black green — which reads as
"there is nothing here" and makes the map useless for finding candidate
areas. The distribution is the problem, not the data. Values are mapped
through band edges (2 / 5 / 12 / 24 / 50), each band taking an equal share
of the colour scale and interpolating linearly *within* the band so cells in
the same class still separate. Fire weather stays linear, because FFDI
regularly uses its whole range and its legend is a gradient bar that would
misstate a banded mapping.

**Regional refinement** (`RegionRefinement.jsx`) requests the tiles covering
the current viewport once zoomed past a threshold — or at the cell size the
sidebar has pinned, since zoom answers "what looks right at this scale" and
the reason to open this screen is often "how fine can this region actually
get". A pinned level the current view can't afford reports why and offers a
button that zooms in far enough for it.

Tiles of one level are **stitched into a single grid before being drawn**.
They all sit on the same global lattice (`span / res` is 10 for every
level), so re-indexing them is addition — and it matters because
rasterizing each tile alone leaves the interpolation with no neighbours at a
tile's edge, so adjacent tiles met with a half-cell step and the map was
ruled with seams: an artefact of how the data was *fetched*, drawn as though
it were terrain. Stitching gives the interpolator the real values across
those borders, costs no extra API budget, and collapses ~6 image overlays
per level into one. A tile not loaded yet simply leaves a hole, which
behaves exactly like the sea does.

Every level at or coarser than the active one stays drawn, coarsest first,
so zooming from one level to the next doesn't drop all refinement and snap
back to the 2.5° world grid for the fifteen seconds the finer tiles take to
arrive — but once the active level covers the viewport on its own the
coarser ones are dropped, because stacked surfaces at 0.7 opacity compound
into a tint that hides the terrain a siting decision is read against.

Three things are bounded rather than left to grow: only tiles covering the
viewport are drawn (each is a live overlay Leaflet re-projects on every
frame of every zoom, so drawing every tile ever loaded made zooming cost
proportional to how much of the world had been visited); the tile cache is
capped and evicts oldest-first; and tiles queued for a level or a place the
map has left are abandoned, since the backend builds one at a time out of a
shared rate-limit budget and a flick through four zoom levels would
otherwise queue two dozen tiles for ground nobody is looking at.

The cell inspector answers clicks from the finest grid *actually on screen*,
falling back to the world grid — reading from a finer tile than the map is
painting would answer a click with a number the colour under the cursor was
never derived from.

Two failure modes it handles explicitly, both learned the hard way:
`onStatusChange` is guarded by a signature comparison, because the parent
turns it into state and a dependency-free effect would loop forever; and a
tile that can't be built surfaces the reason in the sidebar rather than
spinning, since an invisible failure is indistinguishable from a slow tile.

**Floating panels must not intercept map events.** Everything this screen
overlays on the map — the progress panel, the refresh pill, the error
banner — sets `pointer-events: none`, because none of them carry controls.
This is not cosmetic: the centred progress panel previously sat exactly
where people scroll to zoom and silently swallowed every wheel and drag
aimed at the middle of the map. Since a stale snapshot triggers a
background refresh on load, and a rebuild takes ~7 minutes, the very first
thing a returning user saw was a map that appeared to be a static image.
Relatedly, an in-progress refresh over an *existing* snapshot now shows a
small corner pill rather than a centred panel: the map is fully usable
during a background refresh, so nothing should be parked over it. Any
panel that gains a button must re-enable `pointer-events` on that button.

**No `maxBounds` on this map**, despite clamping the pan to one copy of the
world being the obvious thing to reach for. Leaflet enforces max bounds by
clamping the *centre*, which silently cancels the sidebar-padding offset in
`FitToGrid` — the world ends up centred in the full container with dead
margins either side and half of it behind the panel. Free panning also
matches the node-network screen.

**The cell inspector** exists because a heatmap answers "where" but a
siting decision turns on "why": a red cell because it's 44°C and windy is
a different problem from a red cell because nothing has rained on it in
three months, and they imply different hardware. Every cell carries its
drivers from the backend so the panel can show the reasoning, not just the
number.

**Field definitions** live in `constants.js` as `GLOBAL_FIELDS`, kept as a
separate list from `MEASUREMENT_FIELDS` rather than appended to it —
these aren't things the nodes measure, and mixing them in would put them
in the node map's layer selector where they'd mean nothing. Both lists
share the same shape, so `colorAtT` / `normalizeValue` / `cssGradient`
serve both screens off one implementation; a dev-only check throws on a
key collision between the two lists, since a duplicate key would silently
resolve to the node-network field and mis-color a map.

---

## 6. Migration path (why the seams are where they are)

From the original plan, still accurate:

1. **Real gateway data**: ingestion should call the same
   `POST /api/readings` with `source: 'gateway'` (or write directly to
   the same table if ingestion and this API end up co-located) — no
   frontend changes needed. The map already only reads `/nodes/latest`,
   which is source-agnostic unless filtered.
2. **SQLite → Postgres/TimescaleDB/PostGIS**: the schema translates
   directly; only `backend/db/index.js` needs to change (every route file goes
   through the same `db.prepare(...)` calls, so a driver swap is
   contained there — though moving off `better-sqlite3`'s synchronous API
   to an async Postgres client means `routes/readings.js` handlers need
   to become `async` too).
3. **Real interpolation**: replace `InterpolatedFieldLayer`'s client-side
   canvas with an `<img>`/tile layer pointed at a server-rendered raster
   endpoint. The component's external contract (`nodes`, `field` in;
   nothing out) can likely stay the same shape.
4. **AI risk layer**: done (sections 4.3, 5.5) — `GET /api/risk/model`
   serves the trained model, and `risk_score` is a full
   `MEASUREMENT_FIELDS` heatmap layer computed over the interpolated
   field, exactly the additive shape this item originally predicted.

## 7. Open seams / things a future dev should know

- **`nodes.label`** exists in the schema and is upserted with `node_id` +
  `installed_at`, but nothing sets or reads `label` yet — the sidebar and
  markers show raw `node_id`. Wiring a human-friendly name through is a
  small, self-contained change (one form field + one column in the
  `nodes.latest` join, or a separate lookup).
- **No historical view**: `GET /readings/:node_id` and the `from`/`to`
  filters on `GET /readings` already exist and are unused by the UI —
  the natural next feature (a per-node trend chart, or the time-slider
  mentioned in the plan) has its backend half done.
- **Polling, not push**: the 10s interval in `App.jsx` is simple but
  means up to a 10s lag and a periodic full-array re-fetch. If node count
  or update frequency grows, consider SSE/WebSockets from the gateway
  ingestion path instead of polling `/nodes/latest`.
- **No tests**: nothing in either package has automated tests yet. The
  IDW math in `InterpolatedFieldLayer.jsx` is the highest-value thing to
  cover first — it's pure functions wrapped in a `useEffect`, easy to
  extract and unit test in isolation.
- **Global risk no longer recommends node spacing.** An earlier version
  derived tiers, hexagonal packing and hardware counts from risk; it was
  removed when the screen was refocused on risk alone. The map shows where
  risk is, and siting is a judgement made against it rather than a number
  computed from it.
- **Global risk has no ignition-source or fire-history term**, and its
  fuel proxy is mean annual rainfall rather than a real land-cover
  product. `backend/global/README.md` has the full limitations list;
  NASA FIRMS active-fire detections are the highest-value addition (they
  fix fire history *and* give a validation overlay), and the only reason
  they aren't wired in is that they need a free `MAP_KEY`.
- **The global screen narrows down a region; it doesn't site a node.**
  Even fully refined its cells are 0.0625° (~7km), and the terrain that
  dominates local fire behaviour is averaged away. The sidebar states the
  current cell size for exactly this reason — don't let it imply
  node-level precision.
- **State is prop-drilled through `App.jsx`**: fine today (7 pieces of
  state, 3 consuming components). If more layers/panels get added, this
  is the natural point to introduce context or a small store rather than
  threading more props through `MapView`/`NodeSidebar`.

## 8. Running it locally

See `README.md` for step-by-step setup. Short version: `npm install &&
npm run dev` in `backend/`, same in `frontend/`; Vite proxies `/api/*` to
the backend so there's no CORS config needed in development.
