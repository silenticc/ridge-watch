# Global wildfire risk — data sources and model

This directory answers a different question from the rest of the backend.
`routes/readings.js` serves what the sensor network *measured*. This serves
where the sensor network *should be*, worldwide, before a single node is in
the ground — which means it can't use node data at all, by definition.

```
global/
├── landGrid.js          the world lattice, land-masked (Natural Earth, offline)
├── openMeteo.js         chunked, rate-paced bulk fetching
├── fireRisk.js          the index math (pure functions)
├── fuelClimatology.js   loads the pre-built climate normals
├── regionTiles.js       on-demand fine-resolution tiles for a viewport
├── store.js             snapshot building, caching, single-flight refresh
├── scripts/
│   └── buildFuelClimatology.js   one-off builder (`npm run build:fuel`)
├── data/                checked in — the fuel climatology
└── cache/               gitignored — land grid + the current snapshot
```

## Where the data comes from

Everything comes from [Open-Meteo](https://open-meteo.com), which is the
only global gridded weather API that needs no account, no API key and no
tiling pipeline, *and* accepts many coordinates per request. Under the hood
it serves ECMWF/GFS forecast fields and ERA5 reanalysis. Both assimilate
satellite observations — this is satellite-derived data, already gridded
and quality-controlled, rather than raw swaths we'd have to process.

| Input | Source | Refresh |
|---|---|---|
| Temperature, humidity, 10m wind, near-surface soil moisture | Open-Meteo forecast API, `current` | every 3h (TTL) |
| 30-day antecedent rainfall | Open-Meteo forecast API, `past_days=31` | every 3h |
| Mean annual rainfall + mean annual temperature | Open-Meteo **archive** API (ERA5), 1 year | manual, ~yearly |
| Land/sea mask | Natural Earth 110m via the `world-atlas` npm package | never (offline) |

**Rate limits are the binding constraint.** Measured against the live free
tier with these exact parameters, roughly 500 locations per minute get
through, and Open-Meteo charges by data volume — a year of daily archive
data costs ~12x what a 32-day forecast query does per location. So
`openMeteo.js` paces itself with a token bucket in units of "location-days"
rather than requests, and both callers declare their per-location cost. A
full snapshot takes ~7 minutes and is then cached for 3 hours; the fuel
climatology takes ~3.5 minutes and is cached forever (checked in).

Two consequences worth knowing:

- The token bucket is per *process*. Running `npm run build:fuel` while the
  server is servicing a refresh means two independent buckets and probably
  a 429 (which is retried, not fatal — it just wastes a minute).
- The climatology is read once per process, so rebuilding it while the
  server is up won't take effect until the server restarts.
- The first request to `/api/global/risk` on a machine with no cached
  snapshot returns `202` and kicks off a background build. The frontend
  polls `/api/global/status` and renders a real progress bar; it does not
  block on a 7-minute request.

## The model

```
risk = fire weather × fuel availability
```

Both terms are necessary and neither is sufficient. The Sahara is the proof:
it maxes out every fire-weather variable there is — 44°C, 7% humidity, 30
km/h wind, no rain in months — and essentially never has a landscape fire,
because there is nothing to burn. A model built on weather alone paints the
Sahara as the most dangerous place on Earth and is *worse than useless* for
deciding where to spend money on hardware. (This is not hypothetical: the
first snapshot built here, before the fuel climatology existed, put the ten
highest-risk cells on the planet in the Sahara and the Arabian peninsula.)

### Fire weather — McArthur FFDI

```
FFDI = 2.0 · exp(−0.450 + 0.987·ln(DF) − 0.0345·RH + 0.0338·T + 0.0234·V)
```

The operational index behind Australian fire-danger ratings. Chosen over the
Canadian FWI system because FWI's moisture codes are *stateful*: they carry
forward day to day and need a long spin-up run per cell, which is a batch
pipeline, not something a screen can compute from one API call. FFDI is a
closed-form function of today's conditions plus a drought factor — exactly
the shape of data we can fetch.

The drought factor `DF` (1–10) is the one approximation. Textbook DF derives
from the Keetch–Byram Drought Index, another stateful daily accumulator.
Substituted here with the two things KBDI is a proxy *for* and that we can
observe directly: near-surface soil moisture now, and rainfall over the last
30 days. Documented as an approximation, not as KBDI-derived DF.

### Fuel availability

The rigorous input is a satellite land-cover/biomass product (MODIS MCD12Q1,
Copernicus land cover) — all of which need account registration and a tiling
pipeline. The first-order proxy used instead is long-term mean annual
precipitation, because in every water-limited biome (which is where
essentially all wildfire risk lives) net primary productivity tracks rainfall
almost linearly until it saturates. Zero below 150mm/yr, full by 650mm/yr, a
gentle taper in very wet forest, and multiplied down to zero below −8°C mean
annual temperature so tundra and ice margins don't read as fuel-bearing.

**This is the weakest link in the model and the first thing to replace.** It
cannot distinguish grassland from closed forest, it has no idea about
irrigation or urban land, and it treats a recently-burned scar as unchanged.

Two mechanical notes on the lookup:

- The coarse lattice samples one point every ~550km, so **narrow landmasses
  fall between the samples** — New Zealand has no land at any 5° cell centre
  at all. The builder works around this by deriving its cells from the
  working grid instead: a coarse cell counts as land if *any* of it is, and
  it's queried at a land point inside it. The climatology file checked into
  `data/` predates that fix (585 cells rather than 757), so a handful of
  island cells resolve to nothing; rerun `npm run build:fuel` for full
  coverage.
- A cell the climatology can't resolve scores with a neutral fuel of 0.5,
  *not* 1.0, and shows `n/a` in the inspector. Assuming maximum fuel there
  would shoot those cells to the top of the risk map on weather alone while
  every neighbouring cell is fuel-limited. This is distinct from the case
  where no climatology exists at all, where the term drops out entirely and
  the whole map is labelled fire-weather-only — see `wildfireRisk`.

## Regional refinement

The world snapshot is a 2.5° lattice — cells ~275km across at the equator.
That's the right resolution for "which parts of the world have wildfire
risk", and it's the only resolution a whole-planet sweep can afford: 2,330
land cells already takes seven minutes. But it answers nothing about where
*inside* a region a node should go. At 2.5° an entire mountain range is one
flat colour, so zooming in reveals nothing the zoomed-out view didn't
already show.

Raising the global resolution isn't the answer either — 1° would be ~14,000
cells and half an hour per refresh, nearly all of it spent on ground nobody
is looking at. So detail is computed **where someone is looking**. Past a
zoom threshold the map requests the tiles covering its viewport, each ~100
land cells and ~15 seconds of API budget, arriving progressively and cached
on disk afterwards so panning back is free.

| Level | Cell size | Tile span | Active from zoom |
|---|---|---|---|
| world snapshot | 2.5° (~278 km) | — | always |
| coarse tiles | 1° (~111 km) | 10° | 6 |
| medium tiles | 0.5° (~56 km) | 5° | 7 |
| fine tiles | 0.25° (~28 km) | 2.5° | 8 |
| finer tiles | 0.125° (~14 km) | 1.25° | 9 |
| finest tiles | 0.0625° (~7 km) | 0.625° | 10 |

The zoom threshold is a default, not a rule: the sidebar can pin a level
directly, because zoom answers "what looks right at this scale" while the
question that brings someone to this screen is often "how fine can this
region actually be computed". A pinned level a view can't afford says so
and offers to zoom in far enough for it.

The ladder runs past 0.25° because the old stopping point was set by the
coarsest thing in the pipeline rather than by the data. Open-Meteo
downscales temperature to each requested coordinate against a 90m elevation
model, so two points 7km apart on opposite sides of a ridge return
genuinely different values rather than the same model cell read twice —
which is exactly the terrain signal a siting decision turns on. Measured
over the pre-Alps, a 0.0625° tile returns 61 distinct temperatures across
its 100 cells, spanning 17.1–29.6 °C. Humidity and wind get no such
treatment and are interpolated below their model resolution, so the finest
levels sharpen the temperature term of FFDI more than the wind term. Going
finer is free in budget *per tile* — every level is 10×10 cells by
construction — it is only the number of tiles a region takes that grows,
which the client's per-view cap already bounds.

The thresholds are pinned by two constraints pulling against each other,
and getting them wrong makes a level useless rather than merely suboptimal:

1. A level should activate once the level above it has gone visually chunky.
   A cell of `res` degrees is `res · 256 · 2^zoom / 360` pixels wide, so each
   level takes over where the previous one's cells reach ~90px and its own
   are ~45px.
2. A viewport must not need more tiles than the per-view cap (12). The
   visible span is roughly `1617 / 2^zoom` degrees, so halving the tile span
   alongside the resolution keeps the count flat at ~6 tiles per view.

An earlier ladder started 0.5°/5° tiles at zoom 5, which satisfies (1) and
badly violates (2): a zoom-5 viewport spans ~50°, needing ~80 tiles, so the
level refused to load at every zoom where it was selected and silently never
rendered.

Tiles fail fast (2 attempts) rather than using the patient retry the
background builds use. Eleven minutes of silent retrying behind a spinner is
indistinguishable from a hang, and it holds the single build slot the whole
time. A failed tile is remembered for 90 seconds, reported to the client as
503, and surfaced in the sidebar — the coarse surface underneath is
unaffected.

## Known limitations

- **Resolution.** The world grid's 2.5° cells are ~275km on a side; the
  finest refinement is 0.25°, ~28km. Even refined, this averages away the
  terrain (aspect, slope, canyon wind) that dominates local fire behaviour.
  It narrows down a region; it does not site an individual node.
- **Fuel proxy.** See above.
- **No ignition source term.** Lightning density and human ignition pressure
  (roads, powerlines, WUI) are major drivers of where fires actually start,
  and none of them are in this model.
- **No fire history.** A cell that burned last month has no fuel left; this
  model doesn't know. NASA FIRMS (VIIRS/MODIS active-fire detections) would
  fix both this and give a validation overlay, but it needs a free `MAP_KEY`,
  which is why it isn't wired in.
- **Snapshot, not forecast.** Everything is "conditions right now", refreshed
  every 3 hours. There's no seasonality view — a January snapshot puts the
  risk in Australia and a July one puts it in the Mediterranean, and the
  siting decision arguably wants the *annual maximum* of both.
- **A stale snapshot refreshes in the background on load.** The TTL is 3
  hours and a rebuild takes ~7 minutes, so the first visit of the day shows
  the previous snapshot with a "refreshing" pill while the new one builds.
  That's intended — a stale map beats a blank one — but it does mean the
  numbers on screen can be hours old, which the sidebar states.
- **Tile seams — fixed.** Each refinement tile used to be interpolated
  independently, so adjacent tiles met with a half-cell step and the map was
  ruled with visible seams. The client now stitches every loaded tile of a
  level into one grid before rasterizing it (they share a global lattice, so
  it is pure re-indexing), which gives the interpolation the real
  neighbouring values across those borders. This removes the seams outright
  rather than hiding them, and needs no halo of extra cells per request.
- **No node-spacing recommendation.** An earlier version derived one from
  risk — tiers, hexagonal packing, hardware counts. It was removed when the
  screen was refocused on risk alone: the map shows where risk is, and siting
  is a judgement made against it rather than a number computed from it.
