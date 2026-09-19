# Global Risk screen — status

Status of the **Global risk** screen as of 2026-08-26. This is a
point-in-time record of what works, what's been verified against live data,
and what's still open. For how the thing is built, read
`backend/global/README.md` (data sources, model, limitations) and
`ARCHITECTURE.md` §4.4 and §5.6 (API and component design).

---

## 1. What the screen is

A world map of wildfire risk built from public satellite-derived weather and
reanalysis data — **not** from the sensor network. It exists to answer the
question that comes before any node is installed: which regions carry
wildfire risk, and whereabouts inside one is worth instrumenting.

It is reached from the **Sensor network / Global risk** tabs in the top bar
and shares nothing with the node screen except that top bar.

**Three layers:** Wildfire risk (the combined index), Fire weather (McArthur
FFDI from current conditions alone), Fuel availability (is there anything
here to burn).

The model is `risk = fire weather × fuel availability`. Both terms are
necessary: the Sahara maxes out every fire-weather variable and essentially
never has a landscape fire, so a weather-only map is worse than useless for
deciding where to spend money. This is not hypothetical — the first snapshot
built here, before the fuel climatology existed, put the ten highest-risk
cells on the planet in the Sahara and the Arabian peninsula.

---

## 2. Current state: working

| Area | State |
|---|---|
| World risk surface | Working — 2.5° lattice, 2,330 land cells |
| Map registration | Working — surface is drawn in Mercator, so it sits on its own data (see §5) |
| Regional refinement | Working — 1° / 0.5° / 0.25° / 0.125° / 0.0625° tiles, computed on demand |
| Resolution control | Working — Auto (zoom-driven) or a pinned cell size, with a zoom-to-afford button |
| Zoom & pan | Working — free, to the basemap's own limit, like the node screen |
| Banded colour scale | Working |
| Cell inspector | Working — reads from the finest grid *drawn* at the click, so it can't disagree with the colour |
| Fuel climatology | Working, with a coverage gap (see §4) |
| Rate-limit pacing | Working — token bucket, measured against the live API |
| Failure reporting | Working — tile failures surface in the sidebar with a reason |

### API

Five endpoints under `/api/global`, served by `backend/routes/global.js`:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/global/risk` | Current world snapshot. **202** with `cells: null` while the first build runs. |
| `GET` | `/global/status` | Build state, progress fraction, snapshot age. Poll target during a build. |
| `GET` | `/global/classes` | FFDI danger classes, from the definition the backend scored with. |
| `GET` | `/global/region` | One refinement tile (`res`, `row`, `col`). **202** building, **503** if it can't be built now. |
| `POST` | `/global/refresh` | Force a rebuild. Single-flight, safe to call repeatedly. |

### Refinement ladder

| Level | Cell size | Tile span | Active from zoom |
|---|---|---|---|
| world snapshot | 2.5° (~278 km) | — | always |
| coarse tiles | 1° (~111 km) | 10° | 6 |
| medium tiles | 0.5° (~56 km) | 5° | 7 |
| fine tiles | 0.25° (~28 km) | 2.5° | 8 |
| finer tiles | 0.125° (~14 km) | 1.25° | 9 |
| finest tiles | 0.0625° (~7 km) | 0.625° | 10 |

Each tile is 10×10 cells (~100 land cells, ~15s of API budget) at *every*
level, so going finer costs no more per tile — only the number of tiles a
region takes grows. A viewport needs ~6 tiles at any level; more than 12 and
refinement declines, says why, and offers a button that zooms in far enough
to afford it. Tiles cache to disk, so returning to a refined area is
instant.

The zoom column is the **Auto** default. The sidebar's cell-size picker can
pin any level instead, in both directions: pinning 1° over a continent stops
the map spending budget refining ground you only wanted the broad shape of,
and pinning 0.0625° says go as fine as this data goes here.

### Key constants

- World snapshot TTL: **3 hours**; tile TTL: **3 hours**
- Full world build: **~7 minutes** (measured)
- Rate-limit budget: **420 units/minute** (measured ceiling ~500 locations/min)
- Concurrent tile builds: **1**; tile retry attempts: **2**; failure cooldown: **90s**

---

## 3. Verified

Everything below was exercised against the live Open-Meteo API and a real
browser, not reasoned about:

- **World snapshot, end to end.** 2,330 land cells fetched and scored in
  421s. With the fuel term active the highest-risk cells came back as
  Anatolia, the Atlas, and the southern-African burning season — which is
  where late-August fires actually are.
- **Regional refinement, end to end.** Eight real 0.5° tiles over the
  western Alps and Provence, 38 distinct temperature/humidity/wind readings
  across 38 cells, with a believable altitude gradient (28 °C at 5.25°E
  falling to 18.9 °C over the mountains, humidity and soil moisture rising
  to match).
- **Fuel climatology build.** 585 cells of ERA5 annual precipitation and
  mean temperature, 213s.
- **Rate limiting.** The ~500-locations-per-minute ceiling and the
  order-of-magnitude higher cost of archive queries are both measured, not
  estimated. The 429 handling, the fail-fast tile path, the 503 response
  and the sidebar message were all observed firing.
- **Fine refinement, end to end.** A real 0.125° tile over Provence returned
  **59 distinct temperatures across its 100 cells** spanning 15.0–30.8 °C,
  and a 0.0625° tile over the same pre-Alps returned **61 distinct
  temperatures** spanning 17.1–29.6 °C. At ~7 km cells that is Open-Meteo's
  90m-DEM temperature downscaling resolving individual valleys, not the
  model grid resampled.
- **Map registration.** Measured against the land mask in a real browser, by
  sampling the composited overlay at the screen position Leaflet places each
  of the snapshot's 2.5° cell centres: **2330/2330 land cells painted,
  4326/4326 open-sea cells (those with no land neighbour) transparent.**
  Every cell centre now lands within 3e-14° of its own data; the previous
  code was off by up to 20.9° (~2,317 km). See §5.
- **Colour agrees with the number.** Clicking at 44.06°N 5.56°E on a 0.125°
  surface, the inspector reported risk 4 and the pixel Leaflet was painting
  under the cursor read rgb(111, 151, 77) against rgb(107, 149, 77) for that
  value on the banded scale — the 2/255 residual is the bilinear blend from
  clicking 0.005° off the cell centre.
- **UI.** Driven in a headless browser with no page errors and no failed API
  requests: layer switching, cell inspection, refinement status, zoom, pan,
  the cell-size picker in both directions, and the zoom-to-afford button.
  Six mouse notches now take the map from the fitted world view to zoom 6.5
  (**0.75 zoom levels per notch**, against 0.2 before).
- **Overlay count stays bounded.** After flying between continents and
  across five refinement levels, the map holds 2–3 image overlays (world
  grid plus the stitched surfaces on screen) rather than one per tile ever
  loaded.
- **The sensor-network screen is unaffected** and still works — 5 nodes, 5
  markers, no API errors, and switching back and forth between screens
  leaves both intact.

---

## 4. Open issues

### 4.1 The checked-in fuel climatology has a coverage gap

`backend/global/data/fuel-climatology-5.json` holds **585 cells** and
predates a fix for narrow landmasses. The 5° lattice samples one point every
~550 km, so New Zealand has no land at any cell centre at all. The builder
now derives its cells from the working grid instead — a coarse cell counts
as land if *any* of it is, and it's queried at a land point inside it —
which yields **757 cells** and covers NZ.

That rebuild was attempted and failed: it exhausted the day's Open-Meteo
account budget and stopped at 0%.

- **Impact:** 5 land cells (all New Zealand) resolve to no fuel data.
- **Mitigation in place:** an unresolved cell scores at a neutral fuel of
  0.5 rather than the implicit 1.0 it used to get, so it can't leap to the
  top of the risk map on weather alone. The inspector shows `n/a`.
- **Fix:** run `npm run build:fuel` in `backend/` when the budget resets.

Confirmed still present: the current on-disk snapshot (built 2026-08-26
10:33) carries exactly 5 cells with no fuel value.

### 4.2 Rate limits can block builds outright

Pacing keeps requests inside the *minutely* limit, but the free tier also has
hourly and daily ceilings and nothing in this code can conjure more budget.
A build that fails immediately at 0% with a rate-limit error has hit one of
those. There is **no partial resume** — a failed build starts over.

## 5. Recently fixed

### This round

- **The risk surface was painted up to ~2,317 km from its own data.**
  `L.ImageOverlay` places an image by projecting only its two corners and
  stretching it linearly between them, so the canvas is redistributed along
  the *Mercator* curve — but it was written one row per constant slice of
  *latitude*. Over the world grid's 78°N–57°S extent the row holding 30°N
  landed at 50°N: the Mediterranean's values were painted across Scandinavia,
  and every land cell's colour belonged to somewhere else. This is why the
  colours never matched what the inspector said about the cell under the
  click — the inspector was right and the map was wrong. Rows are now laid
  out in Mercator, and the canvas is sized from the Mercator span since the
  projection stretches it towards the poles.
- **The drawn extent didn't match the lattice.** The world grid rounds its
  row count up — 134° of latitude at 2.5° is 53.6 rows, built as 54 — so its
  cells run a degree past the southern bound the payload declares. The
  overlay is now anchored to `n_lat · res` rather than to `bounds`, which
  removes a further ~0.4-cell shift that grew towards the south.
- **Zooming took forty trackpad ticks to cross the screen's range.** Leaflet
  maps a wheel burst through a sigmoid that is deliberately flat near zero,
  which is where the small deltas a trackpad emits land; at the stock
  60px/level with 0.1 snap, one tick moved 0.2 zoom levels. Now 20px/level
  with 0.25 snap — 0.75 levels per notch, measured. A zoom control was added
  too: this screen is a deliberate journey from the whole planet to a
  hillside and the wheel was the only way to make it.
- **Zooming got slower the more of the world you had looked at.** Every tile
  ever fetched stayed on the map as a live `L.ImageOverlay`, each one
  re-projected by Leaflet on every frame of every zoom. Only tiles covering
  the viewport are drawn now, the tile cache is capped, and same-level tiles
  are stitched into one overlay — 2–3 overlays total instead of unbounded.
- **The map was ruled with tile seams.** Each tile was interpolated
  independently, so the interpolation had no neighbours at a tile's edge and
  adjacent tiles met with a half-cell step — an artefact of how the data was
  *fetched*, drawn as though it were terrain. Tiles of a level share a global
  lattice, so they are now stitched into one grid before rasterizing, which
  gives the interpolation the real values across those borders. No extra API
  budget, and no halo of extra cells per request.
- **The inspector could answer a click from data the map wasn't painting.**
  It read from the finest tile *loaded*, which after a zoom out could be finer
  than the surface on screen. It now reads from the finest grid actually
  drawn.
- **You couldn't ask for a cell size.** Refinement was driven by zoom alone,
  so the sidebar could tell you it was showing 2.5° cells and give you no
  lever except guessing at zoom levels. There is now a cell-size picker
  (Auto plus every level), which pins the resolution in both directions, and
  a level the current view can't afford says why and offers to zoom in far
  enough for it.
- **The ladder stopped at 0.25° for no reason in the data.** Extended to
  0.125° and 0.0625° (~7 km) — see §2 for why that is real signal rather
  than resampling.
- **Tiles were chased for ground nobody was looking at.** A flick through
  four zoom levels queued two dozen tiles, each holding the single build slot
  for ~15s out of a shared rate-limit budget. Tiles queued for a level or a
  place the map has left are now abandoned.
- **`better-sqlite3` crashed the backend on Node 24.** The prebuilt 11.10
  binary faulted during garbage collection (`RemoveEnvironmentCleanupHook`
  … `Assertion failed: (env) != nullptr` in `Statement::~Statement()`),
  taking the whole process down including the global routes — which is what
  turned refinement requests into 500s mid-session. Rebuilding 11.10 from
  source against Node 24's headers did *not* fix it; the fault is in the
  destructor itself. Upgraded to **12.11.1**, after which a full browser
  session across both screens produced zero crashes.

### Earlier

- **The map could not be zoomed or panned.** The progress panel floated over
  the centre of the map without `pointer-events: none` and swallowed every
  wheel and drag aimed there. Because a stale snapshot triggers a background
  refresh on load, and a rebuild takes ~7 minutes, a returning user met a map
  that behaved like a static image. All non-interactive floating panels now
  set `pointer-events: none`, and a refresh over existing data shows a small
  corner pill instead of a centred panel.
- **The 0.5° refinement level never loaded.** Its zoom threshold was set from
  cell-size reasoning alone; at that zoom a viewport needed ~80 tiles, over
  the cap, so the level silently declined at every zoom where it was
  selected. The ladder is now pinned by both constraints at once.
- **Dark seams between refinement tiles.** Each tile faded to transparent at
  its own edge because the neighbouring data sits in the adjacent tile.
  Sampling past a grid edge now replicates the edge cell; sea cells *inside*
  a grid still drop out, so coastlines still soften.
- **`maxBounds` broke the initial framing.** Leaflet enforces max bounds by
  clamping the centre, which cancelled the sidebar-padding offset and left
  the world centred in the full container with half of it behind the panel.
  Removed — free panning also matches the node screen.
- **Almost the whole map read as "nothing".** The 0–100 scale is anchored to
  the exponential FFDI danger classes, so on a linear ramp nearly every land
  cell fell in the bottom fifth and rendered as the same near-black green.
  Values now map through band edges (2 / 5 / 12 / 24 / 50), each band taking
  an equal share of the colour scale.
- **Node spacing removed.** An earlier version derived spacing tiers,
  hexagonal packing and hardware counts from risk. The screen is now risk
  only; siting is a judgement made against the map rather than a number
  computed from it.

---

## 6. Known limitations (by design, not bugs)

- **Resolution.** Even fully refined, cells are 0.0625° (~7 km). Temperature
  is downscaled to each coordinate against a 90m elevation model and does
  carry real terrain signal at that size, but humidity and wind are
  interpolated below their model resolution, and aspect, slope and canyon
  wind are still averaged away. This narrows down a region; it does not site
  an individual node. The sidebar always states the current cell size, in
  degrees and in km, for this reason.
- **Fuel proxy.** Long-term mean annual rainfall stands in for a satellite
  land-cover/biomass product. It cannot distinguish grassland from closed
  forest, knows nothing about irrigation or urban land, and treats a
  recently-burned scar as unchanged. This is the weakest link in the model
  and the first thing to replace.
- **Drought factor.** Approximated from soil moisture and 30-day rainfall
  rather than derived from KBDI, which is a stateful daily accumulator.
- **No ignition-source term.** Lightning density and human ignition pressure
  (roads, powerlines, WUI) are major drivers of where fires start and none
  are modelled.
- **No fire history.** A cell that burned last month has no fuel left; the
  model doesn't know. NASA FIRMS active-fire detections would fix this and
  give a validation overlay — the only reason it isn't wired in is that it
  needs a free `MAP_KEY`.
- **Snapshot, not forecast.** Everything is "conditions right now". There is
  no seasonality view, though a siting decision arguably wants the annual
  maximum: a January snapshot puts the risk in Australia and a July one in
  the Mediterranean.
- **Partly-loaded regions fade between resolutions.** A tile that hasn't
  arrived leaves a hole in the stitched surface, and a hole behaves like the
  sea: the interpolation weights fall away over one cell and the coarser
  surface shows through. That is a soft edge rather than a hard one, but it
  does mean a region mid-load reads as a blend of two cell sizes.

---

## 7. Suggested next steps

1. Re-run `npm run build:fuel` when the API budget resets, for full
   climatology coverage (§4.1) — the last thing on this screen known to be
   wrong rather than merely limited.
2. Consider NASA FIRMS as a validation overlay — the highest-value addition,
   and it fixes the missing fire-history term at the same time. It needs a
   free `MAP_KEY`.
3. If the finest levels see real use, consider raising the per-view tile cap
   for them specifically: at 0.0625° a tile is the same ~100 cells as at 1°,
   so the cap costs the same budget while covering 256x less ground.
