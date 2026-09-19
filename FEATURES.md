# Ridge Watch — Feature Guide

This document describes **what the app does and how it works**, from a
user/feature perspective, based on a full read of the current code (not the
original plan docs — see the note at the bottom on where those have drifted).
For implementation-level detail and the reasoning behind specific design
choices, see `ARCHITECTURE.md`, `backend/global/README.md`, and
`backend/ml/README.md`, which this document intentionally doesn't duplicate.

Ridge Watch is a wildfire-monitoring web app with two screens:

1. **Sensor network** — a live map of physical sensor nodes (temperature,
   humidity, pressure, air quality) with an AI fire-risk overlay and
   historical playback.
2. **Global risk** — a world map of wildfire risk derived from public
   weather/climate data, used to decide *where* a sensor network should be
   deployed in the first place.

The two screens share only the top bar. They have different data sources,
different maps, and answer different questions.

---

## 1. Sensor network screen

### 1.1 The map

A satellite basemap (Esri World Imagery) centered by default on the
Northern California foothills, with free pan/zoom. Each sensor node appears
as a colored pin at its most recent known location.

- **Pin color = data freshness**, not a measurement: green ("fresh") if the
  node reported within the last hour, amber ("aging") within the last day,
  red ("stale") beyond that. This is a simple node-health signal — is this
  sensor still alive? — independent of whatever it's reading.
- **Clicking a pin** opens a popup with that node's latest temperature,
  humidity, pressure, air-quality index, and battery percentage, plus (if
  the risk model has loaded) a fire-risk score and confidence for that
  node's own reading.
- Fresh nodes get a small pulsing animation on their pin.

### 1.2 Measurement layers (the heatmap)

A single-select control in the sidebar lets you turn on one continuous
heatmap at a time, layered under the pins:

| Layer | What it shows | Color scale |
|---|---|---|
| Off | No heatmap, pins only | — |
| Temperature | 0–45°C | blue → teal → yellow → red |
| Humidity | 0–100% RH | white → mid blue → dark blue |
| Pressure | 970–1050 hPa | pale chartreuse → lavender → deep purple |
| Air Quality | 0 (cleanest) – 500 (most polluted) IAQ | brown → gold → green |
| Fire Risk | 0–100 | green → amber → red |

Only one layer is shown at a time (an exclusive selector, not checkboxes),
each with a live legend showing its range and units directly under the
selector so the map is never ambiguous about what the colors mean. The node
pins themselves can be hidden independently via a "Node markers" checkbox,
so you can view the heatmap alone.

**Why it's a smooth field and not a colored dot per node:** every point on
the map blends contributions from nearby nodes, weighted by distance
(inverse-distance weighting). This means a hot/dry/smoky spot shows up as a
visible anomaly against its surroundings, rather than just five isolated
circles that tell you nothing about the space *between* sensors — which is
often exactly where a problem first shows up. It is a lightweight
approximation, not true geostatistical interpolation (kriging).

### 1.3 The Fire Risk layer

This is the one layer that isn't a raw measurement — it's a machine-learning
model's estimate of fire risk, and it's computed differently from the other
four:

- The other four layers interpolate one measured quantity across the map.
- Fire Risk interpolates **all four** sensor quantities (temperature,
  humidity, pressure, air quality) at every point on the map, then runs a
  trained model on that blended set of values to get a 0–100 risk score for
  that point. This means a dangerous pocket forming *between* a hot/dry node
  and a smoky node nearby can show up as elevated risk, even though neither
  node's own individual reading would trigger it alone.
- A node's own marker popup shows a risk score too, but it's computed
  directly from that node's own latest reading (not looked up from the
  heatmap) — it answers "risk right at this sensor," while the map layer
  answers "risk everywhere, including between sensors." The two numbers
  agree exactly at a node's own location.
- Each risk estimate comes with a **confidence** (low/medium/high) based on
  how many of the four inputs were actually present (vs. estimated) and how
  recent the reading is.
- The model: a gradient-boosted decision tree classifier trained offline on
  a public smoke-detection dataset, using only the four measurements the
  network already collects. It runs entirely in the browser — the backend
  just hands over the trained model definition once. See
  `backend/ml/README.md` for training details.

### 1.4 Historical playback (time scrubber)

A control at the bottom of the map lets you scrub back through the sensor
network's full recorded history rather than only seeing "right now":

- A **Live** toggle — the default — polls the backend every 10 seconds for
  each node's newest reading.
- A **slider** and a **date/time picker**, bounded by the earliest and
  latest reading ever recorded, let you jump to any past instant. Doing so
  freezes live polling and fetches each node's most recent reading *at or
  before* that moment — so the map shows exactly what the network looked
  like at that point in time.
- A **"Go live"** button snaps back to real-time polling.

Every reading the network has ever received is retained in the database
(nothing is ever overwritten or aggregated away), which is what makes this
scrubbing possible — the backend already stores full history, this just
surfaces it in the UI.

### 1.5 Sidebar

Lists every node with a freshness dot and a relative timestamp ("3m ago",
"2h ago"). Clicking a row (or a pin) flies the map to that node and opens
its popup. The sidebar can be collapsed to give the map more room.

### 1.6 What's *not* in the current UI

The backend still exposes an endpoint for submitting new sensor readings
(`POST /api/readings`), intended for a future hardware gateway to call. An
earlier version of the app also had a manual "Add record" form and a "click
the map to place a pin" flow in the frontend for populating test data
without hardware — **that UI has since been removed** from the current
screen; the app today is read/observe-only from the browser. (One stale
leftover: the sidebar's empty-state message still tells you to "Use 'Add
record' on the map," which no longer exists.)

---

## 2. Global risk screen

Reached via the "Global risk" tab in the top bar. This is a completely
separate map and data source from the sensor network — it doesn't involve
any nodes at all. It answers the question that comes *before* deploying a
network: **which regions in the world actually carry wildfire risk, and
where inside one is worth instrumenting?**

### 2.1 The world map

A world map, initially at a coarse 2.5° grid (~278 km cells, ~2,330 land
cells), built from public weather and climate-reanalysis data (Open-Meteo:
ECMWF/GFS forecast + ERA5 reanalysis; no API key needed). Building this
snapshot from scratch takes about 7 minutes (rate-limited by the free data
source), during which the screen shows a real progress bar. Once built,
it's cached for 3 hours and persists across backend restarts.

### 2.2 Three layers

A layer selector (like the sensor screen) switches between:

- **Wildfire risk** — the combined index (see 2.3), banded 0–100, colored
  green → amber → red → dark red.
- **Fire weather** — the McArthur Forest Fire Danger Index (FFDI) from
  today's conditions alone (temperature, humidity, wind, a drought
  approximation). Ignores whether there's anything to burn.
- **Fuel availability** — a proxy for how much burnable vegetation is
  present, based on long-term average rainfall (and cut off in very cold
  climates). A low value here is meaningful — it means desert or tundra,
  not "no data."

### 2.3 Why risk is weather × fuel, not weather alone

The Sahara maxes out every fire-weather variable there is (extreme heat, no
humidity, no rain for months) yet essentially never has a landscape fire —
there's nothing to burn. So the combined risk score is
`fire weather × fuel availability`: both must be present for risk to be
high. (An early version of this screen, before the fuel term existed,
genuinely ranked the Sahara and Arabian peninsula as the highest wildfire
risk on Earth — this is why the multiplication matters, not just a
theoretical nicety.)

### 2.4 Why the risk colors look "banded" instead of a smooth gradient

The 0–100 risk scale is anchored to published fire-danger classes, which are
exponential (the jump from "high" to "very high" is much bigger in absolute
terms than the jump from "negligible" to "low"). On a plain linear color
ramp, almost every square kilometer of land on Earth would fall in the
bottom fifth of the scale and render as the same near-black green — useless
for telling low-risk places apart from moderately-worth-watching ones. So
values are mapped through fixed band edges (2 / 5 / 12 / 24 / 50), each
band getting an equal share of the color scale, so a modestly risky area no
longer looks identical to a completely negligible one. (Fire weather, the
individual layer, is shown on a plain linear scale instead, since FFDI uses
its whole numeric range and a banded legend would misrepresent it.)

### 2.5 Zooming in: regional refinement

The 2.5° world grid is good for spotting *which regions* have risk, but at
that resolution an entire mountain range is a single flat color — useless
for deciding *where inside* a region to put a sensor. So past a certain zoom
level, the backend computes a finer grid on demand for whatever you're
currently looking at:

| Resolution | Cell size | Active from zoom |
|---|---|---|
| World snapshot | 2.5° (~278 km) | always |
| Coarse tiles | 1° (~111 km) | zoom 6 |
| Medium tiles | 0.5° (~56 km) | zoom 7 |
| Fine tiles | 0.25° (~28 km) | zoom 8 |
| Finer tiles | 0.125° (~14 km) | zoom 9 |
| Finest tiles | 0.0625° (~7 km) | zoom 10 |

Each tile takes about 15 seconds to compute and is cached afterward, so
returning to an already-refined area is instant. A **cell-size picker** in
the sidebar lets you pin a specific resolution instead of leaving it to
zoom level — useful for either "don't bother refining, I just want the
broad shape" (pin coarse) or "give me the finest detail available here"
(pin finest). If the current view is too zoomed-out to afford a pinned
resolution (too many tiles would be needed), the sidebar explains why and
offers a button to zoom in far enough.

The sidebar always states the current cell size in both degrees and
kilometers, so the map never implies more precision than it actually has —
even at the finest level (~7 km cells), this narrows down a *region*, it
does not site an individual sensor node. Terrain effects like slope, aspect,
and local canyon winds are still averaged away at that scale.

### 2.6 Clicking a cell — the inspector

Clicking anywhere on the risk map opens an inspector showing the risk
number, its danger-class band, and the underlying drivers: temperature,
humidity, wind, 30-day rainfall, soil moisture, and annual rainfall. The
idea: a heatmap tells you *where* risk is, but siting a real sensor depends
on *why* — a red cell because it's hot and windy today implies different
hardware/priorities than a red cell because nothing has rained there in
months.

### 2.7 Data freshness and manual refresh

A stale snapshot (older than 3 hours) is still shown immediately while a
background refresh runs — better a slightly-old map than a blank one for
seven minutes. A refresh button forces a rebuild; calling it repeatedly is
harmless (a rebuild in progress isn't restarted).

---

## 3. How the two screens fit together

| | Sensor network | Global risk |
|---|---|---|
| Data source | Physical sensor nodes (or, currently, none — see §1.6) | Public weather/climate reanalysis (Open-Meteo) |
| Question answered | "What is this specific, already-instrumented ground doing right now (or at some past moment)?" | "Which ground in the world is worth instrumenting?" |
| Spatial resolution | As fine as sensor placement allows | 2.5° down to ~7 km, on demand |
| Update cadence | Live poll every 10s (or scrubbed to any past instant) | Snapshot refreshed every 3h |

In short: **Global risk** is the planning tool used *before* a network
exists, to decide where to deploy nodes; **Sensor network** is the
operational view of a network that's already in the ground. The backend
already supports the network's readings API being called by any future
hardware gateway (`POST /api/readings`, `source: 'gateway'`) without
frontend changes — a real gateway would just start posting readings, and
they'd appear on the existing map, heatmaps, and time scrubber immediately.

---

## 4. Technical summary (for orientation, not exhaustive)

- **Frontend:** React 18 + Vite, `react-leaflet`/Leaflet for both maps. No
  state-management library — state lives in `App.jsx`.
- **Backend:** Node.js + Express, SQLite (`better-sqlite3`) for sensor
  readings. The global-risk half of the backend never touches SQLite; it
  builds and caches its own JSON snapshot on disk.
- **Interpolation:** hand-rolled inverse-distance weighting rasterized to a
  `<canvas>` and dropped on the map as an image overlay — used for both the
  sensor heatmaps and (differently, since the global grid is already
  regular) the global risk surface.
- **AI risk model:** trained offline in Python (scikit-learn gradient
  boosting), checked in as a JSON tree definition, and evaluated entirely
  client-side in the browser — no ML runtime on the server.
- **No authentication, no multi-user concerns, no pagination** — this is a
  prototype-scale app.

For the full architectural rationale (why IDW instead of a plugin, why the
global grid is drawn in Mercator, why certain thresholds are what they are,
open technical seams, etc.), read `ARCHITECTURE.md`. It documents the *code*
in depth; this document describes the *product* as it behaves today,
including a couple of places where the code has moved on since
`ARCHITECTURE.md` and `README.md` were last updated (notably: the manual
add-record UI has been removed, and historical playback via the time
scrubber has been added but isn't yet mentioned in those files).
